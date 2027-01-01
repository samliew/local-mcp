// @ts-check
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, rename, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isElevated, isInteractiveSession, spawnElevatedDetached } from './elevation.js';
import { computeWorkerAuthHmac } from './elevated-worker.js';
import { createNdjsonParser, hardenPrivateDir, writeNdjson } from './ndjson-ipc.js';
import { getDefaultDataDir } from './runtime-info.js';
import { processRegistry } from './process-registry.js';
import {
  ALL_WORKER_CAPABILITIES,
  ELEVATED_WORKER_TASK_NAME,
  getElevatedWorkerTaskStatus,
  installElevatedWorkerTask,
  uninstallElevatedWorkerTask,
} from './startup-installer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const BOOTSTRAP_TTL_MS = 15_000;
const CONTROL_FRAME_MAX_BYTES = 64 * 1024;
const SECRET_HEX_RE = /^[0-9a-f]{64}$/;

/** @type {Record<'desktop' | 'terminal', readonly string[]>} */
export const SERVICE_CAPABILITIES = Object.freeze({
  desktop: Object.freeze(['desktop.input', 'desktop.window', 'desktop.meshagent']),
  terminal: Object.freeze(['terminal.exec', 'terminal.pty']),
});

/**
 * Constant-time comparison of two secret strings using equal-length SHA-256 digests.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeSecretEqual(a, b) {
  const ha = crypto
    .createHash('sha256')
    .update(String(a ?? ''), 'utf8')
    .digest();
  const hb = crypto
    .createHash('sha256')
    .update(String(b ?? ''), 'utf8')
    .digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Default `execFile` wrapper (`shell: false`, `windowsHide: true`).
 *
 * @param {string} file
 * @param {string[]} args
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
const defaultExecFile = (file, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { shell: false, windowsHide: true, timeout: opts.timeout ?? 15_000 },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });

/**
 * @typedef {'desktop' | 'terminal'} ElevatedServiceId
 */

/**
 * @typedef {Object} ElevatedEnableResult
 * @property {boolean} ok
 * @property {boolean} active
 * @property {'direct' | 'scheduled-task' | 'runas' | 'none'} method
 * @property {number | null} pid
 * @property {string[]} capabilities
 * @property {import('./elevation.js').ElevationErrorKind} [errorKind]
 * @property {string} [error]
 */

/**
 * Parent-side manager for the shared persistent Windows elevated worker.
 * Coordinates Named Pipe auth, atomic owner-ACL bootstrap secrets, Scheduled Task vs. UAC
 * launch selection, capability synchronisation, RPC proxying, and graceful IPC shutdown.
 */
