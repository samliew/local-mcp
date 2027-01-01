// @ts-check
/**
 * Process supervisor for the headless Mister Download Manager (`--headless`) sidecar.
 *
 * Mirrors `MeshCentralManager` (`src/local-desktop/meshcentral-manager.js`):
 * - Serialised lifecycle queue (`start`, `stop`, `restart`)
 * - Strict separation between running process state and mutable settings
 * - Orphan `ipc.json` detection and clean exit before spawning a new child
 * - Transient `ipc.json` write tolerance (`ENOENT`, `SyntaxError`, `EBUSY`, `EPERM`)
 * - `MDM_REMOTE=off` + `MDM_ARIA2=off` loopback-only isolation
 * - Explicit `{"api": true}` handshake + `list()` verification before marking `'running'`
 * - Secret-redacted 250-line log ring buffer (`redactMdmLog`)
 * - Graceful `{"exit": true}` shutdown + active CLI child cleanup + `tree-kill` fallback
 * - Bounded exponential-backoff crash recovery (halting after 5 crashes in 5 minutes)
 */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, unlink } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { validateMountPathSafety } from '../shared/path-safety.js';
import { processRegistry } from '../shared/process-registry.js';
import { DEFAULT_DOWNLOAD_SETTINGS, mergeDownloadSettings } from '../shared/settings-store.js';
import { killProcessTree, MdmCliClient, MdmIpcClient, readIpcEndpoint } from './mdm-client.js';
import { resolveDefaultMdmBinDir, resolveMdmBinaries } from './mdm-installer.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_TIMEOUT_MS = 4_000;
const DEFAULT_IPC_POLL_INTERVAL_MS = 150;
const DEFAULT_ORPHAN_WAIT_MS = 2_000;
const DEFAULT_CRASH_BACKOFF_BASE_MS = 1_000;
const MAX_LOG_LINES = 250;

export const MDM_NOT_INSTALLED_MESSAGE =
  'Mister Download Manager is not installed. Click Install MDM in /download or run npm run setup:mdm.';

/**
 * @typedef {'not_installed' | 'installing' | 'stopped' | 'starting' | 'running' | 'restarting' | 'crashed'} MdmStatus
 */

/**
 * @typedef {{ timestamp: string, stream: 'stdout' | 'stderr' | 'system', text: string }} MdmLogLine
 */

/**
 * @typedef {Object} MdmSnapshot
 * @property {MdmStatus} state
 * @property {boolean} enabled
 * @property {boolean} installed
 * @property {string | null} version
 * @property {string | null} appBin
 * @property {string | null} cliBin
 * @property {number | null} pid
 * @property {number | null} ipcPort
 * @property {string} dataDir
 * @property {string} downloadDir
 * @property {boolean} downloadDirValid
 * @property {string | null} configWarning
 * @property {string | null} lastError
 * @property {number} restartCount
 */

/**
 * @typedef {Object} MdmManagerOptions
 * @property {string} [binDir]
 * @property {string} [dataDir]
 * @property {Partial<import('../shared/settings-store.js').DownloadServiceSettings>} [settings]
 * @property {boolean} [autoRestart]
 * @property {number} [startupTimeoutMs]
 * @property {number} [stopTimeoutMs]
 * @property {number} [ipcPollIntervalMs]
 * @property {number} [orphanWaitMs]
 * @property {number} [crashBackoffBaseMs]
 * @property {NodeJS.Platform} [platform]
 * @property {string} [homeDir]
 * @property {(line: string) => void} [log]
 * @property {typeof resolveMdmBinaries} [resolveBinariesFn]
 * @property {typeof validateMountPathSafety} [validatePathSafetyFn]
 * @property {typeof readIpcEndpoint} [readIpcEndpointFn]
 * @property {(port: number, timeoutMs?: number) => Promise<boolean>} [isPortOpenFn]
 * @property {MdmIpcClient} [ipcClient]
 * @property {MdmCliClient} [cliClient]
 * @property {typeof spawn} [spawnFn]
 * @property {(pid: number) => Promise<void>} [killTreeFn]
 */

