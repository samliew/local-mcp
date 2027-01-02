// @ts-check
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
/** @type {Promise<any> | null} */
let _ssh2Promise = null;
async function loadSsh2Client() {
  // @ts-expect-error ssh2 does not ship bundled TypeScript declarations
  const mod = await (_ssh2Promise ??= import('ssh2'));
  return mod.Client ?? mod.default?.Client;
}
import { computeCredentialFingerprint } from '../shared/auth-cooldown.js';
import { expandHomePath } from '../shared/subprocess-runner.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BYTES = 65_536;
const DEFAULT_POOL_IDLE_MS = 90_000;
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 15_000;
export const DEFAULT_KEEPALIVE_COUNT_MAX = 3;
export const WIN32_SSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent';

/**
 * Resolves the SSH agent socket or Windows named pipe path when available.
 *
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   platform?: NodeJS.Platform,
 *   pipeExists?: (pipePath: string) => boolean,
 * }} [opts]
 * @returns {string | undefined}
 */
export function resolveDefaultAgentSock(opts = {}) {
  const env = opts.env ?? process.env;
  if (env.SSH_AUTH_SOCK) return env.SSH_AUTH_SOCK;
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') {
    const checkExists = opts.pipeExists ?? existsSync;
    try {
      if (checkExists(WIN32_SSH_AGENT_PIPE)) {
        return WIN32_SSH_AGENT_PIPE;
      }
    } catch {
      // Ignore pipe stat errors.
    }
  }
  return undefined;
}

/**
 * Computes an OpenSSH-style `SHA256:<base64>` fingerprint from a raw host key buffer.
 *
 * @param {Buffer | Uint8Array | string} key
 * @returns {string}
 */
export function computeHostKeyFingerprint(key) {
  const buf = Buffer.isBuffer(key) ? key : typeof key === 'string' ? Buffer.from(key, 'hex') : Buffer.from(key);
  const b64 = crypto.createHash('sha256').update(buf).digest('base64').replace(/=+$/, '');
  return `SHA256:${b64}`;
}

/**
 * Detects whether an SSH error indicates an authentication failure that should trip the cooldown breaker.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isSshAuthFailureError(err) {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /all configured authentication methods failed|authentication failed|permission denied|bad password|invalid private key/i.test(
    msg
  );
}

/**
 * Managed SSH / SFTP client enforcing TOFU host-key pinning, auth cooldowns,
 * ProxyJump chaining, and bounded execution/output caps.
 */
export class ManagedSshClient {
  /**
   * @param {{
   *   hostStore: import('./host-store.js').SshHostStore,
   *   authCooldown?: import('../shared/auth-cooldown.js').AuthCooldownTracker | null,
   *   clientFactory?: () => any,
   *   poolIdleMs?: number,
   *   platform?: NodeJS.Platform,
   *   pipeExists?: (pipePath: string) => boolean,
   * }} options
   */
  constructor(options) {
    this._hostStore = options.hostStore;
    this._authCooldown = options.authCooldown ?? null;
    this._clientFactory = options.clientFactory ?? (async () => new (await loadSsh2Client())());
    this._poolIdleMs = Math.max(100, Number(options.poolIdleMs) || DEFAULT_POOL_IDLE_MS);
    this._platform = options.platform;
    this._pipeExists = options.pipeExists;
    /**
     * @type {Map<string, {
     *   conn: any,
     *   credFingerprint: string,
     *   hostKeyFingerprint: string | null,
     *   parentHostId: string | null,
     *   lastUsedAt: number,
     *   inFlight: number,
     *   activeTunnels: number,
     *   closed: boolean,
     *   idleTimer: ReturnType<typeof setTimeout> | null,
     * }>}
     */
    this._pool = new Map();
    /**
     * @type {Map<string, {
     *   promise: Promise<{
     *     conn: any,
     *     credFingerprint: string,
     *     hostKeyFingerprint: string | null,
     *     parentHostId: string | null,
     *     lastUsedAt: number,
     *     inFlight: number,
     *     activeTunnels: number,
     *     closed: boolean,
     *     idleTimer: ReturnType<typeof setTimeout> | null,
     *   }>,
     *   credFingerprint: string,
     *   hostKeyFingerprint: string | null,
     *   parentHostId: string | null,
     *   waiters: number,
     *   cancelled: boolean,
     *   abort: () => void,
     * }>}
     */
    this._pendingConnects = new Map();
    /** @type {WeakMap<object, Promise<any>>} */
    this._sftpCache = new WeakMap();
  }

  /**
   * Returns the number of currently pooled SSH connections.
   *
   * @returns {number}
   */
  getPooledConnectionCount() {
    return this._pool.size;
  }