export class ElevatedHelper extends EventEmitter {
  /**
   * @param {{
   *   platform?: NodeJS.Platform,
   *   runtimeDir?: string,
   *   workerScriptPath?: string,
   *   nodeBin?: string,
   *   taskName?: string,
   *   handshakeTimeoutMs?: number,
   *   rpcTimeoutMs?: number,
   *   registry?: import('./process-registry.js').ProcessRegistry,
   *   isElevatedFn?: typeof isElevated,
   *   isInteractiveFn?: typeof isInteractiveSession,
   *   spawnDetachedFn?: typeof spawnElevatedDetached,
   *   getTaskStatusFn?: typeof getElevatedWorkerTaskStatus,
   *   installTaskFn?: typeof installElevatedWorkerTask,
   *   uninstallTaskFn?: typeof uninstallElevatedWorkerTask,
   *   execFileFn?: (file: string, args: string[], opts?: { timeout?: number }) => Promise<{ stdout?: string, stderr?: string }>,
   *   customLaunchFn?: (info: { pipeName: string, bootstrapPath: string, mode: 'scheduled-task' | 'runas' }) => Promise<{ ok: boolean, pid?: number | null, errorKind?: import('./elevation.js').ElevationErrorKind, stderr?: string }>,
   * }} [options]
   */
  constructor(options = {}) {
    super();
    this._platform = options.platform ?? process.platform;
    this._runtimeDir = options.runtimeDir ?? path.join(getDefaultDataDir(), 'runtime');
    this._workerScriptPath = options.workerScriptPath ?? path.join(__dirname, 'elevated-worker.js');
    this._nodeBin = options.nodeBin ?? process.execPath;
    this._taskName = options.taskName ?? ELEVATED_WORKER_TASK_NAME;
    this._handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this._rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this._registry = options.registry ?? processRegistry;

    this._isElevatedFn = options.isElevatedFn ?? isElevated;
    this._isInteractiveFn = options.isInteractiveFn ?? isInteractiveSession;
    this._spawnDetachedFn = options.spawnDetachedFn ?? spawnElevatedDetached;
    this._getTaskStatusFn = options.getTaskStatusFn ?? getElevatedWorkerTaskStatus;
    this._installTaskFn = options.installTaskFn ?? installElevatedWorkerTask;
    this._uninstallTaskFn = options.uninstallTaskFn ?? uninstallElevatedWorkerTask;
    this._taskInstalled = false;
    this._taskAllowElevatedTerminal = false;
    this._execFileFn = options.execFileFn ?? defaultExecFile;
    this._customLaunchFn = options.customLaunchFn ?? null;

    /** @type {'direct' | 'scheduled-task' | 'runas' | 'none'} */
    this._method = 'none';
    /** @type {number | null} */
    this._workerPid = null;
    /** @type {net.Server | null} */
    this._server = null;
    /** @type {net.Socket | null} */
    this._socket = null;
    /** @type {string | null} */
    this._pipeName = null;
    /** @type {string | null} */
    this._bootstrapPath = null;
    /** @type {(() => void) | null} */
    this._unregisterPid = null;
    /** @type {Set<ElevatedServiceId>} */
    this._enabledServices = new Set();
    /** @type {Set<string>} */
    this._activeCapabilities = new Set();
    /** @type {Set<string>} */
    this._maxCapabilities = new Set(ALL_WORKER_CAPABILITIES);
    /** @type {Map<number, { resolve: (val: unknown) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout>, cleanupAbort: () => void }>} */
    this._pendingRpcs = new Map();
    this._nextRpcId = 1;
    /** @type {Buffer | null} */
    this._pendingRemainderBuf = null;
    /** @type {import('./ndjson-ipc.js').NdjsonParser | null} */
    this._parser = null;
    /** @type {Promise<void> | null} */
    this._launchLock = null;
  }

  /** @returns {boolean} */
  get isActive() {
    return this._method === 'direct' || (this._socket !== null && !this._socket.destroyed);
  }

  /**
   * Returns whether a given capability (e.g. `desktop.input`, `terminal.exec`) is active.
   *
   * @param {string} capability
   * @returns {boolean}
   */
  hasCapability(capability) {
    return this.isActive && this._activeCapabilities.has(capability);
  }

  /**
   * Returns a read-only status snapshot for `/api/status` and service dashboards.
   *
   * @returns {{
   *   active: boolean,
   *   method: 'direct' | 'scheduled-task' | 'runas' | 'none',
   *   pid: number | null,
   *   capabilities: string[],
   *   maxCapabilities: string[],
   *   taskInstalled: boolean,
   *   taskAllowElevatedTerminal: boolean,
   *   services: { desktop: boolean, terminal: boolean },
   * }}
   */
  getStatus() {
    return {
      active: this.isActive,
      method: this._method,
      pid: this._workerPid,
      capabilities: [...this._activeCapabilities],
      maxCapabilities: [...this._maxCapabilities],
      taskInstalled: this._taskInstalled,
      taskAllowElevatedTerminal: this._taskAllowElevatedTerminal,
      services: {
        desktop: this.isActive && this._enabledServices.has('desktop'),
        terminal: this.isActive && this._enabledServices.has('terminal'),
      },
    };
  }

  /**
   * Computes the union of capabilities required by all currently enabled services.
   *
   * @param {Iterable<ElevatedServiceId>} services
   * @returns {string[]}
   */
  _computeCapabilities(services) {
    /** @type {Set<string>} */
    const caps = new Set();
    for (const svc of services) {
      for (const cap of SERVICE_CAPABILITIES[svc] ?? []) {
        caps.add(cap);
      }
    }
    return [...caps];
  }

  /**
   * Generates a random pipe name (Windows Named Pipe on `win32`, temp Unix socket on POSIX tests).
   *
   * @returns {string}
   */
  _generatePipeName() {
    const id = crypto.randomBytes(16).toString('hex');
    if (this._platform === 'win32') {
      return `\\\\.\\pipe\\local-mcp-elevated-${id}`;
    }
    return path.join(this._runtimeDir, `local-mcp-elevated-${id}.sock`);
  }