/**
 * Redacts IPC tokens, `Cookie`/`Authorization` headers, signed URL query parameters,
 * and long hex secrets (`>= 32` chars) from MDM sidecar log lines.
 *
 * @param {string} rawText
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function redactMdmLog(rawText, extraSecrets = []) {
  let out = String(rawText ?? '');
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  // Redact JSON `"token": "..."` fields
  out = out.replace(/("token"\s*:\s*")([^"]*)(")/gi, '$1[REDACTED]$3');
  // Redact `token=...` or `token:...` key-value pairs
  out = out.replace(/(\btoken\s*[:=]\s*)([^\s&"',;}\]]+)/gi, '$1[REDACTED]');
  // Redact Cookie / Authorization headers
  out = out.replace(/(\b(?:cookie|set-cookie|authorization)\s*:\s*)([^\r\n]+)/gi, '$1[REDACTED]');
  // Redact query-string signatures & tokens
  out = out.replace(
    /([?&](?:sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential|x-amz-expires|x-amz-date|x-amz-signedheaders|x-goog-signature|awsaccesskeyid|expires|sv|se|sp|sr|st|sas|token|access_token|refresh_token|code|key|pass|password|secret|auth)=)[^&\s"'<>]+/gi,
    '$1[REDACTED]'
  );
  // Redact full URL query strings and fragments in logs
  out = out.replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*/gi, '$1?[REDACTED]');
  out = out.replace(/(https?:\/\/[^\s"'<>#]+)#[^\s"'<>]+/gi, '$1#[REDACTED]');
  // Redact long hex secrets (>= 32 hex chars)
  out = out.replace(/\b[0-9a-f]{32,}\b/gi, '[REDACTED_HEX]');
  return out;
}

/**
 * Builds the CLI argument vector for spawning MDM in headless loopback-only mode.
 *
 * @param {{ dataDir: string, downloadDir: string }} options
 * @returns {string[]}
 */
export function buildMdmSpawnArgs(options) {
  return ['--headless', '--data', options.dataDir, '--downloads', options.downloadDir];
}

/**
 * Builds the isolated environment for spawning MDM with LAN/Aria2 listeners disabled.
 *
 * @param {{ baseEnv?: NodeJS.ProcessEnv, dataDir: string, downloadDir: string }} options
 * @returns {NodeJS.ProcessEnv}
 */
const MDM_ALLOWED_ENV_KEYS = new Set([
  'PATH',
  'Path',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'COMSPEC',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'TZ',
]);

/**
 * Builds a minimal, allowlisted environment for spawning the MDM sidecar.
 *
 * @param {{ dataDir: string, downloadDir: string, baseEnv?: NodeJS.ProcessEnv }} options
 * @returns {NodeJS.ProcessEnv}
 */
export function buildMdmSpawnEnv(options) {
  const src = options.baseEnv ?? process.env;
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined && MDM_ALLOWED_ENV_KEYS.has(k)) {
      env[k] = v;
    }
  }
  env.MDM_REMOTE = 'off';
  env.MDM_ARIA2 = 'off';
  env.MDM_DATA_DIR = options.dataDir;
  env.MDM_DOWNLOADS = options.downloadDir;
  return env;
}

/**
 * Checks whether `127.0.0.1:<port>` is currently accepting TCP connections.
 *
 * @param {number} port
 * @param {number} [timeoutMs=350]
 * @returns {Promise<boolean>}
 */