  /**
   * Evicts any pooled child connections that depend on `parentHostId` (e.g., via ProxyJump).
   *
   * @param {string} parentHostId
   */
  _evictDependentChildren(parentHostId) {
    for (const [childId, childEntry] of [...this._pool.entries()]) {
      if (childEntry.parentHostId === parentHostId) {
        this.evictHost(childId);
      }
    }
  }

  /**
   * Evicts and closes a single pooled SSH connection by `hostId` and any dependent ProxyJump children.
   *
   * @param {string} hostId
   */
  evictHost(hostId) {
    const pending = this._pendingConnects.get(hostId);
    if (pending) {
      pending.cancelled = true;
      this._pendingConnects.delete(hostId);
      pending.abort();
    }
    const entry = this._pool.get(hostId);
    if (!entry) return;
    this._pool.delete(hostId);
    entry.closed = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    this._sftpCache.delete(entry.conn);
    try {
      entry.conn.end?.();
    } catch {
      // Ignore close errors.
    }
    this._evictDependentChildren(hostId);
  }

  /**
   * Tracks an active forwarded tunnel stream on a pooled SSH connection so idle
   * eviction does not close the parent connection while the tunnel is open.
   *
   * @param {string} hostId
   * @param {any} conn
   * @param {any} stream
   */
  trackTunnelStream(hostId, conn, stream) {
    const entry = this._pool.get(hostId);
    if (!entry || entry.closed || entry.conn !== conn || !stream) return;
    entry.activeTunnels += 1;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.activeTunnels = Math.max(0, entry.activeTunnels - 1);
      entry.lastUsedAt = Date.now();
      this._armPoolIdleTimer(hostId, entry);
    };
    if (typeof stream.once === 'function') {
      stream.once('close', release);
      stream.once('error', release);
    } else {
      release();
    }
    if (stream.destroyed) release();
  }

  /**
   * Closes and evicts all pooled SSH connections cleanly (called on service shutdown).
   */
  closeAll() {
    for (const hostId of new Set([...this._pool.keys(), ...this._pendingConnects.keys()])) {
      this.evictHost(hostId);
    }
  }

  /**
   * Returns a cached, reusable SFTP subsystem channel for an active SSH connection.
   *
   * @param {any} conn
   * @returns {Promise<any>}
   */
  getSftp(conn) {
    if (conn && typeof conn === 'object') {
      const existing = this._sftpCache.get(conn);
      if (existing) return existing;
    }
    const promise = new Promise((resolve, reject) => {
      conn.sftp((/** @type {Error | null} */ err, /** @type {any} */ sftp) => {
        if (err) {
          if (conn && typeof conn === 'object') this._sftpCache.delete(conn);
          reject(err);
          return;
        }
        if (sftp && typeof sftp.once === 'function') {
          const clear = () => {
            if (conn && typeof conn === 'object') this._sftpCache.delete(conn);
          };
          sftp.once('close', clear);
          sftp.once('end', clear);
          sftp.once('error', clear);
        }
        resolve(sftp);
      });
    });
    if (conn && typeof conn === 'object') {
      this._sftpCache.set(conn, promise);
    }
    return promise;
  }

  /**
   * Arms the idle eviction timer for a pooled SSH entry when no operations or tunnels are active.
   *
   * @param {string} hostId
   * @param {{ inFlight: number, activeTunnels: number, closed: boolean, idleTimer: ReturnType<typeof setTimeout> | null }} entry
   */
  _armPoolIdleTimer(hostId, entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.closed || entry.inFlight > 0 || entry.activeTunnels > 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.inFlight === 0 && entry.activeTunnels === 0 && this._pool.get(hostId) === entry) {
        this.evictHost(hostId);
      }
    }, this._poolIdleMs);
    if (typeof entry.idleTimer.unref === 'function') {
      entry.idleTimer.unref();
    }
  }

  /**
   * Resolves ssh2 connection config for a host profile.
   *
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {{ allowTofuPin?: boolean, pinOnConnect?: boolean, timeoutMs?: number }} [opts]
   */
  async _buildConnectConfig(host, opts = {}) {
    if (host.proxyCommand && !host.proxyCommandApproved) {
      throw new Error(
        `SSH host "${host.name}" uses ProxyCommand which has not been explicitly approved by the operator.`
      );
    }
    const secrets = this._hostStore.getHostSecrets(host.id);
    /** @type {string | Buffer | undefined} */
    let privateKey = secrets.privateKey;
    if (!privateKey && host.identityFile) {
      const resolvedIdentityFile = expandHomePath(host.identityFile);
      if (resolvedIdentityFile) {
        privateKey = await readFile(resolvedIdentityFile);
      }
    }
    const agentSock =
      !secrets.password && !privateKey
        ? resolveDefaultAgentSock({ platform: this._platform, pipeExists: this._pipeExists })
        : undefined;
    const keyHash = privateKey
      ? crypto
          .createHash('sha256')
          .update(Buffer.isBuffer(privateKey) ? privateKey : String(privateKey))
          .digest('hex')
      : '';
    const credFingerprint = computeCredentialFingerprint([
      host.hostname,
      String(host.port || 22),
      host.username || '',
      secrets.password || '',
      secrets.passphrase || '',
      keyHash,
      host.identityFile || '',
      agentSock || '',
    ]);

    /** @type {{ error: Error | null, pendingPin: { fingerprint: string } | null }} */
    const verifierState = { error: null, pendingPin: null };

    /** @type {Record<string, unknown>} */
    const config = {
      host: host.hostname,
      port: host.port || 22,
      username: host.username || undefined,
      readyTimeout: Math.min(MAX_TIMEOUT_MS, Math.max(1_000, Number(opts.timeoutMs) || 15_000)),
      keepaliveInterval: DEFAULT_KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: DEFAULT_KEEPALIVE_COUNT_MAX,
      ...(secrets.password ? { password: secrets.password } : {}),
      ...(privateKey ? { privateKey } : {}),
      ...(secrets.passphrase ? { passphrase: secrets.passphrase } : {}),
      ...(agentSock ? { agent: agentSock } : {}),
      hostVerifier: (/** @type {Buffer | string} */ hashedKey) => {
        const fp = computeHostKeyFingerprint(hashedKey);
        const existing = this._hostStore.getKnownHostKey(host.hostname, host.port);
        if (existing) {
          if (existing.fingerprint !== fp) {
            const err = new Error(
              `SSH host key MISMATCH for ${host.hostname}:${host.port} (expected ${existing.fingerprint}, got ${fp}). Connection aborted.`
            );
            /** @type {Error & { code?: string, fingerprint?: string }} */ (err).code = 'SSH_HOST_KEY_MISMATCH';
            /** @type {Error & { code?: string, fingerprint?: string }} */ (err).fingerprint = fp;
            verifierState.error = err;
            return false;
          }
          return true;
        }
        if (opts.allowTofuPin && opts.pinOnConnect) {
          verifierState.pendingPin = { fingerprint: fp };
          return true;
        }
        const err = new Error(
          `SSH host key is not pinned for ${host.hostname}:${host.port} (${fp}). Test and pin the host key in the /ssh dashboard first.`
        );
        /** @type {Error & { code?: string, fingerprint?: string }} */ (err).code = 'SSH_HOST_KEY_UNPINNED';
        /** @type {Error & { code?: string, fingerprint?: string }} */ (err).fingerprint = fp;
        verifierState.error = err;
        return false;
      },
    };

    return { config, credFingerprint, verifierState };
  }

  /**
   * Opens an authenticated SSH connection (with optional ProxyJump chaining) and runs `fn(conn)`.
   *
   * @template T
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {(conn: any) => Promise<T>} fn
   * @param {{ allowTofuPin?: boolean, pinOnConnect?: boolean, timeoutMs?: number, bypassPool?: boolean, signal?: AbortSignal, _depth?: number }} [opts]
   * @returns {Promise<T>}
   */
  async withConnection(host, fn, opts = {}) {
    const depth = opts._depth ?? 0;
    if (depth > 3) {
      throw new Error('SSH ProxyJump chain exceeds maximum depth of 3.');
    }

    const { config, credFingerprint, verifierState } = await this._buildConnectConfig(host, opts);
    if (this._authCooldown) {
      this._authCooldown.assertNotBlocked('ssh', host.id, credFingerprint, host.name);
    }

    const usePool = !opts.allowTofuPin && !opts.pinOnConnect && opts.bypassPool !== true;
    if (host.proxyJump) {
      const jumpHost = this._hostStore.resolveHost(host.proxyJump);
      if (!jumpHost) {
        throw new Error(`SSH ProxyJump host "${host.proxyJump}" not found in host library.`);
      }
      if (jumpHost.enabled === false) {
        throw new Error(`SSH ProxyJump host "${jumpHost.name}" is disabled.`);
      }
      if (usePool) {
        const pinnedFp = this._hostStore.getKnownHostKey(host.hostname, host.port)?.fingerprint ?? null;
        const cached = this._pool.get(host.id);
        if (
          cached &&
          !cached.closed &&
          cached.credFingerprint === credFingerprint &&
          cached.hostKeyFingerprint === pinnedFp &&
          cached.parentHostId === jumpHost.id
        ) {
          return this._withPooledConnection(
            host,
            config,
            credFingerprint,
            verifierState,
            fn,
            jumpHost.id,
            null,
            opts.signal
          );
        }
      }
      const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, Number(opts.timeoutMs) || 15_000));
      // Strip TOFU auto-pin flags so bastion hosts must be explicitly pinned first.
      const { allowTofuPin: _ignoredAllowTofu, pinOnConnect: _ignoredPinOnConnect, ...jumpOpts } = opts;
      return this.withConnection(
        jumpHost,
        async (jc) => {
          /** @type {any} */
          const sock = await new Promise((resFwd, rejFwd) => {
            let settled = false;
            /** @param {Error | null} err @param {any} [stream] */
            const finishFwd = (err, stream) => {
              if (settled) return;
              settled = true;
              clearTimeout(fwdTimer);
              if (err) rejFwd(err);
              else resFwd(stream);
            };
            const fwdTimer = setTimeout(() => {
              finishFwd(
                new Error(
                  `SSH ProxyJump forwardOut to ${host.hostname}:${host.port || 22} timed out after ${timeoutMs}ms`
                )
              );
            }, timeoutMs);
            try {
              jc.forwardOut(
                '127.0.0.1',
                0,
                host.hostname,
                host.port || 22,
                (/** @type {Error | null} */ err, /** @type {any} */ stream) => {
                  if (settled) {
                    try {
                      stream?.destroy?.();
                    } catch {
                      // Ignore late forwarded stream destroy errors.
                    }
                    return;
                  }
                  if (err) finishFwd(err);
                  else finishFwd(null, stream);
                }
              );
            } catch (fwdErr) {
              finishFwd(fwdErr instanceof Error ? fwdErr : new Error(String(fwdErr)));
            }
          });
          let reachedReady = false;
          try {
            if (usePool) {
              return await this._withPooledConnection(
                host,
                { ...config, sock },
                credFingerprint,
                verifierState,
                fn,
                jumpHost.id,
                () => {
                  reachedReady = true;
                },
                opts.signal
              );
            }
            return await this._connectAndRun(host, { ...config, sock }, credFingerprint, verifierState, fn, {
              signal: opts.signal,
              onReady: () => {
                reachedReady = true;
              },
            });
          } finally {
            if (!reachedReady) {
              try {
                sock?.destroy?.();
              } catch {
                // Ignore forwarded socket destroy errors.
              }
            }
          }
        },
        { ...jumpOpts, _depth: depth + 1 }
      );
    }

    if (usePool) {
      return this._withPooledConnection(host, config, credFingerprint, verifierState, fn, null, null, opts.signal);
    }
    return this._connectAndRun(host, config, credFingerprint, verifierState, fn, { signal: opts.signal });
  }

  /**
   * Acquires or opens a pooled per-host SSH connection validated against `credFingerprint`
   * and the currently pinned host key, coalescing concurrent handshakes per `host.id`,
   * runs `fn(conn)`, and arms the idle eviction timer.
   *
   * @template T
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {Record<string, unknown>} config
   * @param {string} credFingerprint
   * @param {{ pendingPin: { fingerprint: string } | null, error: Error | null }} verifierState
   * @param {(conn: any) => Promise<T>} fn
   * @param {string | null} [parentHostId]
   * @param {(() => void) | null} [onReady]
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  async _withPooledConnection(
    host,
    config,
    credFingerprint,
    verifierState,
    fn,
    parentHostId = null,
    onReady = null,
    signal = undefined
  ) {
    if (signal?.aborted) {
      throw new Error('SSH connection aborted.');
    }
    const pinnedFp = this._hostStore.getKnownHostKey(host.hostname, host.port)?.fingerprint ?? null;
    let entry = this._pool.get(host.id);
    if (entry && (entry.closed || entry.credFingerprint !== credFingerprint || entry.hostKeyFingerprint !== pinnedFp)) {
      this.evictHost(host.id);
      entry = undefined;
    }

    let isOwner = false;
    if (!entry) {
      let pending = this._pendingConnects.get(host.id);
      if (
        pending &&
        (pending.cancelled ||
          pending.credFingerprint !== credFingerprint ||
          pending.hostKeyFingerprint !== pinnedFp ||
          pending.parentHostId !== parentHostId)
      ) {
        pending.cancelled = true;
        this._pendingConnects.delete(host.id);
        pending.abort();
        pending = undefined;
      }

      if (!pending) {
        isOwner = true;
        /** @type {any} */
        let activeConn = null;
        /** @type {(() => void) | null} */
        let cancelConnect = null;
        const inflight = {
          /** @type {Promise<any>} */
          promise: Promise.resolve(null),
          credFingerprint,
          hostKeyFingerprint: pinnedFp,
          parentHostId,
          waiters: 0,
          cancelled: false,
          abort: () => {
            inflight.cancelled = true;
            cancelConnect?.();
            try {
              activeConn?.end?.();
            } catch {
              // Ignore close errors.
            }
          },
        };

        inflight.promise = (async () => {
          try {
            const conn = await this._clientFactory();
            activeConn = conn;
            if (inflight.cancelled) {
              try {
                conn.end?.();
              } catch {
                // Ignore close errors.
              }
              throw new Error('SSH connection aborted.');
            }
            try {
              await new Promise((resolve, reject) => {
                let settled = false;
                const done = (/** @type {Error | null} */ err) => {
                  if (settled) return;
                  settled = true;
                  cancelConnect = null;
                  if (err) reject(err);
                  else resolve(undefined);
                };
                cancelConnect = () => {
                  try {
                    conn.end?.();
                  } catch {
                    // Ignore close errors.
                  }
                  done(new Error('SSH connection aborted.'));
                };
                if (inflight.cancelled) {
                  cancelConnect();
                  return;
                }
                conn.once('ready', () => done(null));
                conn.once('error', (/** @type {Error} */ err) => done(verifierState.error || err));
                conn.once('close', () => {
                  if (!settled) done(verifierState.error || new Error('SSH connection closed before ready.'));
                });
                conn.connect(config);
              });
            } catch (err) {
              try {
                conn.end?.();
              } catch {
                // Ignore close errors.
              }
              if (this._authCooldown && isSshAuthFailureError(err)) {
                this._authCooldown.recordAuthFailure(
                  'ssh',
                  host.id,
                  credFingerprint,
                  err instanceof Error ? err.message : String(err)
                );
              }
              throw err;
            }

            if (inflight.cancelled || this._pendingConnects.get(host.id) !== inflight) {
              try {
                conn.end?.();
              } catch {
                // Ignore close errors.
              }
              throw new Error('SSH connection was superseded or evicted while connecting.');
            }

            if (this._authCooldown) {
              this._authCooldown.clearTarget('ssh', host.id);
            }

            const existing = this._pool.get(host.id);
            if (existing && !existing.closed) {
              this.evictHost(host.id);
            }

            const pooledEntry = {
              conn,
              credFingerprint,
              hostKeyFingerprint: this._hostStore.getKnownHostKey(host.hostname, host.port)?.fingerprint ?? null,
              parentHostId,
              lastUsedAt: Date.now(),
              inFlight: 0,
              activeTunnels: 0,
              closed: false,
              idleTimer: null,
            };
            this._pool.set(host.id, pooledEntry);
            const onDrop = () => {
              pooledEntry.closed = true;
              if (pooledEntry.idleTimer) {
                clearTimeout(pooledEntry.idleTimer);
                pooledEntry.idleTimer = null;
              }
              this._sftpCache.delete(conn);
              if (this._pool.get(host.id) === pooledEntry) {
                this._pool.delete(host.id);
              }
              this._evictDependentChildren(host.id);
            };
            if (typeof conn.on === 'function') {
              conn.on('error', onDrop);
              conn.on('close', onDrop);
            }
            return pooledEntry;
          } finally {
            if (this._pendingConnects.get(host.id) === inflight) {
              this._pendingConnects.delete(host.id);
            }
          }
        })();

        // Prevent unhandled rejection when all waiters abort before settlement.
        inflight.promise.catch(() => {});
        this._pendingConnects.set(host.id, inflight);
        pending = inflight;
      }

      pending.waiters += 1;
      try {
        entry = await new Promise((resolve, reject) => {
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            if (pending && pending.waiters <= 1) {
              pending.cancelled = true;
              if (this._pendingConnects.get(host.id) === pending) {
                this._pendingConnects.delete(host.id);
              }
              pending.abort();
            }
            reject(new Error('SSH connection aborted.'));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
          pending.promise.then(
            (val) => {
              signal?.removeEventListener('abort', onAbort);
              if (!settled) {
                settled = true;
                resolve(val);
              }
            },
            (err) => {
              signal?.removeEventListener('abort', onAbort);
              if (!settled) {
                settled = true;
                reject(err);
              }
            }
          );
        });
      } finally {
        pending.waiters = Math.max(0, pending.waiters - 1);
      }

      if (!entry || entry.closed) {
        throw new Error('SSH connection closed before becoming ready.');
      }
      if (isOwner) onReady?.();
    } else {
      onReady?.();
    }

    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.inFlight += 1;
    entry.lastUsedAt = Date.now();
    try {
      return await fn(entry.conn);
    } finally {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      entry.lastUsedAt = Date.now();
      this._armPoolIdleTimer(host.id, entry);
    }
  }

  /**
   * @template T
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {Record<string, any>} config
   * @param {string} credFingerprint
   * @param {{ pendingPin: { fingerprint: string } | null, error: Error | null }} verifierState
   * @param {(conn: any) => Promise<T>} fn
   * @param {{ signal?: AbortSignal, onReady?: () => void }} [hooks]
   * @returns {Promise<T>}
   */
  async _connectAndRun(host, config, credFingerprint, verifierState, fn, hooks = {}) {
    if (hooks.signal?.aborted) {
      throw new Error('SSH connection aborted.');
    }
    const conn = await this._clientFactory();
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          try {
            conn.end();
          } catch {
            // ignore
          }
          done(new Error('SSH connection aborted.'));
        };
        const done = (/** @type {Error | null} */ err) => {
          if (settled) return;
          settled = true;
          hooks.signal?.removeEventListener('abort', onAbort);
          if (err) reject(err);
          else resolve(undefined);
        };
        hooks.signal?.addEventListener('abort', onAbort, { once: true });
        conn.once('ready', () => {
          hooks.onReady?.();
          done(null);
        });
        conn.once('error', (/** @type {Error} */ err) => {
          done(verifierState.error || err);
        });
        conn.once('close', () => {
          if (!settled) done(verifierState.error || new Error('SSH connection closed before ready.'));
        });
        conn.connect(config);
      });

      if (verifierState.pendingPin) {
        const existingPin = this._hostStore.getKnownHostKey(host.hostname, host.port);
        if (existingPin && existingPin.fingerprint !== verifierState.pendingPin.fingerprint) {
          throw new Error(
            `SSH host key mismatch for ${host.hostname}:${host.port} (concurrently pinned to ${existingPin.fingerprint}).`
          );
        }
        if (!existingPin) {
          await this._hostStore.pinHostKey(host.hostname, host.port, verifierState.pendingPin.fingerprint, 'ssh');
        }
      }
      if (this._authCooldown) {
        this._authCooldown.clearTarget('ssh', host.id);
      }

      return await fn(conn);
    } catch (err) {
      if (this._authCooldown && isSshAuthFailureError(err)) {
        this._authCooldown.recordAuthFailure(
          'ssh',
          host.id,
          credFingerprint,
          err instanceof Error ? err.message : String(err)
        );
      }
      throw err;
    } finally {
      try {
        conn.end();
      } catch {
        // Ignore close errors.
      }
    }
  }

  /**
   * Operator-initiated connection test with optional TOFU host-key pinning.
   *
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {{ pinHostKey?: boolean }} [opts]
   */
  async testConnection(host, opts = {}) {
    const started = Date.now();
    try {
      await this.withConnection(
        host,
        async () => {
          // Connection authenticated and host key verified/pinned.
        },
        { allowTofuPin: true, pinOnConnect: Boolean(opts.pinHostKey), timeoutMs: 15_000 }
      );
      const pin = this._hostStore.getKnownHostKey(host.hostname, host.port);
      return {
        ok: true,
        hostId: host.id,
        name: host.name,
        latencyMs: Date.now() - started,
        fingerprint: pin?.fingerprint || null,
      };
    } catch (err) {
      this.evictHost(host.id);
      const e = /** @type {Error & { code?: string, fingerprint?: string }} */ (err);
      return {
        ok: false,
        hostId: host.id,
        name: host.name,
        latencyMs: Date.now() - started,
        error: e instanceof Error ? e.message : String(e),
        code: e?.code || undefined,
        needsPin: e?.code === 'SSH_HOST_KEY_UNPINNED',
        fingerprint: e?.fingerprint || undefined,
      };
    }
  }

  /**
   * Executes a single remote shell command with bounded timeout and 64 KiB output cap.
   *
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {string} command
   * @param {{ timeoutMs?: number, maxBytes?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, truncated: boolean, durationMs: number }>}
   */
  async execCommand(host, command, opts = {}) {
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS));
    const maxBytes = Math.min(262_144, Math.max(1_024, Number(opts.maxBytes) || DEFAULT_MAX_BYTES));
    const started = Date.now();

    return this.withConnection(
      host,
      async (conn) =>
        new Promise((resolve, reject) => {
          let stdout = '';
          let stderr = '';
          let totalBytes = 0;
          let truncated = false;
          let settled = false;

          /** @type {ReturnType<typeof setTimeout> | null} */
          let timer = null;
          /** @type {ReturnType<typeof setTimeout> | null} */
          let graceTimer = null;
          /** @param {Error | null} err @param {number} [exitCode] */
          const finish = (err, exitCode = 0) => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            if (graceTimer !== null) {
              clearTimeout(graceTimer);
              graceTimer = null;
            }
            opts.signal?.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve({ exitCode, stdout, stderr, truncated, durationMs: Date.now() - started });
          };

          /** @type {any} */
          let activeStream = null;
          const onAbort = () => {
            try {
              activeStream?.destroy?.();
            } catch {
              // ignore
            }
            finish(new Error('SSH command aborted by caller.'));
          };
          if (opts.signal?.aborted) {
            finish(new Error('SSH command aborted by caller.'));
            return;
          }
          opts.signal?.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => {
            try {
              activeStream?.destroy?.();
            } catch {
              // ignore
            }
            finish(new Error(`SSH command timed out after ${timeoutMs}ms`));
          }, timeoutMs);

          conn.exec(command, (/** @type {Error | null} */ err, /** @type {any} */ stream) => {
            if (err) {
              finish(err);
              return;
            }
            activeStream = stream;
            const stdoutDecoder = new StringDecoder('utf8');
            const stderrDecoder = new StringDecoder('utf8');
            const appendText = (/** @type {'stdout' | 'stderr'} */ target, /** @type {string} */ s) => {
              if (!s || settled || truncated) return;
              const bytes = Buffer.byteLength(s, 'utf8');
              if (totalBytes + bytes > maxBytes) {
                const remain = Math.max(0, maxBytes - totalBytes);
                const buf = Buffer.from(s, 'utf8');
                let cut = remain;
                while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut -= 1;
                const slice = buf.subarray(0, cut).toString('utf8');
                if (target === 'stdout') stdout += slice;
                else stderr += slice;
                totalBytes = maxBytes;
                truncated = true;
                try {
                  stream.close?.();
                  stream.destroy?.();
                } catch {
                  // ignore
                }
                graceTimer = setTimeout(() => finish(null, 0), 300);
                return;
              }
              totalBytes += bytes;
              if (target === 'stdout') stdout += s;
              else stderr += s;
            };
            const append = (/** @type {'stdout' | 'stderr'} */ target, /** @type {Buffer | string} */ chunk) => {
              if (settled || truncated) return;
              const decoder = target === 'stdout' ? stdoutDecoder : stderrDecoder;
              const s = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
              appendText(target, s);
            };
            stream.on('data', (/** @type {Buffer} */ d) => append('stdout', d));
            stream.stderr?.on('data', (/** @type {Buffer} */ d) => append('stderr', d));
            stream.on('close', (/** @type {number | null} */ code) => {
              appendText('stdout', stdoutDecoder.end());
              appendText('stderr', stderrDecoder.end());
              finish(null, typeof code === 'number' ? code : 0);
            });
            stream.on('error', (/** @type {Error} */ sErr) => finish(sErr));
          });
        }),
      { allowTofuPin: false, timeoutMs }
    );
  }

  /**
   * Lists a remote directory over SFTP.
   *
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {string} remotePath
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   */
  async sftpListDir(host, remotePath, opts = {}) {
    if (opts.signal?.aborted) {
      throw new Error('SFTP readdir aborted by caller.');
    }
    const timeoutMs = Math.min(120_000, Math.max(1_000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS));
    return this.withConnection(
      host,
      async (conn) =>
        new Promise((resolve, reject) => {
          let settled = false;
          const finish = (/** @type {Error | null} */ err, /** @type {any} */ result = undefined) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve(result);
          };
          const onAbort = () => finish(new Error('SFTP readdir aborted by caller.'));
          if (opts.signal?.aborted) {
            onAbort();
            return;
          }
          opts.signal?.addEventListener('abort', onAbort, { once: true });
          const timer = setTimeout(() => finish(new Error(`SFTP readdir timed out after ${timeoutMs}ms`)), timeoutMs);
          this.getSftp(conn).then(
            (sftp) => {
              if (settled) return;
              sftp.readdir(remotePath, (/** @type {Error | null} */ rErr, /** @type {any[]} */ list) => {
                if (rErr) return finish(rErr);
                const entries = (list || []).slice(0, 500).map((item) => {
                  const longname = item.longname ? String(item.longname) : '';
                  const mode = typeof item.attrs?.mode === 'number' ? item.attrs.mode : null;
                  const isSymlink = longname
                    ? longname.startsWith('l')
                    : mode !== null && (mode & 0o170000) === 0o120000;
                  const isDirectory = longname
                    ? longname.startsWith('d')
                    : mode !== null && (mode & 0o170000) === 0o040000;
                  return {
                    filename: String(item.filename || ''),
                    size: Number(item.attrs?.size || 0),
                    mtime: item.attrs?.mtime ? new Date(Number(item.attrs.mtime) * 1000).toISOString() : null,
                    isDirectory,
                    isSymlink,
                    type: isSymlink ? 'symlink' : isDirectory ? 'dir' : 'file',
                  };
                });
                finish(null, { path: remotePath, entries, truncated: (list || []).length > 500 });
              });
            },
            (err) => finish(err instanceof Error ? err : new Error(String(err)))
          );
        }),
      { timeoutMs }
    );
  }

  /**
   * Reads raw bytes (up to `maxBytes`) from a remote file over SFTP without UTF-8 transcoding.
   *
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {string} remotePath
   * @param {{ maxBytes?: number, timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ path: string, data: Buffer, bytesRead: number, truncated: boolean }>}
   */
  async sftpReadBytes(host, remotePath, opts = {}) {
    if (opts.signal?.aborted) {
      throw new Error('SFTP read aborted by caller.');
    }
    const maxBytes = Math.min(10 * 1024 * 1024, Math.max(256, Number(opts.maxBytes) || DEFAULT_MAX_BYTES));
    const timeoutMs = Math.min(120_000, Math.max(1_000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS));
    return this.withConnection(
      host,
      async (conn) =>
        new Promise((resolve, reject) => {
          let settled = false;
          /** @type {any} */
          let activeStream = null;
          /** @type {ReturnType<typeof setTimeout> | null} */
          let graceTimer = null;
          const finish = (/** @type {Error | null} */ err, /** @type {any} */ result = undefined) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (graceTimer !== null) {
              clearTimeout(graceTimer);
              graceTimer = null;
            }
            opts.signal?.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve(result);
          };
          const onAbort = () => {
            try {
              activeStream?.destroy?.();
            } catch {
              // ignore
            }
            finish(new Error('SFTP read aborted by caller.'));
          };
          if (opts.signal?.aborted) {
            onAbort();
            return;
          }
          opts.signal?.addEventListener('abort', onAbort, { once: true });
          const timer = setTimeout(() => {
            try {
              activeStream?.destroy?.();
            } catch {
              // ignore
            }
            finish(new Error(`SFTP read timed out after ${timeoutMs}ms`));
          }, timeoutMs);

          this.getSftp(conn).then(
            (sftp) => {
              if (settled) return;
              const stream = sftp.createReadStream(remotePath, { start: 0, end: maxBytes });
              activeStream = stream;
              /** @type {Buffer[]} */
              const chunks = [];
              let total = 0;
              let truncated = false;
              stream.on('data', (/** @type {Buffer} */ chunk) => {
                if (settled || truncated) return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (total + buf.length > maxBytes) {
                  const remain = Math.max(0, maxBytes - total);
                  if (remain > 0) chunks.push(buf.subarray(0, remain));
                  total = maxBytes;
                  truncated = true;
                  stream.destroy();
                  graceTimer = setTimeout(() => {
                    const combined = Buffer.concat(chunks);
                    finish(null, {
                      path: remotePath,
                      data: combined,
                      bytesRead: combined.length,
                      truncated,
                    });
                  }, 300);
                  return;
                }
                chunks.push(buf);
                total += buf.length;
              });
              stream.on('error', (/** @type {Error} */ sErr) => {
                if (truncated) return;
                finish(sErr);
              });
              stream.on('close', () => {
                const combined = Buffer.concat(chunks);
                finish(null, {
                  path: remotePath,
                  data: combined,
                  bytesRead: combined.length,
                  truncated,
                });
              });
            },
            (err) => finish(err instanceof Error ? err : new Error(String(err)))
          );
        }),
      { timeoutMs }
    );
  }

  /**
   * Reads up to `maxBytes` (default 64 KiB) from a remote file over SFTP as UTF-8 text.
   *
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {string} remotePath
   * @param {{ maxBytes?: number, timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ path: string, content: string, bytesRead: number, truncated: boolean }>}
   */
  async sftpReadFile(host, remotePath, opts = {}) {
    const maxBytes = Math.min(262_144, Math.max(256, Number(opts.maxBytes) || DEFAULT_MAX_BYTES));
    const res = await this.sftpReadBytes(host, remotePath, {
      maxBytes,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
    return {
      path: res.path,
      content: res.data.toString('utf8'),
      bytesRead: res.bytesRead,
      truncated: res.truncated,
    };
  }

  /**
   * Writes a buffer to a remote file over SFTP.
   *
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {string} remotePath
   * @param {Buffer} data
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ path: string, bytesWritten: number }>}
   */
  async sftpWriteFile(host, remotePath, data, opts = {}) {
    if (opts.signal?.aborted) {
      throw new Error('SFTP write aborted by caller.');
    }
    const timeoutMs = Math.min(120_000, Math.max(1_000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS));
    return this.withConnection(
      host,
      async (conn) =>
        new Promise((resolve, reject) => {
          let settled = false;
          /** @type {any} */
          let activeStream = null;
          const finish = (/** @type {Error | null} */ err, /** @type {any} */ result = undefined) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve(result);
          };
          const onAbort = () => {
            try {
              activeStream?.destroy?.();
            } catch {
              // ignore
            }
            finish(new Error('SFTP write aborted by caller.'));
          };
          if (opts.signal?.aborted) {
            onAbort();
            return;
          }
          opts.signal?.addEventListener('abort', onAbort, { once: true });
          const timer = setTimeout(() => {
            try {
              activeStream?.destroy?.();
            } catch {
              // ignore
            }
            finish(new Error(`SFTP write timed out after ${timeoutMs}ms`));
          }, timeoutMs);

          this.getSftp(conn).then(
            (sftp) => {
              if (settled) return;
              const stream = sftp.createWriteStream(remotePath);
              activeStream = stream;
              stream.on('error', (/** @type {Error} */ sErr) => finish(sErr));
              stream.on('close', () => finish(null, { path: remotePath, bytesWritten: data.length }));
              stream.end(data);
            },
            (err) => finish(err instanceof Error ? err : new Error(String(err)))
          );
        }),
      { timeoutMs }
    );
  }
}