  /**
   * Atomically writes the bootstrap JSON file with owner-only permissions.
   *
   * @param {string} targetPath
   * @param {{ pipeName: string, secret: string, parentPid: number, expiresAt: number }} payload
   */
  async _writeAtomicBootstrap(targetPath, payload) {
    try {
      await hardenPrivateDir(this._runtimeDir, {
        platform: this._platform,
        execFileAsync: (file, args) => this._execFileFn(file, args),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        msg.replace('Failed to harden private directory ACLs:', 'Failed to harden elevated bootstrap directory ACLs:')
      );
    }
    const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    if (this._platform !== 'win32') {
      await chmod(tmpPath, 0o600).catch(() => {});
    }
    await rename(tmpPath, targetPath);
  }

  /**
   * Enables elevated access for `desktop` or `terminal`, reusing an already-active worker
   * when possible or launching one via Scheduled Task / UAC.
   *
   * @param {ElevatedServiceId} serviceId
   * @param {{ allowInteractiveUac?: boolean, installTask?: boolean, includeTerminalInPolicy?: boolean }} [opts]
   * @returns {Promise<ElevatedEnableResult>}
   */
  async enableForService(serviceId, opts = {}) {
    if (serviceId !== 'desktop' && serviceId !== 'terminal') {
      return {
        ok: false,
        active: this.isActive,
        method: this._method,
        pid: this._workerPid,
        capabilities: [...this._activeCapabilities],
        errorKind: 'failed',
        error: `Unsupported service "${serviceId}" for elevated access.`,
      };
    }

    // Serialize concurrent enable calls
    while (this._launchLock) {
      await this._launchLock;
    }

    /** @type {() => void} */
    let releaseLock = () => {};
    this._launchLock = new Promise((resolve) => {
      releaseLock = resolve;
    });

    try {
      const desiredServices = new Set(this._enabledServices);
      desiredServices.add(serviceId);
      const desiredCaps = this._computeCapabilities(desiredServices);

      // Direct bypass when local-mcp itself is already elevated
      if (this._method === 'direct' || (await this._isElevatedFn({ platform: this._platform }))) {
        this._method = 'direct';
        this._workerPid = process.pid;
        this._enabledServices = desiredServices;
        this._activeCapabilities = new Set(desiredCaps);
        this._maxCapabilities = new Set(ALL_WORKER_CAPABILITIES);
        this.emit('changed', this.getStatus());
        return {
          ok: true,
          active: true,
          method: 'direct',
          pid: process.pid,
          capabilities: [...this._activeCapabilities],
        };
      }

      // Reuse already-running elevated worker if requested capabilities fit its policy ceiling
      if (this._socket && !this._socket.destroyed) {
        const fitsCeiling = desiredCaps.every((c) => this._maxCapabilities.has(c));
        if (fitsCeiling) {
          await this.request('setCapabilities', { capabilities: desiredCaps });
          this._enabledServices = desiredServices;
          this._activeCapabilities = new Set(desiredCaps);
          this.emit('changed', this.getStatus());
          return {
            ok: true,
            active: true,
            method: this._method,
            pid: this._workerPid,
            capabilities: [...this._activeCapabilities],
          };
        }
        // Scheduled-task worker does not allow elevated terminal; must shut down and relaunch via UAC
        if (opts.allowInteractiveUac === false) {
          return {
            ok: false,
            active: this.isActive,
            method: this._method,
            pid: this._workerPid,
            capabilities: [...this._activeCapabilities],
            errorKind: 'policy_blocked',
            error: `Scheduled Task worker policy does not permit "${serviceId}" capabilities.`,
          };
        }
        await this.shutdown();
      }

      // Determine whether Scheduled Task mode applies (and optionally install it on win32)
      let taskStatus = await this._getTaskStatusFn({ platform: this._platform });
      this._taskInstalled = Boolean(taskStatus.installed);
      this._taskAllowElevatedTerminal = Boolean(taskStatus.allowElevatedTerminal);
      if (
        opts.installTask &&
        this._platform === 'win32' &&
        (!taskStatus.installed || !desiredCaps.every((c) => taskStatus.maxCapabilities.includes(c)))
      ) {
        await this._installTaskFn({
          allowElevatedTerminal: Boolean(opts.includeTerminalInPolicy || desiredServices.has('terminal')),
          nodePath: this._nodeBin,
          workerScriptPath: this._workerScriptPath,
          platform: this._platform,
        });
        taskStatus = await this._getTaskStatusFn({ platform: this._platform });
        this._taskInstalled = Boolean(taskStatus.installed);
        this._taskAllowElevatedTerminal = Boolean(taskStatus.allowElevatedTerminal);
      }
      const canUseTask = taskStatus.installed && desiredCaps.every((c) => taskStatus.maxCapabilities.includes(c));
      /** @type {'scheduled-task' | 'runas'} */
      const mode = canUseTask ? 'scheduled-task' : 'runas';

      if (mode === 'runas' && opts.allowInteractiveUac === false) {
        return {
          ok: false,
          active: false,
          method: 'none',
          pid: null,
          capabilities: [],
          errorKind: 'policy_blocked',
          error: 'Interactive UAC is disabled for automatic startup.',
        };
      }

      if (mode === 'runas' && !this._customLaunchFn) {
        const interactive = await this._isInteractiveFn({ platform: this._platform });
        if (!interactive) {
          return {
            ok: false,
            active: false,
            method: 'none',
            pid: null,
            capabilities: [],
            errorKind: 'non_interactive',
            error: 'Cannot prompt for UAC elevation in a non-interactive session.',
          };
        }
      }

      const launchRes = await this._launchAndHandshake(mode, desiredCaps);
      if (!launchRes.ok) {
        return {
          ok: false,
          active: false,
          method: 'none',
          pid: null,
          capabilities: [],
          errorKind: launchRes.errorKind ?? 'failed',
          error: launchRes.error,
        };
      }

      this._enabledServices = desiredServices;
      this._activeCapabilities = new Set(desiredCaps);
      await this.request('setCapabilities', { capabilities: desiredCaps });
      this.emit('changed', this.getStatus());

      return {
        ok: true,
        active: true,
        method: this._method,
        pid: this._workerPid,
        capabilities: [...this._activeCapabilities],
      };
    } finally {
      this._launchLock = null;
      releaseLock();
    }
  }

  /**
   * Starts the Named Pipe server, writes the atomic bootstrap file, launches the elevated worker,
   * and waits for an authenticated handshake.
   *
   * @param {'scheduled-task' | 'runas'} mode
   * @param {string[]} _desiredCaps
   * @returns {Promise<{ ok: boolean, errorKind?: import('./elevation.js').ElevationErrorKind, error?: string }>}
   */
  async _launchAndHandshake(mode, _desiredCaps) {
    const pipeName = this._generatePipeName();
    const secret = crypto.randomBytes(32).toString('hex');
    const bootstrapPath =
      mode === 'scheduled-task'
        ? path.join(this._runtimeDir, 'elevated-bootstrap.json')
        : path.join(this._runtimeDir, `elevated-${crypto.randomBytes(8).toString('hex')}.key`);

    this._pipeName = pipeName;
    this._bootstrapPath = bootstrapPath;

    await this._writeAtomicBootstrap(bootstrapPath, {
      pipeName,
      secret,
      parentPid: process.pid,
      expiresAt: Date.now() + BOOTSTRAP_TTL_MS,
    });

    const requireMutualAuth = mode === 'scheduled-task';

    /** @type {net.Server} */
    const server = net.createServer();
    this._server = server;

    /** @type {() => void} */
    let cancelHandshake = () => {};
    /** @type {Promise<{ socket: net.Socket, pid: number | null, maxCapabilities: string[] }>} */
    const handshakePromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(Object.assign(new Error('Elevated worker handshake timed out.'), { errorKind: 'failed' }));
      }, this._handshakeTimeoutMs);

