// @ts-check
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
// @ts-expect-error ssh2 does not ship bundled TypeScript declarations
import { Client as Ssh2Client } from 'ssh2';
import { computeCredentialFingerprint } from '../shared/auth-cooldown.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BYTES = 65_536;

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
   * }} options
   */
  constructor(options) {
    this._hostStore = options.hostStore;
    this._authCooldown = options.authCooldown ?? null;
    this._clientFactory = options.clientFactory ?? (() => new Ssh2Client());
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
      privateKey = await readFile(host.identityFile);
    }
    const credFingerprint = computeCredentialFingerprint([
      host.hostname,
      String(host.port || 22),
      host.username || '',
      secrets.password || '',
      privateKey ? 'key' : '',
      host.identityFile || '',
    ]);

    /** @type {{ error: Error | null, pendingPin: { fingerprint: string } | null }} */
    const verifierState = { error: null, pendingPin: null };

    /** @type {Record<string, unknown>} */
    const config = {
      host: host.hostname,
      port: host.port || 22,
      username: host.username || undefined,
      readyTimeout: Math.min(MAX_TIMEOUT_MS, Math.max(1_000, Number(opts.timeoutMs) || 15_000)),
      ...(secrets.password ? { password: secrets.password } : {}),
      ...(privateKey ? { privateKey } : {}),
      ...(secrets.passphrase ? { passphrase: secrets.passphrase } : {}),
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
   * @param {{ allowTofuPin?: boolean, pinOnConnect?: boolean, timeoutMs?: number, _depth?: number }} [opts]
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

    if (host.proxyJump) {
      const jumpHost = this._hostStore.resolveHost(host.proxyJump);
      if (!jumpHost) {
        throw new Error(`SSH ProxyJump host "${host.proxyJump}" not found in host library.`);
      }
      return this.withConnection(
        jumpHost,
        async (jc) => {
          const sock = await new Promise((resFwd, rejFwd) => {
            jc.forwardOut(
              '127.0.0.1',
              0,
              host.hostname,
              host.port || 22,
              (/** @type {Error | null} */ err, /** @type {any} */ stream) => {
                if (err) rejFwd(err);
                else resFwd(stream);
              }
            );
          });
          return this._connectAndRun(host, { ...config, sock }, credFingerprint, verifierState, fn);
        },
        { ...opts, _depth: depth + 1 }
      );
    }

    return this._connectAndRun(host, config, credFingerprint, verifierState, fn);
  }

  /**
   * @template T
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {Record<string, unknown>} config
   * @param {string} credFingerprint
   * @param {{ pendingPin: { fingerprint: string } | null, error: Error | null }} verifierState
   * @param {(conn: any) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async _connectAndRun(host, config, credFingerprint, verifierState, fn) {
    const conn = this._clientFactory();
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const done = (/** @type {Error | null} */ err) => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve(undefined);
        };
        conn.once('ready', () => done(null));
        conn.once('error', (/** @type {Error} */ err) => {
          done(verifierState.error || err);
        });
        conn.once('close', () => {
          if (!settled) done(verifierState.error || new Error('SSH connection closed before ready.'));
        });
        conn.connect(config);
      });

      if (verifierState.pendingPin) {
        await this._hostStore.pinHostKey(host.hostname, host.port, verifierState.pendingPin.fingerprint, 'ssh');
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

          /** @param {Error | null} err @param {number} [exitCode] */
          const finish = (err, exitCode = 0) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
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
          const timer = setTimeout(() => {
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
            const append = (/** @type {'stdout' | 'stderr'} */ target, /** @type {Buffer | string} */ chunk) => {
              if (settled || truncated) return;
              const s = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
              const bytes = Buffer.byteLength(s, 'utf8');
              if (totalBytes + bytes > maxBytes) {
                const remain = Math.max(0, maxBytes - totalBytes);
                const slice = Buffer.from(s, 'utf8').subarray(0, remain).toString('utf8');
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
                return;
              }
              totalBytes += bytes;
              if (target === 'stdout') stdout += s;
              else stderr += s;
            };
            stream.on('data', (/** @type {Buffer} */ d) => append('stdout', d));
            stream.stderr?.on('data', (/** @type {Buffer} */ d) => append('stderr', d));
            stream.on('close', (/** @type {number | null} */ code) => {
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
   * @param {{ timeoutMs?: number }} [opts]
   */
  async sftpListDir(host, remotePath, opts = {}) {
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
            if (err) reject(err);
            else resolve(result);
          };
          const timer = setTimeout(() => finish(new Error(`SFTP readdir timed out after ${timeoutMs}ms`)), timeoutMs);
          conn.sftp((/** @type {Error | null} */ err, /** @type {any} */ sftp) => {
            if (err) return finish(err);
            sftp.readdir(remotePath, (/** @type {Error | null} */ rErr, /** @type {any[]} */ list) => {
              if (rErr) return finish(rErr);
              const entries = (list || []).slice(0, 500).map((item) => ({
                filename: String(item.filename || ''),
                size: Number(item.attrs?.size || 0),
                mtime: item.attrs?.mtime ? new Date(Number(item.attrs.mtime) * 1000).toISOString() : null,
                isDirectory: Boolean(item.longname && String(item.longname).startsWith('d')),
              }));
              finish(null, { path: remotePath, entries, truncated: (list || []).length > 500 });
            });
          });
        }),
      { timeoutMs }
    );
  }

  /**
   * Reads raw bytes (up to `maxBytes`) from a remote file over SFTP without UTF-8 transcoding.
   *
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {string} remotePath
   * @param {{ maxBytes?: number, timeoutMs?: number }} [opts]
   * @returns {Promise<{ path: string, data: Buffer, bytesRead: number, truncated: boolean }>}
   */
  async sftpReadBytes(host, remotePath, opts = {}) {
    const maxBytes = Math.min(10 * 1024 * 1024, Math.max(256, Number(opts.maxBytes) || DEFAULT_MAX_BYTES));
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
            if (err) reject(err);
            else resolve(result);
          };
          const timer = setTimeout(() => {
            try {
              activeStream?.destroy?.();
            } catch {
              // ignore
            }
            finish(new Error(`SFTP read timed out after ${timeoutMs}ms`));
          }, timeoutMs);

          conn.sftp((/** @type {Error | null} */ err, /** @type {any} */ sftp) => {
            if (err) return finish(err);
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
                return;
              }
              chunks.push(buf);
              total += buf.length;
            });
            stream.on('error', (/** @type {Error} */ sErr) => finish(sErr));
            stream.on('close', () => {
              const combined = Buffer.concat(chunks);
              finish(null, {
                path: remotePath,
                data: combined,
                bytesRead: combined.length,
                truncated,
              });
            });
          });
        }),
      { timeoutMs }
    );
  }

  /**
   * Reads up to `maxBytes` (default 64 KiB) from a remote file over SFTP as UTF-8 text.
   *
   * @param {import('./host-store.js').SshHostProfile} host
   * @param {string} remotePath
   * @param {{ maxBytes?: number, timeoutMs?: number }} [opts]
   * @returns {Promise<{ path: string, content: string, bytesRead: number, truncated: boolean }>}
   */
  async sftpReadFile(host, remotePath, opts = {}) {
    const maxBytes = Math.min(262_144, Math.max(256, Number(opts.maxBytes) || DEFAULT_MAX_BYTES));
    const res = await this.sftpReadBytes(host, remotePath, { maxBytes, timeoutMs: opts.timeoutMs });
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
   * @param {{ timeoutMs?: number }} [opts]
   * @returns {Promise<{ path: string, bytesWritten: number }>}
   */
  async sftpWriteFile(host, remotePath, data, opts = {}) {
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
            if (err) reject(err);
            else resolve(result);
          };
          const timer = setTimeout(() => {
            try {
              activeStream?.destroy?.();
            } catch {
              // ignore
            }
            finish(new Error(`SFTP write timed out after ${timeoutMs}ms`));
          }, timeoutMs);

          conn.sftp((/** @type {Error | null} */ err, /** @type {any} */ sftp) => {
            if (err) return finish(err);
            const stream = sftp.createWriteStream(remotePath);
            activeStream = stream;
            stream.on('error', (/** @type {Error} */ sErr) => finish(sErr));
            stream.on('close', () => finish(null, { path: remotePath, bytesWritten: data.length }));
            stream.end(data);
          });
        }),
      { timeoutMs }
    );
  }
}