export function isLocalLoopbackPortOpen(port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (/** @type {boolean} */ open) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

/**
 * Sleeps for `ms` milliseconds using an unref'd timer.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delayMs(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Supervises the headless Mister Download Manager child process with serialised
 * lifecycle transitions, orphan recovery, secret-redacted logging, graceful IPC
 * shutdown, `tree-kill` fallback, and bounded crash auto-restart.
 */
export class MdmManager extends EventEmitter {
  /**
   * @param {MdmManagerOptions} [options]
   */
  constructor(options = {}) {
    super();
    this._platform = options.platform ?? process.platform;
    this._homeDir = options.homeDir ?? os.homedir();
    this._binDir = options.binDir ? path.resolve(options.binDir) : resolveDefaultMdmBinDir();
    this._dataDir = options.dataDir
      ? path.resolve(options.dataDir)
      : options.homeDir
        ? path.join(this._homeDir, '.local-mcp', 'download', 'data')
        : path.join(getDefaultDataDir(), 'download', 'data');
    /** @type {import('../shared/settings-store.js').DownloadServiceSettings} */
    this._settings = mergeDownloadSettings(options.settings, DEFAULT_DOWNLOAD_SETTINGS);
    this.autoRestart = options.autoRestart ?? true;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this._ipcPollIntervalMs = options.ipcPollIntervalMs ?? DEFAULT_IPC_POLL_INTERVAL_MS;
    this._orphanWaitMs = options.orphanWaitMs ?? DEFAULT_ORPHAN_WAIT_MS;
    this._crashBackoffBaseMs = options.crashBackoffBaseMs ?? DEFAULT_CRASH_BACKOFF_BASE_MS;
    this._logFn = options.log ?? null;

    this._resolveBinaries = options.resolveBinariesFn ?? resolveMdmBinaries;
    this._validatePathSafety = options.validatePathSafetyFn ?? validateMountPathSafety;
    this._readIpcEndpoint = options.readIpcEndpointFn ?? readIpcEndpoint;
    this._isPortOpen = options.isPortOpenFn ?? isLocalLoopbackPortOpen;
    this._spawn = options.spawnFn ?? spawn;
    this._killTree = options.killTreeFn ?? killProcessTree;

    this._ipcClient = options.ipcClient ?? new MdmIpcClient({ dataDir: this._dataDir });
    this._cliClient =
      options.cliClient ??
      new MdmCliClient({
        cliBin: () => this._resolveCurrentBinaries().cliBin,
        dataDir: this._dataDir,
        killTreeFn: this._killTree,
      });

    /** @type {import('node:child_process').ChildProcess | null} */
    this._child = null;
    this._reachedRunning = false;
    /** @type {number | null} */
    this._runningPid = null;
    /** @type {number | null} */
    this._runningIpcPort = null;
    /** @type {string | null} */
    this._runningDataDir = null;
    /** @type {string | null} */
    this._runningDownloadDir = null;
    /** @type {string | null} */
    this._runningIpcToken = null;

    /** @type {MdmStatus} */
    this._state = 'stopped';
    /** @type {string | null} */
    this._lastError = null;
    /** @type {string | null} */
    this._configWarning = null;
    this._downloadDirValid = true;
    /** @type {MdmLogLine[]} */
    this._logs = [];

    this._stopping = false;
    this._startAbortRequested = false;
    this._stopGeneration = 0;
    this._cleaningUpStartFailure = false;
    this._restartCount = 0;
    /** @type {number[]} */
    this._recentCrashes = [];
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._restartTimer = null;
    /** @type {AbortController | null} */
    this._startAbortController = null;
    /** @type {Promise<void>} */
    this._lifecycleLock = Promise.resolve();

    // Initialise binary/installation awareness without spawning.
    const resolved = this._resolveCurrentBinaries();
    if (!resolved.installed) {
      this._state = 'not_installed';
    }
  }

  /**
   * Resolves currently installed MDM binaries for the configured `binDir` / `binaryPath`.
   *
   * @returns {import('./mdm-installer.js').ResolvedMdmBinaries}
   */
  _resolveCurrentBinaries() {
    return this._resolveBinaries({
      binDir: this._binDir,
      binaryPath: this._settings.binaryPath,
      platform: this._platform,
    });
  }

  /** @returns {import('../shared/settings-store.js').DownloadServiceSettings} */
  getSettings() {
    return {
      ...this._settings,
      allowedDownloadDirs: [...this._settings.allowedDownloadDirs],
      disabledTools: [...this._settings.disabledTools],
      taskAgent: {
        ...this._settings.taskAgent,
        localFallbackOrder: [...this._settings.taskAgent.localFallbackOrder],
        cloudFallbackOrder: [...this._settings.taskAgent.cloudFallbackOrder],
      },
    };
  }

  /** @returns {MdmIpcClient} */
  getIpcClient() {
    return this._ipcClient;
  }

  /** @returns {MdmCliClient} */
  getCliClient() {
    return this._cliClient;
  }

  /**
   * Resolves the desired default download directory string (before safety validation).
   *
   * @returns {string}
   */
  _resolveDesiredDownloadDir() {
    const configured =
      typeof this._settings.defaultDownloadDir === 'string' ? this._settings.defaultDownloadDir.trim() : '';
    if (configured) return configured;
    const pathApi = this._platform === 'win32' ? path.win32 : path.posix;
    return pathApi.join(this._homeDir, 'Downloads');
  }

  /** @returns {MdmSnapshot} */
  getSnapshot() {
    const bins = this._resolveCurrentBinaries();
    return {
      state: this._state,
      enabled: this._settings.enabled,
      installed: bins.installed,
      version: bins.versionInfo?.version ?? null,
      appBin: bins.appBin,
      cliBin: bins.cliBin,
      pid: this._runningPid ?? this._child?.pid ?? null,
      ipcPort: this._runningIpcPort,
      dataDir: this._runningDataDir ?? this._dataDir,
      downloadDir: this._runningDownloadDir ?? this._resolveDesiredDownloadDir(),
      downloadDirValid: this._downloadDirValid,
      configWarning: this._configWarning,
      lastError: this._lastError,
      restartCount: this._restartCount,
    };
  }

  /**
   * Returns a shallow copy of buffered redacted log lines (most recent `limit` lines if provided).
   *
   * @param {number} [limit]
   * @returns {MdmLogLine[]}
   */
  getLogs(limit) {
    const slice =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? this._logs.slice(-Math.floor(limit))
        : this._logs;
    return slice.map((entry) => ({ ...entry }));
  }

  /**
   * Transitions state to `'installing'` (or clears back to `'stopped'`/`'not_installed'`)
   * while an external installer operation is in flight.
   *
   * @param {boolean} installing
   */
  setInstalling(installing) {
    if (installing) {
      this._setState('installing', null);
    } else if (this._state === 'installing') {
      const bins = this._resolveCurrentBinaries();
      this._setState(bins.installed ? 'stopped' : 'not_installed', bins.installed ? null : MDM_NOT_INSTALLED_MESSAGE);
    }
  }

  /**
   * Enables or disables automatic crash recovery at runtime.
   *
   * @param {boolean} enabled
   */
  setAutoRestart(enabled) {
    this.autoRestart = Boolean(enabled);
    if (!this.autoRestart && this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
  }

  /**
   * Updates managed Download service settings and reports whether runtime-level fields
   * requiring a sidecar restart (`enabled`, `autoStartSidecar`, `binaryPath`, `defaultDownloadDir`) changed.
   *
   * @param {Partial<import('../shared/settings-store.js').DownloadServiceSettings>} nextPatch
   * @returns {{ runtimeSettingsChanged: boolean, settings: import('../shared/settings-store.js').DownloadServiceSettings }}
   */
  updateSettings(nextPatch) {
    const prev = this._settings;
    const next = mergeDownloadSettings(nextPatch, prev);
    const runtimeSettingsChanged =
      prev.enabled !== next.enabled ||
      prev.autoStartSidecar !== next.autoStartSidecar ||
      prev.binaryPath !== next.binaryPath ||
      prev.defaultDownloadDir !== next.defaultDownloadDir;
    this._settings = next;
    return { runtimeSettingsChanged, settings: this.getSettings() };
  }

  /**
   * Serialises lifecycle operations (`start`, `stop`, `restart`) to prevent concurrent spawn races.
   *
   * @param {() => Promise<void>} fn
   * @returns {Promise<void>}
   */
  _withLock(fn) {
    const next = this._lifecycleLock.then(fn, fn);
    this._lifecycleLock = next.catch(() => {});
    return next;
  }

  /**
   * Appends a secret-redacted log line to the 250-line ring buffer and emits `'log'`.
   *
   * @param {'stdout' | 'stderr' | 'system'} stream
   * @param {string} rawText
   */
  _appendLog(stream, rawText) {
    const extraSecrets = this._runningIpcToken ? [this._runningIpcToken] : [];
    const lines = String(rawText ?? '').split(/\r?\n/);
    for (const rawLine of lines) {
      const cleaned = redactMdmLog(rawLine, extraSecrets).trimEnd();
      if (!cleaned) continue;
      /** @type {MdmLogLine} */
      const entry = {
        timestamp: new Date().toISOString(),
        stream,
        text: cleaned,
      };
      this._logs.push(entry);
      this.emit('log', entry);
      if (this._logFn) {
        this._logFn(cleaned);
      }
    }
    if (this._logs.length > MAX_LOG_LINES) {
      this._logs.splice(0, this._logs.length - MAX_LOG_LINES);
    }
  }

  /**
   * Updates lifecycle state and emits `'state'` with the fresh snapshot.
   *
   * @param {MdmStatus} state
   * @param {string | null} [error]
   */
  _setState(state, error = null) {
    this._state = state;
    this._lastError = error;
    this.emit('state', this.getSnapshot());
  }

  /**
   * Resolves and validates the download directory used for MDM's `--downloads` flag.
   * Never throws on an unsafe default `~/Downloads`; records `configWarning` and falls
   * back to `<dataDir>/downloads-staging` while marking `downloadDirValid = false`.
   *
   * @returns {Promise<{ effectiveDownloadDir: string, valid: boolean, warning: string | null }>}
   */
  async _prepareDownloadDirectory() {
    const desired = this._resolveDesiredDownloadDir();
    const safety = this._validatePathSafety(desired, {
      platform: this._platform,
      homeDir: this._homeDir,
    });

    if (safety.safe && safety.resolvedPath) {
      try {
        await mkdir(safety.resolvedPath, { recursive: true });
        return {
          effectiveDownloadDir: safety.resolvedPath,
          valid: true,
          warning: null,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const staging = path.join(this._dataDir, 'downloads-staging');
        await mkdir(staging, { recursive: true });
        return {
          effectiveDownloadDir: staging,
          valid: false,
          warning: `Download directory "${desired}" could not be created (${msg}). Configure a valid Default Download Folder in /download before adding downloads.`,
        };
      }
    }

    const staging = path.join(this._dataDir, 'downloads-staging');
    await mkdir(staging, { recursive: true });
    return {
      effectiveDownloadDir: staging,
      valid: false,
      warning: `Default download folder "${desired}" failed safety validation (${safety.reason || 'blocked path'}). Configure a valid Default Download Folder in /download before adding downloads.`,
    };
  }

  /**
   * Checks for a pre-existing `<dataDir>/ipc.json`. If an orphaned MDM instance is still
   * listening on that port, requests graceful exit and waits briefly so MDM's single-instance
   * lock is released before spawning a new child.
   *
   * @returns {Promise<{ prevToken: string | null, prevMtimeMs: number | null, prevPort: number | null }>}
   */
  async _handleOrphanIpc() {
    let existing;
    try {
      existing = await this._readIpcEndpoint(this._dataDir);
    } catch {
      return { prevToken: null, prevMtimeMs: null, prevPort: null };
    }

    const open = await this._isPortOpen(existing.port).catch(() => false);
    if (!open) {
      // Stale ipc.json from a previous crashed run; remove it cleanly so polling waits for the new file.
      await unlink(path.join(this._dataDir, 'ipc.json')).catch(() => {});
      return { prevToken: existing.token, prevMtimeMs: existing.mtimeMs, prevPort: existing.port };
    }

    this._appendLog(
      'system',
      `Detected orphaned MDM instance on 127.0.0.1:${existing.port}; requesting graceful exit before restart.`
    );
    this._ipcClient.invalidateEndpointCache();
    await this._ipcClient.requestExit(Math.min(1_500, this._orphanWaitMs)).catch(() => {});

    const deadline = Date.now() + this._orphanWaitMs;
    while (Date.now() < deadline) {
      if (this._startAbortRequested) break;
      const stillOpen = await this._isPortOpen(existing.port).catch(() => false);
      if (!stillOpen) break;
      await delayMs(100);
    }

    return {
      prevToken: existing.token,
      prevMtimeMs: existing.mtimeMs,
      prevPort: existing.port,
    };
  }

  /**
   * Polls `<dataDir>/ipc.json` until a fresh endpoint is written and accepting loopback TCP connections.
   * Tolerates transient `ENOENT`, `SyntaxError`, `EBUSY`, and `EPERM` while MDM writes the file.
   *
   * @param {{ prevToken: string | null, prevMtimeMs: number | null, prevPort: number | null }} prev
   * @param {() => 'aborted' | 'exited' | null} shouldAbort
   * @returns {Promise<import('./mdm-client.js').MdmIpcEndpoint>}
   */
  async _waitForFreshIpc(prev, shouldAbort) {
    const deadline = Date.now() + this.startupTimeoutMs;
    while (true) {
      const abortReason = shouldAbort();
      if (abortReason === 'aborted') {
        throw new Error('MDM startup aborted due to stop request.');
      }
      if (abortReason === 'exited') {
        throw new Error('MDM exited before writing ipc.json and opening its Automation API port.');
      }

      try {
        const ep = await this._readIpcEndpoint(this._dataDir);
        const isFresh =
          prev.prevToken === null ||
          ep.token !== prev.prevToken ||
          ep.mtimeMs !== prev.prevMtimeMs ||
          ep.port !== prev.prevPort;

        if (isFresh) {
          const open = await this._isPortOpen(ep.port).catch(() => false);
          if (open) {
            return ep;
          }
        }
      } catch (err) {
        // Tolerate transient file-not-ready / partial-write errors on Windows & POSIX.
        const e = /** @type {NodeJS.ErrnoException} */ (err);
        const transient =
          err instanceof SyntaxError ||
          e?.code === 'ENOENT' ||
          e?.code === 'EBUSY' ||
          e?.code === 'EPERM' ||
          e?.code === 'EACCES' ||
          e?.code === 'ipc_unavailable';
        if (!transient) {
          throw err;
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${this.startupTimeoutMs}ms waiting for MDM ipc.json and Automation API.`);
      }
      await delayMs(this._ipcPollIntervalMs);
    }
  }

  /**
   * Schedules bounded exponential-backoff auto-restart after an unexpected runtime exit.
   * Halts after 5 crashes within 5 minutes and transitions to `'crashed'`.
   *
   * @param {string} crashReason
   */
  _scheduleCrashRecovery(crashReason) {
    if (!this.autoRestart || this._stopping || !this._settings.enabled) return;

    const now = Date.now();
    const fiveMinAgo = now - 5 * 60_000;
    this._recentCrashes = this._recentCrashes.filter((t) => t > fiveMinAgo);
    this._recentCrashes.push(now);

    if (this._recentCrashes.length >= 5) {
      const errMsg = `MDM crashed ${this._recentCrashes.length} times within 5 minutes; auto-restart halted.`;
      this._appendLog('system', errMsg);
      this._setState('crashed', errMsg);
      this.emit('crash_halted', errMsg);
      return;
    }

    const attempt = this._recentCrashes.length;
    const delay = Math.min(16_000, this._crashBackoffBaseMs * 2 ** (attempt - 1));
    this._appendLog('system', `Scheduling MDM auto-restart #${attempt} in ${delay}ms (${crashReason})...`);
    this._setState('restarting', `Auto-restarting in ${Math.max(1, Math.round(delay / 1000))}s...`);
    this.emit('restarting', { attempt, delayMs: delay, reason: crashReason });

    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this._stopping || !this._settings.enabled) return;
      this._restartCount += 1;
      void this.start().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this._appendLog('system', `MDM auto-restart #${attempt} failed: ${msg}`);
        if (!this._stopping && this.autoRestart && this._settings.enabled) {
          this._scheduleCrashRecovery(msg);
        }
      });
    }, delay);
    this._restartTimer.unref?.();
  }

  /**
   * Starts the headless MDM sidecar if installed and enabled.
   * Returns cleanly without throwing when MDM is not installed (transitioning to `'not_installed'`).
   *
   * @returns {Promise<void>}
   */
  start() {
    const gen = this._stopGeneration;
    return this._withLock(() => {
      if (this._stopGeneration !== gen) {
        return Promise.resolve();
      }
      this._startAbortRequested = false;
      this._stopping = false;
      return this._startUnlocked();
    });
  }

  /**
   * Internal unlocked start implementation.
   *
   * @returns {Promise<void>}
   */
  async _startUnlocked() {
    if (this._startAbortRequested) {
      throw new Error('MDM startup aborted due to stop request.');
    }
    if (!this._settings.enabled) {
      this._setState('stopped', null);
      return;
    }
    if (this._child && (this._state === 'running' || this._state === 'starting')) {
      return;
    }

    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }

    const bins = this._resolveCurrentBinaries();
    if (!bins.installed || !bins.appBin) {
      this._appendLog('system', MDM_NOT_INSTALLED_MESSAGE);
      this._setState('not_installed', MDM_NOT_INSTALLED_MESSAGE);
      return;
    }

    const ac = new AbortController();
    this._startAbortController = ac;
    this._stopping = false;
    this._setState('starting', null);

    try {
      await mkdir(this._dataDir, { recursive: true, mode: 0o700 });
      const dirPrep = await this._prepareDownloadDirectory();
      this._downloadDirValid = dirPrep.valid;
      this._configWarning = dirPrep.warning;
      if (dirPrep.warning) {
        this._appendLog('system', `Warning: ${dirPrep.warning}`);
      }

      const prevIpc = await this._handleOrphanIpc();
      if (this._startAbortRequested || ac.signal.aborted) {
        throw new Error('MDM startup aborted due to stop request.');
      }

      const spawnArgs = buildMdmSpawnArgs({
        dataDir: this._dataDir,
        downloadDir: dirPrep.effectiveDownloadDir,
      });
      const spawnEnv = buildMdmSpawnEnv({
        dataDir: this._dataDir,
        downloadDir: dirPrep.effectiveDownloadDir,
      });

      this._appendLog('system', `Starting MDM sidecar (--headless, dataDir: ${this._dataDir})`);
      const child = this._spawn(bins.appBin, spawnArgs, {
        cwd: this._dataDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: spawnEnv,
      });

      this._child = child;
      processRegistry.registerChild(child, { name: bins.appBin, label: 'mdm-sidecar' });
      this._runningPid = child.pid ?? null;
      this._runningDataDir = this._dataDir;
      this._runningDownloadDir = dirPrep.effectiveDownloadDir;
      let exited = false;
      let reachedRunning = false;

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdoutBuf = '';
      let stderrBuf = '';
      const MAX_LINE_BUF = 64 * 1024;
      const flushStreamLines = (
        /** @type {'stdout' | 'stderr'} */ stream,
        /** @type {string} */ text,
        /** @type {boolean} */ flushAll
      ) => {
        const combined = (stream === 'stdout' ? stdoutBuf : stderrBuf) + text;
        const lines = combined.split(/\r?\n/);
        let remainder = flushAll ? '' : (lines.pop() ?? '');
        if (!flushAll && remainder.length > MAX_LINE_BUF) {
          lines.push(remainder.slice(0, MAX_LINE_BUF));
          remainder = '';
        }
        if (stream === 'stdout') {
          stdoutBuf = remainder;
        } else {
          stderrBuf = remainder;
        }
        if (lines.length > 0) {
          this._appendLog(stream, lines.join('\n'));
        }
        if (flushAll && remainder) {
          this._appendLog(stream, remainder);
        }
      };
      child.stdout?.on('data', (chunk) => {
        flushStreamLines('stdout', stdoutDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)), false);
      });
      child.stdout?.on('close', () => {
        flushStreamLines('stdout', stdoutDecoder.end(), true);
      });
      child.stderr?.on('data', (chunk) => {
        flushStreamLines('stderr', stderrDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)), false);
      });
      child.stderr?.on('close', () => {
        flushStreamLines('stderr', stderrDecoder.end(), true);
      });

      child.on('error', (err) => {
        exited = true;
        this._appendLog('system', `MDM process error: ${err.message}`);
        if (!this._stopping && !this._cleaningUpStartFailure) {
          this._setState('crashed', err.message);
        }
      });

      child.on('exit', (code, signal) => {
        exited = true;
        const isCurrentChild = this._child === child;
        if (isCurrentChild) {
          this._child = null;
          this._reachedRunning = false;
          this._runningPid = null;
          this._runningIpcPort = null;
          this._runningDataDir = null;
          this._runningDownloadDir = null;
          this._runningIpcToken = null;
        }
        const reason = `Exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
        this._appendLog('system', `MDM exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`);
        if (!isCurrentChild || this._cleaningUpStartFailure) {
          return;
        }
        if (this._stopping) {
          this._setState('stopped', this._lastError);
        } else if (reachedRunning && this.autoRestart && this._settings.enabled) {
          this._scheduleCrashRecovery(reason);
        } else {
          this._setState('crashed', reason);
        }
      });

      const endpoint = await this._waitForFreshIpc(prevIpc, () =>
        this._startAbortRequested || ac.signal.aborted ? 'aborted' : exited ? 'exited' : null
      );
      if (this._startAbortRequested || ac.signal.aborted) {
        throw new Error('MDM startup aborted due to stop request.');
      }

      this._runningIpcPort = endpoint.port;
      this._runningIpcToken = endpoint.token;
      this._ipcClient.invalidateEndpointCache();

      // Explicitly enable Automation API in --headless mode and verify with list().
      await this._ipcClient.setApiEnabled(true);
      await this._ipcClient.list();

      if (this._startAbortRequested || ac.signal.aborted) {
        throw new Error('MDM startup aborted due to stop request.');
      }

      reachedRunning = true;
      this._reachedRunning = true;
      this._setState('running', null);
      this._appendLog('system', `MDM sidecar ready on 127.0.0.1:${endpoint.port}`);
    } catch (err) {
      const extraSecrets = this._runningIpcToken ? [this._runningIpcToken] : [];
      const msg = redactMdmLog(err instanceof Error ? err.message : String(err), extraSecrets);
      if (this._startAbortRequested) {
        await this._stopUnlocked(null, true);
      } else {
        await this._stopUnlocked(msg, false);
        if (!this._startAbortRequested && (this._state !== 'crashed' || this._lastError !== msg)) {
          this._setState('crashed', msg);
        }
      }
      throw new Error(msg);
    } finally {
      if (this._startAbortController === ac) {
        this._startAbortController = null;
      }
    }
  }

  /**
   * Stops the MDM sidecar cleanly: stops active streaming CLI processes, sends
   * graceful `{"exit": true}` over IPC (bounded wait), and falls back to `tree-kill`.
   *
   * @returns {Promise<void>}
   */
  stop() {
    this._stopGeneration += 1;
    this._startAbortRequested = true;
    this._stopping = true;
    this._startAbortController?.abort(new Error('MDM stop requested.'));
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    return this._withLock(() => this._stopUnlocked(null, true));
  }

  /**
   * Internal unlocked stop implementation.
   *
   * @param {string | null} preserveError
   * @param {boolean} [intentionalStop=true]
   * @returns {Promise<void>}
   */
  async _stopUnlocked(preserveError, intentionalStop = true) {
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }

    const child = this._child;
    const prevStopping = this._stopping;
    const prevCleaningUp = this._cleaningUpStartFailure;
    this._stopping = true;
    this._cleaningUpStartFailure = !intentionalStop;
    this._lastError = preserveError;

    try {
      // 1. Always terminate any in-flight streaming CLI child trees (video-get / yt-dlp / ffmpeg).
      await this._cliClient.stopActiveProcesses().catch(() => {});

      if (!child || !child.pid) {
        this._clearRunningState();
        if (!this._startAbortRequested || intentionalStop) {
          const bins = this._resolveCurrentBinaries();
          const nextState = intentionalStop ? (bins.installed ? 'stopped' : 'not_installed') : 'crashed';
          this._setState(nextState, preserveError);
        }
        return;
      }

      const pid = child.pid;
      const alreadyExited = () => child.exitCode !== null || child.signalCode !== null;
      const exitPromise = new Promise((resolve) => {
        if (alreadyExited()) {
          resolve(undefined);
          return;
        }
        child.once('exit', () => resolve(undefined));
      });

      // 2. Best-effort graceful IPC exit so MDM flushes downloads.json and torrent states.
      if (this._runningIpcPort !== null && !alreadyExited()) {
        await this._ipcClient.requestExit(Math.min(2_000, this.stopTimeoutMs)).catch(() => {});
        await this._waitForExitWithTimeout(exitPromise, this.stopTimeoutMs);
      }

      // 3. Fallback to tree-kill if the process is still alive.
      if (!alreadyExited()) {
        await this._killTree(pid).catch(() => {});
        await this._waitForExitWithTimeout(exitPromise, Math.min(2_000, this.stopTimeoutMs));
      }

      this._clearRunningState();
      this._setState(intentionalStop ? 'stopped' : 'crashed', preserveError);
    } finally {
      this._stopping = intentionalStop ? true : prevStopping;
      this._cleaningUpStartFailure = prevCleaningUp;
    }
  }

  /**
   * Waits for a child exit promise up to `timeoutMs`.
   *
   * @param {Promise<unknown>} exitPromise
   * @param {number} timeoutMs
   * @returns {Promise<void>}
   */
  async _waitForExitWithTimeout(exitPromise, timeoutMs) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      await Promise.race([
        exitPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(50, timeoutMs));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Clears runtime-bound state fields without mutating `_settings`.
   */
  _clearRunningState() {
    this._child = null;
    this._reachedRunning = false;
    this._runningPid = null;
    this._runningIpcPort = null;
    this._runningDataDir = null;
    this._runningDownloadDir = null;
    this._runningIpcToken = null;
    this._ipcClient.invalidateEndpointCache();
  }

  /**
   * Performs a serialised `stop()` -> `start()` restart so overlapping calls never race.
   *
   * @returns {Promise<void>}
   */
  restart() {
    this._stopGeneration += 1;
    const gen = this._stopGeneration;
    this._startAbortRequested = true;
    this._startAbortController?.abort(new Error('MDM restart requested.'));
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    return this._withLock(async () => {
      if (this._stopGeneration !== gen) {
        return;
      }
      this._setState('restarting', null);
      await this._stopUnlocked(null, true);
      if (this._stopGeneration !== gen) {
        return;
      }
      this._startAbortRequested = false;
      this._stopping = false;
      this._recentCrashes = [];
      if (this._settings.enabled) {
        await this._startUnlocked();
      }
    });
  }
}