      /** @type {Set<net.Socket>} */
      const pendingSockets = new Set();
      const destroyPendingSockets = (/** @type {net.Socket | null} */ keep = null) => {
        for (const s of pendingSockets) {
          if (s !== keep && !s.destroyed) {
            try {
              s.destroy();
            } catch {
              // Ignore.
            }
          }
        }
        pendingSockets.clear();
      };

      const finish = (/** @type {() => void} */ fn, /** @type {net.Socket | null} */ keep = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        destroyPendingSockets(keep);
        fn();
      };
      cancelHandshake = () => {
        finish(() => {});
      };

      server.on('error', (err) => {
        finish(() => reject(err));
      });

      server.on('connection', (sock) => {
        if (settled) {
          sock.destroy();
          return;
        }
        pendingSockets.add(sock);
        sock.once('close', () => pendingSockets.delete(sock));
        sock.setTimeout(5_000, () => {
          if (!sock.destroyed) sock.destroy();
        });

        /** @type {Buffer} */
        let rawAuthBuf = Buffer.alloc(0);
        /** @type {{ clientNonce: string, serverNonce: string } | null} */
        let challengeState = null;

        const onData = (/** @type {Buffer | string} */ chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          rawAuthBuf = rawAuthBuf.length > 0 ? Buffer.concat([rawAuthBuf, buf]) : buf;
          if (rawAuthBuf.length > CONTROL_FRAME_MAX_BYTES && rawAuthBuf.indexOf(0x0a) === -1) {
            sock.destroy();
            return;
          }
          let nl = rawAuthBuf.indexOf(0x0a);
          while (nl !== -1) {
            if (nl > CONTROL_FRAME_MAX_BYTES) {
              sock.destroy();
              return;
            }
            const rawLine = rawAuthBuf.subarray(0, nl).toString('utf8').trim();
            rawAuthBuf = rawAuthBuf.subarray(nl + 1);
            nl = rawAuthBuf.indexOf(0x0a);
            if (!rawLine) continue;

            /** @type {Record<string, unknown> | null} */
            let msg;
            try {
              msg = JSON.parse(rawLine);
            } catch {
              sock.destroy();
              return;
            }
            if (!msg || typeof msg !== 'object') {
              sock.destroy();
              return;
            }
            const params =
              msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
                ? /** @type {Record<string, unknown>} */ (msg.params)
                : null;

            if (msg.method === 'auth.hello') {
              if (challengeState !== null) {
                sock.destroy();
                return;
              }
              const clientNonce = typeof params?.clientNonce === 'string' ? params.clientNonce : '';
              if (!SECRET_HEX_RE.test(clientNonce)) {
                sock.destroy();
                return;
              }
              const serverNonce = crypto.randomBytes(32).toString('hex');
              challengeState = { clientNonce, serverNonce };
              const serverProof = computeWorkerAuthHmac(secret, 'server', clientNonce, serverNonce);
              writeNdjson(sock, {
                jsonrpc: '2.0',
                method: 'auth.challenge',
                params: { serverNonce, serverProof },
              });
              continue;
            }

            if (msg.method !== 'auth' || !params) {
              sock.destroy();
              return;
            }

            const authenticated =
              challengeState !== null
                ? // Once mutual HMAC handshake begins, never permit downgrade to raw secret.
                  (() => {
                    const clientProof = typeof params.clientProof === 'string' ? params.clientProof : '';
                    const expectedProof = computeWorkerAuthHmac(
                      secret,
                      'client',
                      challengeState.clientNonce,
                      challengeState.serverNonce
                    );
                    return Boolean(clientProof) && timingSafeSecretEqual(clientProof, expectedProof);
                  })()
                : requireMutualAuth
                  ? false
                  : (() => {
                      const candidateSecret = typeof params.secret === 'string' ? params.secret : '';
                      return Boolean(candidateSecret) && timingSafeSecretEqual(candidateSecret, secret);
                    })();

            if (!authenticated) {
              // Reject unauthenticated client WITHOUT closing the pipe server (prevents local DoS).
              sock.destroy();
              return;
            }

            // Authenticated! Clear pre-auth idle timeout and stop accepting further connections.
            const remainder = rawAuthBuf.length > 0 ? Buffer.from(rawAuthBuf) : null;
            rawAuthBuf = Buffer.alloc(0);
            sock.removeListener('data', onData);
            sock.setTimeout(0);
            server.close();
            const workerPid =
              typeof params.pid === 'number' && Number.isInteger(params.pid) && params.pid > 0 ? params.pid : null;
            const workerMaxCaps = Array.isArray(params.maxCapabilities)
              ? params.maxCapabilities.filter((c) => typeof c === 'string')
              : [...ALL_WORKER_CAPABILITIES];

            finish(() => {
              this._pendingRemainderBuf = remainder;
              resolve({ socket: sock, pid: workerPid, maxCapabilities: workerMaxCaps });
            }, sock);
            return;
          }
          if (rawAuthBuf.length > CONTROL_FRAME_MAX_BYTES) {
            sock.destroy();
          }
        };
        sock.on('data', onData);
      });
    });

    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(pipeName, () => {
          server.removeListener('error', reject);
          resolve(undefined);
        });
      });
    } catch (listenErr) {
      cancelHandshake();
      handshakePromise.catch(() => {});
      throw listenErr;
    }

    // Launch worker process
    /** @type {{ ok: boolean, pid?: number | null, errorKind?: import('./elevation.js').ElevationErrorKind, stderr?: string }} */
    let spawnRes;
    try {
      if (this._customLaunchFn) {
        spawnRes = await this._customLaunchFn({ pipeName, bootstrapPath, mode });
      } else if (mode === 'scheduled-task') {
        await this._execFileFn('schtasks.exe', ['/Run', '/TN', this._taskName], { timeout: 15_000 });
        spawnRes = { ok: true, pid: null };
      } else {
        const detached = await this._spawnDetachedFn(
          {
            kind: 'exec_binary',
            filePath: this._nodeBin,
            args: [this._workerScriptPath, '--bootstrap', bootstrapPath],
          },
          {
            platform: this._platform,
            scriptPath: this._workerScriptPath,
            allowedScriptDirs: [__dirname],
          }
        );
        spawnRes = {
          ok: detached.ok,
          pid: detached.pid,
          errorKind: detached.errorKind,
          stderr: detached.stderr,
        };
      }
    } catch (err) {
      spawnRes = {
        ok: false,
        errorKind: 'failed',
        stderr: err instanceof Error ? err.message : String(err),
      };
    }

    if (!spawnRes.ok) {
      cancelHandshake();
      handshakePromise.catch(() => {});
      await this._cleanupTransport();
      return {
        ok: false,
        errorKind: spawnRes.errorKind ?? 'failed',
        error: spawnRes.stderr || 'Failed to launch elevated worker.',
      };
    }

    try {
      const auth = await handshakePromise;
      this._socket = auth.socket;
      this._method = mode;
      this._workerPid = auth.pid ?? spawnRes.pid ?? null;
      this._maxCapabilities = new Set(auth.maxCapabilities);
      this._attachSocketListeners(auth.socket);
      if (this._workerPid) {
        this._unregisterPid = this._registry.registerPid(this._workerPid, {
          name: 'node',
          label: 'elevated-worker',
          gracefulStop: () => this.shutdown(),
        });
      }
      return { ok: true };
    } catch (err) {
      await this._cleanupTransport();
      const errObj = /** @type {{ errorKind?: import('./elevation.js').ElevationErrorKind }} */ (err);
      return {
        ok: false,
        errorKind: errObj?.errorKind ?? 'failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** @param {net.Socket} sock */
  _attachSocketListeners(sock) {
    const parser = createNdjsonParser(
      (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (typeof msg.id === 'number') {
          const pending = this._pendingRpcs.get(msg.id);
          if (pending) {
            this._pendingRpcs.delete(msg.id);
            clearTimeout(pending.timer);
            pending.cleanupAbort();
            if (msg.error && typeof msg.error === 'object') {
              const e = /** @type {{ message?: unknown }} */ (msg.error);
              pending.reject(new Error(typeof e.message === 'string' ? e.message : 'Elevated worker RPC error.'));
            } else {
              pending.resolve(msg.result);
            }
          }
          return;
        }
        if (typeof msg.method === 'string') {
          this.emit('notification', { method: msg.method, params: msg.params });
          if (msg.method === 'pty.data' || msg.method === 'pty.exit') {
            this.emit(msg.method, msg.params);
          }
        }
      },
      {
        maxLineBytes: CONTROL_FRAME_MAX_BYTES,
        onError: (err) => {
          if (err.message.includes('exceeded maximum')) {
            sock.destroy(new Error('Elevated worker control frame exceeds 64 KB limit.'));
          }
        },
      }
    );
    this._parser = parser;

    if (this._pendingRemainderBuf) {
      const rem = this._pendingRemainderBuf;
      this._pendingRemainderBuf = null;
      parser.push(rem);
    }

    sock.on('data', (chunk) => {
      parser.push(chunk);
    });

    const onDisconnect = (/** @type {boolean} */ flush) => {
      if (flush) {
        parser.end();
      } else {
        parser.reset();
      }
      if (this._socket !== sock) return;
      if (this._parser === parser) {
        this._parser = null;
      }
      this._rejectAllPending('Elevated worker disconnected.');
      this._socket = null;
      this._method = 'none';
      this._workerPid = null;
      this._enabledServices.clear();
      this._activeCapabilities.clear();
      this._unregisterPid?.();
      this._unregisterPid = null;
      this.emit('stopped');
      this.emit('changed', this.getStatus());
    };

    sock.once('close', () => onDisconnect(true));
    sock.once('error', () => onDisconnect(false));
  }

  /** @param {string} reason */
  _rejectAllPending(reason) {
    for (const [id, pending] of this._pendingRpcs.entries()) {
      this._pendingRpcs.delete(id);
      clearTimeout(pending.timer);
      pending.cleanupAbort();
      pending.reject(new Error(reason));
    }
  }

  async _cleanupTransport() {
    this._rejectAllPending('Elevated helper closed.');
    if (this._parser) {
      this._parser.reset();
      this._parser = null;
    }
    this._pendingRemainderBuf = null;
    if (this._socket) {
      try {
        this._socket.destroy();
      } catch {
        // Ignore.
      }
      this._socket = null;
    }
    if (this._server) {
      try {
        this._server.close();
      } catch {
        // Ignore.
      }
      this._server = null;
    }
    if (this._bootstrapPath) {
      await unlink(this._bootstrapPath).catch(() => {});
      this._bootstrapPath = null;
    }
    if (this._pipeName && this._platform !== 'win32') {
      await unlink(this._pipeName).catch(() => {});
    }
    this._pipeName = null;
    this._unregisterPid?.();
    this._unregisterPid = null;
  }

  /**
   * Sends a JSON-RPC request to the elevated worker with bounded timeout and AbortSignal support.
   * For `desktop.input.keyboardType`, automatically attaches a `requestId` (preserving any caller-supplied
   * `params.requestId`) and emits a fire-and-forget `desktop.input.cancel` notification if `opts.signal` aborts.
   *
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<any>}
   */
  request(method, params = {}, opts = {}) {
    if (!this._socket || this._socket.destroyed) {
      return Promise.reject(new Error('Elevated worker is not connected.'));
    }
    if (opts.signal?.aborted) {
      return Promise.reject(new Error('Elevated worker request aborted.'));
    }
    const id = this._nextRpcId;
    this._nextRpcId += 1;
    const isKeyboardType = method === 'desktop.input.keyboardType';
    const requestId = isKeyboardType
      ? typeof params.requestId === 'string' && params.requestId.trim()
        ? params.requestId.trim()
        : typeof params.requestId === 'number'
          ? String(params.requestId)
          : String(id)
      : '';
    const effectiveParams = isKeyboardType && opts.signal ? { ...params, requestId } : params;
    const frameObj = { jsonrpc: '2.0', id, method, params: effectiveParams };
    const payload = JSON.stringify(frameObj);
    if (Buffer.byteLength(payload, 'utf8') + 1 > CONTROL_FRAME_MAX_BYTES) {
      return Promise.reject(new Error('Elevated worker RPC payload exceeds 64 KB limit.'));
    }
    const timeoutMs = Math.max(50, opts.timeoutMs ?? this._rpcTimeoutMs);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this._pendingRpcs.get(id);
        if (!entry) return;
        this._pendingRpcs.delete(id);
        entry.cleanupAbort();
        reject(new Error(`Elevated worker RPC "${method}" timed out after ${timeoutMs} ms.`));
      }, timeoutMs);

      const onAbort = () => {
        const entry = this._pendingRpcs.get(id);
        if (!entry) return;
        this._pendingRpcs.delete(id);
        clearTimeout(entry.timer);
        if (isKeyboardType && requestId) {
          writeNdjson(this._socket, {
            jsonrpc: '2.0',
            method: 'desktop.input.cancel',
            params: { requestId },
          });
        }
        reject(new Error(`Elevated worker RPC "${method}" aborted.`));
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      if (!this._socket || this._socket.destroyed) {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        reject(new Error(`Elevated worker socket is closed before sending "${method}".`));
        return;
      }
      this._pendingRpcs.set(id, {
        resolve,
        reject,
        timer,
        cleanupAbort: () => {
          opts.signal?.removeEventListener('abort', onAbort);
        },
      });
      if (!writeNdjson(this._socket, frameObj)) {
        const entry = this._pendingRpcs.get(id);
        if (entry) {
          this._pendingRpcs.delete(id);
          clearTimeout(entry.timer);
          entry.cleanupAbort();
        }
        reject(new Error(`Elevated worker socket failed to write "${method}".`));
      }
    });
  }

  /**
   * Disables elevated access for a single service, revoking its capabilities immediately
   * and shutting down the worker if no other service remains enabled.
   *
   * @param {ElevatedServiceId} serviceId
   * @returns {Promise<ReturnType<ElevatedHelper['getStatus']>>}
   */
  async disableForService(serviceId) {
    while (this._launchLock) {
      await this._launchLock;
    }

    /** @type {() => void} */
    let releaseLock = () => {};
    this._launchLock = new Promise((resolve) => {
      releaseLock = resolve;
    });

    try {
      this._enabledServices.delete(serviceId);
      if (this._enabledServices.size === 0) {
        await this.shutdown();
        return this.getStatus();
      }
      const nextCaps = this._computeCapabilities(this._enabledServices);
      if (this._method === 'direct') {
        this._activeCapabilities = new Set(nextCaps);
      } else if (this._socket && !this._socket.destroyed) {
        try {
          await this.request('setCapabilities', { capabilities: nextCaps });
          this._activeCapabilities = new Set(nextCaps);
        } catch {
          // Fail closed: terminate the elevated worker if capability revocation fails or times out.
          await this.shutdown();
          return this.getStatus();
        }
      }
      this.emit('changed', this.getStatus());
      return this.getStatus();
    } finally {
      this._launchLock = null;
      releaseLock();
    }
  }

  /**
   * Auto-starts elevated access on cold boot only for services with persisted `allowElevated: true`
   * when either already elevated (`direct`) or covered by an installed Scheduled Task policy.
   * Never triggers an unexpected interactive UAC prompt on startup.
   *
   * @param {{ desktop?: boolean, terminal?: boolean }} persisted
   * @returns {Promise<ReturnType<ElevatedHelper['getStatus']>>}
   */
  async autoStartIfConfigured(persisted) {
    /** @type {ElevatedServiceId[]} */
    const services = [];
    if (persisted?.desktop) services.push('desktop');
    if (persisted?.terminal) services.push('terminal');
    for (const svc of services) {
      await this.enableForService(svc, { allowInteractiveUac: false });
    }
    return this.getStatus();
  }

  /**
   * Refreshes cached Scheduled Task installation and policy state without launching a worker.
   *
   * @returns {Promise<ReturnType<ElevatedHelper['getStatus']>>}
   */
  async refreshTaskStatus() {
    const taskStatus = await this._getTaskStatusFn({ platform: this._platform });
    const nextInstalled = Boolean(taskStatus.installed);
    const nextTerminal = Boolean(taskStatus.allowElevatedTerminal);
    const changed = nextInstalled !== this._taskInstalled || nextTerminal !== this._taskAllowElevatedTerminal;
    this._taskInstalled = nextInstalled;
    this._taskAllowElevatedTerminal = nextTerminal;
    const snap = this.getStatus();
    if (changed) this.emit('changed', snap);
    return snap;
  }

  /**
   * Installs or updates the optional prompt-free Windows Scheduled Task (`LocalMCP-ElevatedWorker`).
   *
   * @param {{ allowElevatedTerminal?: boolean }} [opts]
   * @returns {Promise<ReturnType<ElevatedHelper['getStatus']>>}
   */
  async installTask(opts = {}) {
    await this._installTaskFn({
      allowElevatedTerminal: Boolean(opts.allowElevatedTerminal),
      nodePath: this._nodeBin,
      workerScriptPath: this._workerScriptPath,
      platform: this._platform,
    });
    const snap = await this.refreshTaskStatus();
    this.emit('changed', snap);
    return snap;
  }

  /**
   * Removes the optional prompt-free Windows Scheduled Task and shuts down any Scheduled Task worker.
   *
   * @returns {Promise<ReturnType<ElevatedHelper['getStatus']>>}
   */
  async uninstallTask() {
    await this._uninstallTaskFn({
      taskName: this._taskName,
      platform: this._platform,
    });
    if (this._method === 'scheduled-task') {
      await this.shutdown();
    }
    const snap = await this.refreshTaskStatus();
    this.emit('changed', snap);
    return snap;
  }

  /**
   * Immediately revokes all elevated access when Global Read-Only Mode is turned ON.
   *
   * @returns {Promise<void>}
   */
  async onGlobalReadOnly() {
    await this.shutdown();
  }

  /**
   * Gracefully shuts down the elevated worker over IPC and cleans up all local resources.
   *
   * @returns {Promise<void>}
   */
  async shutdown() {
    if (this._socket && !this._socket.destroyed) {
      await this.request('shutdown', {}, { timeoutMs: 2_000 }).catch(() => {});
    }
    this._method = 'none';
    this._workerPid = null;
    this._enabledServices.clear();
    this._activeCapabilities.clear();
    await this._cleanupTransport();
    this.emit('stopped');
    this.emit('changed', this.getStatus());
  }
}
