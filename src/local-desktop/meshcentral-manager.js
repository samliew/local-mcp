// @ts-check
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { killProcessTree } from '../shared/force-stop.js';
import { processRegistry } from '../shared/process-registry.js';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';
import {
  ensureDefaultDeviceGroup,
  ensureMeshCentralBootstrapped,
  hasInternalMeshCentralCerts,
  inspectMeshCentralWebCert,
  provisionTailscaleMeshCentralCert,
  resolveDefaultMeshCentralBaseDir,
  resolveMeshCentralEntry,
  resolveMeshCentralPaths,
  resolveMeshCtrlEntry,
} from '../../scripts/setup-meshcentral.mjs';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../shared/settings-store.js';

const execFileAsync = promisify(execFile);

export const MESHCENTRAL_NOT_INSTALLED_MESSAGE =
  'MeshCentral is not installed. Run npm install to install the meshcentral package.';

/**
 * @typedef {'not_installed' | 'stopped' | 'starting' | 'running' | 'restarting' | 'crashed'} MeshCentralStatus
 */

/**
 * @typedef {{ timestamp: string, stream: 'stdout' | 'stderr' | 'system', text: string }} MeshCentralLogLine
 */

/**
 * @typedef {Object} MeshCentralSnapshot
 * @property {MeshCentralStatus} state
 * @property {boolean} enabled
 * @property {boolean} installed
 * @property {number} port
 * @property {boolean} lanOnly
 * @property {string} externalHost
 * @property {string | null} lastError
 * @property {number | null} pid
 * @property {number} restartCount
 * @property {string | null} localNodeId
 * @property {boolean} agentEnrolled
 * @property {boolean} agentOnline
 * @property {string} baseDir
 * @property {string} dataDir
 * @property {string} loginKeyFile
 */

/**
 * @typedef {Object} MeshCentralManagerOptions
 * @property {string} [baseDir]
 * @property {Partial<import('../shared/settings-store.js').MeshCentralSettings>} [settings]
 * @property {boolean} [autoRestart]
 * @property {number} [startupTimeoutMs]
 * @property {number} [stopTimeoutMs]
 * @property {number} [revokeTimeoutMs]
 * @property {number} [crashBackoffBaseMs]
 * @property {string} [meshcentralEntry]
 * @property {string} [meshctrlEntry]
 * @property {() => boolean} [isInstalledFn]
 * @property {string} [nodeExecPath]
 * @property {string} [tailscaleBin]
 * @property {(line: string) => void} [log]
 * @property {(opts: { baseDir: string, settings: import('../shared/settings-store.js').MeshCentralSettings, signal?: AbortSignal }) => Promise<unknown>} [bootstrapFn]
 * @property {(opts: { paths: import('../../scripts/setup-meshcentral.mjs').MeshCentralPaths, settings: import('../shared/settings-store.js').MeshCentralSettings, force?: boolean, signal?: AbortSignal }) => Promise<import('../../scripts/setup-meshcentral.mjs').TailscaleCertProvisionResult>} [provisionTailscaleCertFn]
 * @property {(opts: { baseDir: string, settings: import('../shared/settings-store.js').MeshCentralSettings, signal?: AbortSignal }) => Promise<unknown>} [ensureDeviceGroupFn]
 * @property {(opts: { baseDir: string, settings: import('../shared/settings-store.js').MeshCentralSettings, runningPort: number, localNodeId: string | null, timeoutMs: number }) => Promise<{ revoked: number }>} [revokeActiveSharesFn]
 * @property {(opts: { baseDir: string, settings: import('../shared/settings-store.js').MeshCentralSettings, signal?: AbortSignal }) => Promise<{ localNodeId: string | null, agentEnrolled: boolean, agentOnline?: boolean }>} [probeLocalNodeFn]
 * @property {(port: number) => Promise<boolean>} [isPortOpenFn]
 * @property {(port: number, timeoutMs: number, shouldAbort: () => 'aborted' | 'exited' | null) => Promise<void>} [waitForPortFn]
 * @property {(port: number, timeoutMs: number) => Promise<void>} [waitForPortReleaseFn]
 * @property {typeof spawn} [spawnFn]
 * @property {(pid: number) => Promise<void>} [killTreeFn]
 * @property {import('../../scripts/setup-meshcentral.mjs').ExecFileRunner} [execFileFn]
 */

/**
 * Redacts login keys, key-file paths, share URLs, and auth tokens from MeshCentral log lines.
 *
 * @param {string} rawText
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function redactMeshCentralLog(rawText, extraSecrets = []) {
  let out = String(rawText ?? '');
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 8) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/(--(?:loginkeyfile|loginkey|loginpass|pass)(?:=|\s+))(?:"[^"]+"|'[^']+'|\S+)/gi, '$1[REDACTED]');
  out = out.replace(/("(?:loginpass|loginkey|password|pass)"\s*:\s*")([^"]*)(")/gi, '$1[REDACTED]$3');
  out = out.replace(/(Authorization\s*:\s*Bearer\s+)\S+/gi, '$1[REDACTED]');
  out = out.replace(/([?&](?:share|login|token|key|pass|c)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
  out = out.replace(/\b[0-9a-f]{64,}\b/gi, '[REDACTED_HEX]');
  return out;
}

/**
 * Builds direct-launch Node.js arguments for MeshCentral v1.3.1 so it runs directly
 * under `MeshCentralManager` supervision without spawning MeshCentral's own inner child launcher.
 *
 * @param {{
 *   entry: string,
 *   dataDir: string,
 *   filesDir: string,
 *   parentPid?: number,
 *   directLaunch?: boolean,
 * }} options
 * @returns {string[]}
 */
export function buildMeshCentralSpawnArgs(options) {
  const args = [
    '--disable-proto=delete',
    options.entry,
    '--datapath',
    options.dataDir,
    '--filespath',
    options.filesDir,
  ];
  if (options.directLaunch !== false) {
    args.push('--launch', String(options.parentPid ?? process.pid));
  }
  return args;
}

/**
 * Parses share IDs from `meshctrl.js DeviceSharing --id <nodeId>` output defensively.
 *
 * @param {string} rawOutput
 * @returns {string[]}
 */
export function parseShareIdsFromOutput(rawOutput) {
  const text = String(rawOutput ?? '').trim();
  if (!text) return [];

  /** @type {Set<string>} */
  const ids = new Set();

  // Support JSON output if returned by a newer meshctrl version.
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.shares) ? parsed.shares : [];
      for (const item of list) {
        if (item && typeof item === 'object') {
          const candidate = item.publicid ?? item.shareid ?? item.id ?? item._id;
          if (typeof candidate === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(candidate.trim())) {
            ids.add(candidate.trim());
          }
        }
      }
      if (ids.size > 0) return [...ids];
    } catch {
      // Fall through to text parsing.
    }
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const kv = /(?:^|[\s,])(?:identifier|publicid|shareid|id)\s*[:=]\s*([A-Za-z0-9_-]{6,64})\b/i.exec(trimmed);
    if (kv) {
      ids.add(kv[1]);
      continue;
    }
    const shareQuery = /[?&]share=([A-Za-z0-9_-]{6,64})\b/i.exec(trimmed);
    if (shareQuery) {
      ids.add(shareQuery[1]);
      continue;
    }
    // MeshCtrl table lines typically lead with `shareId, guestName, ...`
    const csv = /^([A-Za-z0-9_-]{8,32})\s*,/.exec(trimmed);
    if (csv && !/^id$/i.test(csv[1]) && !/^publicid$/i.test(csv[1])) {
      ids.add(csv[1]);
    }
  }
  return [...ids];
}

/**
 * Checks whether `127.0.0.1:<port>` is currently accepting TCP connections.
 *
 * @param {number} port
 * @param {number} [timeoutMs=350]
 * @returns {Promise<boolean>}
 */
export function isLocalPortOpen(port, timeoutMs = 350) {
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
 * Polls `127.0.0.1:<port>` until it accepts TCP connections, times out, or aborts.
 *
 * @param {number} port
 * @param {number} timeoutMs
 * @param {() => 'aborted' | 'exited' | null} shouldAbort
 * @param {(port: number) => Promise<boolean>} [probeFn]
 * @returns {Promise<void>}
 */
export function waitForLocalPort(port, timeoutMs, shouldAbort, probeFn = isLocalPortOpen) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = async () => {
      const reason = shouldAbort();
      if (reason === 'aborted') {
        reject(new Error('MeshCentral startup aborted due to stop request.'));
        return;
      }
      if (reason === 'exited') {
        reject(new Error('MeshCentral exited before listening on its configured port.'));
        return;
      }
      const open = await probeFn(port).catch(() => false);
      if (open) {
        resolve(undefined);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for MeshCentral on 127.0.0.1:${port}.`));
        return;
      }
      setTimeout(() => {
        void attempt();
      }, 200);
    };
    void attempt();
  });
}

/**
 * Waits briefly until `127.0.0.1:<port>` stops accepting connections so `ExactPorts: true`
 * does not fail on immediate restarts.
 *
 * @param {number} port
 * @param {number} [timeoutMs=3000]
 * @param {(port: number) => Promise<boolean>} [probeFn]
 * @returns {Promise<void>}
 */
export async function waitForLocalPortRelease(port, timeoutMs = 3_000, probeFn = isLocalPortOpen) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await probeFn(port).catch(() => false);
    if (!open) return;
    await new Promise((r) => {
      setTimeout(r, 100);
    });
  }
}

/**
 * Terminates a MeshCentral process tree cleanly (hidden `taskkill` on Windows, `tree-kill` on POSIX).
 *
 * @param {number} pid
 * @returns {Promise<void>}
 */
export function killMeshCentralTree(pid) {
  return killProcessTree(pid);
}

/**
 * Default safe `execFile` wrapper (`shell: false`).
 *
 * @type {import('../../scripts/setup-meshcentral.mjs').ExecFileRunner}
 */
async function defaultExecFile(file, args, options) {
  const { stdout, stderr } = await execFileAsync(file, args, {
    ...options,
    shell: false,
    encoding: 'utf8',
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

/**
 * Finds this host's enrolled MeshAgent node ID from `ListDevices --json` output,
 * distinguishing enrolled-but-offline agents (`agentOnline: false`) from online ones (`agentOnline: true`).
 * Strictly pinned to `os.hostname()` (case-insensitive) — never falls back to a foreign host.
 *
 * @param {string} rawJson
 * @param {string} [localHostname]
 * @returns {{ localNodeId: string | null, agentEnrolled: boolean, agentOnline: boolean }}
 */
export function matchLocalHostNodeFromDevicesJson(rawJson, localHostname = os.hostname()) {
  const trimmed = String(rawJson ?? '').trim();
  if (!trimmed) return { localNodeId: null, agentEnrolled: false, agentOnline: false };
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return { localNodeId: null, agentEnrolled: false, agentOnline: false };
    const hostLower = localHostname.trim().toLowerCase();
    /** @type {Array<{ id: string, online: boolean }>} */
    const matching = [];
    for (const dev of parsed) {
      if (!dev || typeof dev !== 'object') continue;
      const d = /** @type {Record<string, unknown>} */ (dev);
      const id = typeof d._id === 'string' ? d._id : '';
      if (!id) continue;
      const name = String(d.name ?? '')
        .trim()
        .toLowerCase();
      const host = String(d.host ?? '')
        .trim()
        .toLowerCase();
      const shortName = name.split('.')[0];
      const shortHost = host.split('.')[0];
      const localShort = hostLower.split('.')[0];
      if (
        name === hostLower ||
        host === hostLower ||
        (localShort && (shortName === localShort || shortHost === localShort))
      ) {
        const conn = Number(d.conn ?? 0);
        matching.push({ id, online: Number.isFinite(conn) && conn > 0 });
      }
    }
    if (matching.length === 0) return { localNodeId: null, agentEnrolled: false, agentOnline: false };
    const online = matching.find((m) => m.online);
    return {
      localNodeId: (online ?? matching[0]).id,
      agentEnrolled: true,
      agentOnline: Boolean(online),
    };
  } catch {
    return { localNodeId: null, agentEnrolled: false, agentOnline: false };
  }
}

/**
 * Supervises the local MeshCentral child process under `<config.dataDir>/meshcentral/`
 * with serialized lifecycle transitions, secret-redacted logging, best-effort share
 * revocation on stop, clean `tree-kill` teardown, and bounded crash auto-restart.
 */
export class MeshCentralManager extends EventEmitter {
  /**
   * @param {MeshCentralManagerOptions} [options]
   */
  constructor(options = {}) {
    super();
    this._baseDir = options.baseDir ? path.resolve(options.baseDir) : resolveDefaultMeshCentralBaseDir();
    this._paths = resolveMeshCentralPaths(this._baseDir);
    /** @type {import('../shared/settings-store.js').MeshCentralSettings} */
    this._settings = mergeMeshCentralSettings(options.settings, DEFAULT_MESHCENTRAL_SETTINGS);
    this.autoRestart = options.autoRestart ?? true;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000;
    this.revokeTimeoutMs = options.revokeTimeoutMs ?? 6_000;
    this._crashBackoffBaseMs = options.crashBackoffBaseMs ?? 1_000;
    this._meshcentralEntry = options.meshcentralEntry
      ? path.resolve(options.meshcentralEntry)
      : resolveMeshCentralEntry();
    this._meshctrlEntry = options.meshctrlEntry ? path.resolve(options.meshctrlEntry) : resolveMeshCtrlEntry();
    this._isInstalledFn = options.isInstalledFn ?? null;
    this._nodeExecPath = options.nodeExecPath || process.execPath;
    this._tailscaleBin = options.tailscaleBin || 'tailscale';
    this._logFn = options.log ?? null;
    this._bootstrapFn = options.bootstrapFn ?? null;
    this._provisionTailscaleCertFn = options.provisionTailscaleCertFn ?? null;
    this._firstBootCertAttempted = false;
    this._ensureDeviceGroupFn = options.ensureDeviceGroupFn ?? null;
    this._revokeActiveSharesFn = options.revokeActiveSharesFn ?? null;
    this._probeLocalNodeFn = options.probeLocalNodeFn ?? null;
    this._isPortOpen = options.isPortOpenFn ?? isLocalPortOpen;
    this._waitForPort =
      options.waitForPortFn ??
      ((port, timeoutMs, shouldAbort) => waitForLocalPort(port, timeoutMs, shouldAbort, this._isPortOpen));
    this._waitForPortRelease =
      options.waitForPortReleaseFn ?? ((port, timeoutMs) => waitForLocalPortRelease(port, timeoutMs, this._isPortOpen));
    this._spawn = options.spawnFn ?? spawn;
    this._hasCustomSpawn = Boolean(options.spawnFn);
    this._killTree = options.killTreeFn ?? killMeshCentralTree;
    this._execFile = options.execFileFn ?? defaultExecFile;
    this._hasCustomExecFile = Boolean(options.execFileFn);

    /** @type {import('node:child_process').ChildProcess | null} */
    this._child = null;
    this._reachedRunning = false;
    const initiallyInstalled = this._isInstalled();
    /** @type {number | null} */
    this._runningPort = null;
    /** @type {string | null} */
    this._runningLoginUser = null;
    /** @type {MeshCentralStatus} */
    this._state = initiallyInstalled ? 'stopped' : 'not_installed';
    /** @type {string | null} */
    this._lastError = initiallyInstalled ? null : MESHCENTRAL_NOT_INSTALLED_MESSAGE;
    /** @type {string | null} */
    this._localNodeId = null;
    /** @type {boolean} */
    this._agentEnrolled = false;
    /** @type {boolean} */
    this._agentOnline = false;
    /** @type {MeshCentralLogLine[]} */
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
  }

  /**
   * Returns whether the MeshCentral server package is installed on disk.
   *
   * @returns {boolean}
   */
  _isInstalled() {
    if (this._isInstalledFn) return Boolean(this._isInstalledFn());
    if (this._hasCustomSpawn) return true;
    return existsSync(this._meshcentralEntry);
  }

  /** @returns {import('../shared/settings-store.js').MeshCentralSettings} */
  getSettings() {
    return { ...this._settings };
  }

  /** @returns {import('../../scripts/setup-meshcentral.mjs').MeshCentralPaths} */
  getPaths() {
    return { ...this._paths };
  }

  /** @returns {MeshCentralSnapshot} */
  getSnapshot() {
    const installed = this._isInstalled();
    return {
      state: this._state,
      enabled: this._settings.enabled,
      installed,
      port: this._runningPort ?? this._settings.port,
      lanOnly: this._settings.lanOnly,
      externalHost: this._settings.externalHost,
      lastError: this._lastError,
      pid: this._child?.pid ?? null,
      restartCount: this._restartCount,
      localNodeId: installed ? this._localNodeId : null,
      agentEnrolled: installed ? this._agentEnrolled : false,
      agentOnline: installed ? this._agentOnline : false,
      baseDir: this._paths.baseDir,
      dataDir: this._paths.dataDir,
      loginKeyFile: this._paths.loginKeyFile,
    };
  }

  /** @returns {MeshCentralLogLine[]} */
  getLogs() {
    return this._logs.map((entry) => ({ ...entry }));
  }

  /**
   * Updates cached local host node enrollment state (used by Phase 3/4 probes).
   *
   * @param {{ localNodeId: string | null, agentEnrolled: boolean, agentOnline?: boolean }} info
   */
  setLocalNodeInfo(info) {
    const nextOnline = info.agentOnline ?? false;
    const changed =
      this._localNodeId !== info.localNodeId ||
      this._agentEnrolled !== info.agentEnrolled ||
      this._agentOnline !== nextOnline;
    this._localNodeId = info.localNodeId;
    this._agentEnrolled = info.agentEnrolled;
    this._agentOnline = nextOnline;
    if (changed) {
      this.emit('state', this.getSnapshot());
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
   * Updates managed MeshCentral settings and reports whether server-level fields
   * requiring a process restart (`enabled`, `port`, `lanOnly`, `externalHost`, `loginUser`) changed.
   *
   * @param {Partial<import('../shared/settings-store.js').MeshCentralSettings>} nextPatch
   * @returns {{ serverSettingsChanged: boolean, settings: import('../shared/settings-store.js').MeshCentralSettings }}
   */
  updateSettings(nextPatch) {
    const prev = this._settings;
    const next = mergeMeshCentralSettings(nextPatch, prev);
    const serverSettingsChanged =
      prev.enabled !== next.enabled ||
      prev.port !== next.port ||
      prev.lanOnly !== next.lanOnly ||
      prev.externalHost !== next.externalHost ||
      prev.loginUser !== next.loginUser;
    this._settings = next;
    return { serverSettingsChanged, settings: { ...next } };
  }

  /**
   * Serializes lifecycle operations (`start`, `stop`, `restart`) to prevent concurrent spawn races.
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
   * Appends a redacted log line to the ring buffer and emits `'log'`.
   *
   * @param {'stdout' | 'stderr' | 'system'} stream
   * @param {string} rawText
   */
  _appendLog(stream, rawText) {
    const lines = String(rawText ?? '').split(/\r?\n/);
    for (const rawLine of lines) {
      const cleaned = redactMeshCentralLog(rawLine, [this._paths.loginKeyFile]).trimEnd();
      if (!cleaned) continue;
      /** @type {MeshCentralLogLine} */
      const entry = {
        timestamp: new Date().toISOString(),
        stream,
        text: cleaned,
      };
      this._logs.push(entry);
      if (this._logs.length > 200) {
        this._logs.splice(0, this._logs.length - 200);
      }
      this.emit('log', entry);
      if (this._logFn) {
        this._logFn(cleaned);
      }
    }
  }

  /**
   * Updates lifecycle state and emits `'state'`.
   *
   * @param {MeshCentralStatus} state
   * @param {string | null} [error]
   */
  _setState(state, error = null) {
    this._state = state;
    this._lastError = error;
    this.emit('state', this.getSnapshot());
  }

  /**
   * Runs idempotent MeshCentral bootstrap (`config.json` merge, offline admin account, `mcp-loginkey.txt`,
   * and Tailscale TLS cert provisioning when internal certificates exist).
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<unknown>}
   */
  async ensureBootstrapped(signal) {
    if (this._bootstrapFn) {
      return this._bootstrapFn({ baseDir: this._paths.baseDir, settings: this.getSettings(), signal });
    }
    const res = await ensureMeshCentralBootstrapped({
      baseDir: this._paths.baseDir,
      settings: this.getSettings(),
      meshcentralEntry: this._meshcentralEntry,
      nodeExecPath: this._nodeExecPath,
      tailscaleBin: this._tailscaleBin,
      execFileFn: this._execFile,
      signal,
    });
    if (res.tailscaleCert?.provisioned && res.tailscaleCert.updated && res.tailscaleCert.dnsName) {
      this._appendLog('system', `Provisioned Tailscale TLS certificate for ${res.tailscaleCert.dnsName}`);
    }
    return res;
  }

  /**
   * Provisions or renews MeshCentral's Tailscale TLS web certificate best-effort.
   *
   * @param {{ force?: boolean, signal?: AbortSignal }} [opts]
   * @returns {Promise<import('../../scripts/setup-meshcentral.mjs').TailscaleCertProvisionResult>}
   */
  async provisionTailscaleCert(opts = {}) {
    if (this._provisionTailscaleCertFn) {
      return this._provisionTailscaleCertFn({
        paths: this._paths,
        settings: this.getSettings(),
        force: Boolean(opts.force),
        signal: opts.signal,
      });
    }
    const res = await provisionTailscaleMeshCentralCert({
      paths: this._paths,
      settings: this.getSettings(),
      tailscaleBin: this._tailscaleBin,
      force: Boolean(opts.force),
      signal: opts.signal,
    });
    if (res.provisioned && res.updated && res.dnsName) {
      this._appendLog('system', `Provisioned Tailscale TLS certificate for ${res.dnsName}`);
    }
    return res;
  }

  /**
   * Best-effort revokes all active MeshCentral device sharing links for this host's node
   * within a bounded timeout so bearer links never outlive a shutdown or Full Restart.
   *
   * @param {number} [timeoutMs]
   * @returns {Promise<{ revoked: number }>}
   */
  async revokeAllActiveShares(timeoutMs = this.revokeTimeoutMs) {
    const boundedMs = Math.max(250, timeoutMs);
    const effectivePort = this._runningPort ?? this._settings.port;
    const effectiveLoginUser = this._runningLoginUser ?? this._settings.loginUser;
    if (this._revokeActiveSharesFn) {
      return this._runWithTimeout(
        () =>
          /** @type {NonNullable<MeshCentralManagerOptions['revokeActiveSharesFn']>} */ (this._revokeActiveSharesFn)({
            baseDir: this._paths.baseDir,
            settings: { ...this.getSettings(), port: effectivePort, loginUser: effectiveLoginUser },
            runningPort: effectivePort,
            localNodeId: this._localNodeId,
            timeoutMs: boundedMs,
          }),
        boundedMs,
        { revoked: 0 }
      );
    }

    if (!this._hasCustomExecFile && (!existsSync(this._meshctrlEntry) || !existsSync(this._paths.loginKeyFile))) {
      return { revoked: 0 };
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), boundedMs);
    timer.unref?.();

    try {
      const authArgs = [
        '--url',
        `wss://127.0.0.1:${effectivePort}`,
        '--loginuser',
        effectiveLoginUser,
        '--loginkeyfile',
        this._paths.loginKeyFile,
      ];
      const execOpts = {
        cwd: this._paths.baseDir,
        env: buildMinimalSubprocessEnv(),
        timeout: boundedMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        signal: ac.signal,
      };

      // Always resolve the live local host node via ListDevices so a stale cached/default node ID
      // never prevents share revocation after an agent reinstall.
      let nodeId = this._localNodeId;
      try {
        const listRes = await this._execFile(
          this._nodeExecPath,
          [this._meshctrlEntry, 'ListDevices', '--json', ...authArgs],
          execOpts
        );
        const matched = matchLocalHostNodeFromDevicesJson(listRes.stdout);
        this._localNodeId = matched.localNodeId;
        this._agentEnrolled = matched.agentEnrolled;
        this._agentOnline = matched.agentOnline;
        nodeId = matched.localNodeId;
      } catch {
        // Fall back to last known live node ID if ListDevices failed/timed out.
      }
      if (ac.signal.aborted || !nodeId) return { revoked: 0 };

      const sharesRes = await this._execFile(
        this._nodeExecPath,
        [this._meshctrlEntry, 'DeviceSharing', '--id', nodeId, ...authArgs],
        execOpts
      );
      const shareIds = parseShareIdsFromOutput(sharesRes.stdout);
      let revoked = 0;
      for (const shareId of shareIds) {
        if (ac.signal.aborted) break;
        try {
          await this._execFile(
            this._nodeExecPath,
            [this._meshctrlEntry, 'DeviceSharing', '--id', nodeId, '--remove', shareId, ...authArgs],
            execOpts
          );
          revoked += 1;
        } catch {
          // Continue revoking remaining active share links even if one fails.
        }
      }
      return { revoked };
    } catch {
      return { revoked: 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Executes an async function with a hard timeout fallback.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @param {number} timeoutMs
   * @param {T} fallback
   * @returns {Promise<T>}
   */
  async _runWithTimeout(fn, timeoutMs, fallback) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      return await Promise.race([
        fn().catch(() => fallback),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(fallback), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Schedules bounded exponential-backoff auto-restart after an unexpected runtime exit.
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
      const errMsg = `MeshCentral crashed ${this._recentCrashes.length} times within 5 minutes; auto-restart halted.`;
      this._appendLog('system', errMsg);
      this._setState('crashed', errMsg);
      this.emit('crash_halted', errMsg);
      return;
    }

    const attempt = this._recentCrashes.length;
    const delayMs = Math.min(16_000, this._crashBackoffBaseMs * 2 ** (attempt - 1));
    this._appendLog('system', `Scheduling auto-restart #${attempt} in ${delayMs}ms (${crashReason})...`);
    this._setState('restarting', `Auto-restarting in ${Math.max(1, Math.round(delayMs / 1000))}s...`);
    this.emit('restarting', { attempt, delayMs, reason: crashReason });

    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this._stopping || !this._settings.enabled) return;
      this._restartCount += 1;
      void this.start().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this._appendLog('system', `Auto-restart #${attempt} failed: ${msg}`);
        if (!this._stopping && this.autoRestart && this._settings.enabled) {
          this._scheduleCrashRecovery(msg);
        }
      });
    }, delayMs);
    this._restartTimer.unref?.();
  }

  /**
   * Bootstraps, spawns, and waits for MeshCentral to become ready on its configured port.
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
      throw new Error('MeshCentral startup aborted due to stop request.');
    }
    if (!this._settings.enabled) {
      if (this._isInstalled()) {
        this._setState('stopped', null);
      } else {
        this._setState('not_installed', MESHCENTRAL_NOT_INSTALLED_MESSAGE);
      }
      return;
    }
    if (!this._isInstalled()) {
      this._appendLog('system', MESHCENTRAL_NOT_INSTALLED_MESSAGE);
      this._setState('not_installed', MESHCENTRAL_NOT_INSTALLED_MESSAGE);
      return;
    }
    if (this._child && (this._state === 'running' || this._state === 'starting')) {
      return;
    }

    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }

    const startGen = this._stopGeneration;
    const ac = new AbortController();
    this._startAbortController = ac;
    this._stopping = false;
    this._setState('starting', null);

    try {
      await this.ensureBootstrapped(ac.signal);
      if (this._startAbortRequested || ac.signal.aborted) {
        throw new Error('MeshCentral startup aborted due to stop request.');
      }

      if (!this._hasCustomSpawn && !existsSync(this._meshcentralEntry)) {
        throw new Error(`MeshCentral entrypoint not found at ${this._meshcentralEntry}.`);
      }

      const startPort = this._settings.port;
      const startLoginUser = this._settings.loginUser;

      // Wait briefly if a just-stopped process is still releasing the port.
      let portBusy = await this._isPortOpen(startPort);
      if (portBusy) {
        await new Promise((r) => {
          setTimeout(r, 250);
        });
        if (this._startAbortRequested || ac.signal.aborted) {
          throw new Error('MeshCentral startup aborted due to stop request.');
        }
        portBusy = await this._isPortOpen(startPort);
      }
      if (portBusy) {
        const errMsg = `Port 127.0.0.1:${startPort} is already in use by another process.`;
        this._setState('crashed', errMsg);
        throw new Error(errMsg);
      }

      const spawnArgs = buildMeshCentralSpawnArgs({
        entry: this._meshcentralEntry,
        dataDir: this._paths.dataDir,
        filesDir: this._paths.filesDir,
        parentPid: process.pid,
        directLaunch: true,
      });

      this._appendLog('system', `Starting MeshCentral on port ${startPort} (cwd: ${this._paths.baseDir})`);
      const child = this._spawn(this._nodeExecPath, spawnArgs, {
        cwd: this._paths.baseDir,
        env: buildMinimalSubprocessEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
      child.stdin?.on('error', () => {});

      this._child = child;
      processRegistry.registerChild(child, { name: this._nodeExecPath, label: 'meshcentral' });
      this._runningPort = startPort;
      this._runningLoginUser = startLoginUser;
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
        this._appendLog('system', `Process error: ${err.message}`);
        if (!this._stopping && !this._cleaningUpStartFailure) {
          this._setState('crashed', err.message);
        }
      });

      child.on('exit', (code, signal) => {
        exited = true;
        if (this._child === child) {
          this._child = null;
          this._reachedRunning = false;
          this._runningPort = null;
          this._runningLoginUser = null;
          this._agentOnline = false;
        }
        const reason = `Exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
        this._appendLog('system', `MeshCentral exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`);
        if (this._cleaningUpStartFailure || this._stopping) {
          return;
        }
        if (reachedRunning && this.autoRestart && this._settings.enabled) {
          this._scheduleCrashRecovery(reason);
        } else {
          this._setState('crashed', reason);
        }
      });

      await this._waitForPort(startPort, this.startupTimeoutMs, () =>
        this._startAbortRequested || ac.signal.aborted ? 'aborted' : exited ? 'exited' : null
      );
      if (this._startAbortRequested || ac.signal.aborted) {
        throw new Error('MeshCentral startup aborted due to stop request.');
      }

      // On first boot after MeshCentral generates its 4 internal RSA certificates, upgrade
      // its self-signed web cert to a trusted Tailscale TLS cert and reload once.
      const allowAutoCert = Boolean(this._provisionTailscaleCertFn) || (!this._hasCustomSpawn && !this._bootstrapFn);
      if (allowAutoCert && !this._firstBootCertAttempted) {
        this._firstBootCertAttempted = true;
        const certInfo = inspectMeshCentralWebCert(this._paths);
        if (
          !certInfo.isTailscale &&
          (Boolean(this._provisionTailscaleCertFn) || hasInternalMeshCentralCerts(this._paths))
        ) {
          const tsCertRes = await this.provisionTailscaleCert({ signal: ac.signal }).catch(() => null);
          if (tsCertRes?.provisioned && tsCertRes.updated && !this._startAbortRequested && !ac.signal.aborted) {
            this._appendLog(
              'system',
              `Reloading MeshCentral to activate Tailscale TLS certificate (${tsCertRes.dnsName || 'ts.net'})...`
            );
            await this._stopUnlocked(null, true, false);
            if (this._stopGeneration !== startGen || this._startAbortRequested || ac.signal.aborted) {
              throw new Error('MeshCentral startup aborted due to stop request.');
            }
            this._startAbortRequested = false;
            this._stopping = false;
            return await this._startUnlocked();
          }
        }
      }

      // Ensure default "Local MCP" device group exists (best-effort, never blocks running state).
      await this._ensureDefaultGroupBestEffort(ac.signal, startPort, startLoginUser);
      if (this._startAbortRequested || ac.signal.aborted) {
        throw new Error('MeshCentral startup aborted due to stop request.');
      }

      // Probe local host agent enrollment best-effort.
      await this._probeLocalNodeBestEffort(ac.signal, startPort, startLoginUser);

      reachedRunning = true;
      this._reachedRunning = true;
      this._setState('running', null);
      this._appendLog('system', `MeshCentral ready on https://127.0.0.1:${startPort}`);
    } catch (err) {
      const msg = redactMeshCentralLog(err instanceof Error ? err.message : String(err), [this._paths.loginKeyFile]);
      if (this._startAbortRequested) {
        await this._stopUnlocked(null, true, false);
      } else {
        await this._stopUnlocked(msg, false, false);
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
   * Ensures the default `"Local MCP"` device group exists after MeshCentral starts.
   *
   * @param {AbortSignal} [signal]
   * @param {number} [port]
   * @param {string} [loginUser]
   * @returns {Promise<void>}
   */
  async _ensureDefaultGroupBestEffort(
    signal,
    port = this._runningPort ?? this._settings.port,
    loginUser = this._runningLoginUser ?? this._settings.loginUser
  ) {
    try {
      const effectiveSettings = { ...this.getSettings(), port, loginUser };
      if (this._ensureDeviceGroupFn) {
        await this._ensureDeviceGroupFn({ baseDir: this._paths.baseDir, settings: effectiveSettings, signal });
        return;
      }
      if (!this._hasCustomExecFile && (!existsSync(this._meshctrlEntry) || !existsSync(this._paths.loginKeyFile)))
        return;
      await ensureDefaultDeviceGroup({
        baseDir: this._paths.baseDir,
        settings: effectiveSettings,
        meshctrlEntry: this._meshctrlEntry,
        nodeExecPath: this._nodeExecPath,
        execFileFn: this._execFile,
        timeoutMs: 10_000,
        signal,
      });
    } catch (err) {
      if (!signal?.aborted) {
        this._appendLog(
          'system',
          `Warning ensuring default device group: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  /**
   * Probes whether this host's local MeshAgent is enrolled and online after startup.
   *
   * @param {AbortSignal} [signal]
   * @param {number} [port]
   * @param {string} [loginUser]
   * @returns {Promise<void>}
   */
  async _probeLocalNodeBestEffort(
    signal,
    port = this._runningPort ?? this._settings.port,
    loginUser = this._runningLoginUser ?? this._settings.loginUser
  ) {
    try {
      const effectiveSettings = { ...this.getSettings(), port, loginUser };
      if (this._probeLocalNodeFn) {
        const res = await this._probeLocalNodeFn({
          baseDir: this._paths.baseDir,
          settings: effectiveSettings,
          signal,
        });
        this._localNodeId = res.localNodeId;
        this._agentEnrolled = res.agentEnrolled;
        this._agentOnline = res.agentOnline ?? Boolean(res.agentEnrolled && res.localNodeId);
        return;
      }
      if (!this._hasCustomExecFile && (!existsSync(this._meshctrlEntry) || !existsSync(this._paths.loginKeyFile)))
        return;
      const authArgs = [
        '--url',
        `wss://127.0.0.1:${port}`,
        '--loginuser',
        loginUser,
        '--loginkeyfile',
        this._paths.loginKeyFile,
      ];
      const listRes = await this._execFile(
        this._nodeExecPath,
        [this._meshctrlEntry, 'ListDevices', '--json', ...authArgs],
        {
          cwd: this._paths.baseDir,
          env: buildMinimalSubprocessEnv(),
          timeout: 8_000,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
          ...(signal ? { signal } : {}),
        }
      );
      const matched = matchLocalHostNodeFromDevicesJson(listRes.stdout);
      this._localNodeId = matched.localNodeId;
      this._agentEnrolled = matched.agentEnrolled;
      this._agentOnline = matched.agentOnline;
    } catch {
      // Non-fatal probe; enrollment will be re-checked on demand.
    }
  }

  /**
   * Stops MeshCentral cleanly: aborts any in-flight start, best-effort revokes active shares,
   * kills the process tree via `tree-kill`, and waits for port release.
   *
   * @returns {Promise<void>}
   */
  stop() {
    this._stopGeneration += 1;
    this._startAbortRequested = true;
    this._stopping = true;
    this._startAbortController?.abort(new Error('MeshCentral stop requested.'));
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    return this._withLock(() => this._stopUnlocked(null, true, true));
  }

  /**
   * Internal unlocked stop implementation.
   *
   * @param {string | null} preserveError
   * @param {boolean} [intentionalStop=true]
   * @param {boolean} [revokeShares=true]
   * @returns {Promise<void>}
   */
  async _stopUnlocked(preserveError, intentionalStop = true, revokeShares = true) {
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    const child = this._child;
    const wasRunning = this._reachedRunning;
    const portToRelease = this._runningPort ?? this._settings.port;
    const prevStopping = this._stopping;
    const prevCleaningUp = this._cleaningUpStartFailure;
    this._stopping = true;
    this._cleaningUpStartFailure = !intentionalStop;
    this._lastError = preserveError;

    try {
      if (!child || !child.pid) {
        this._child = null;
        this._reachedRunning = false;
        this._runningPort = null;
        this._runningLoginUser = null;
        this._agentOnline = false;
        if (!this._startAbortRequested || intentionalStop) {
          if (intentionalStop && !this._isInstalled()) {
            this._setState('not_installed', MESHCENTRAL_NOT_INSTALLED_MESSAGE);
          } else {
            this._setState(intentionalStop ? 'stopped' : 'crashed', preserveError);
          }
        }
        return;
      }

      if (revokeShares && wasRunning) {
        const res = await this.revokeAllActiveShares(this.revokeTimeoutMs).catch(() => ({ revoked: 0 }));
        if (res.revoked > 0) {
          this._appendLog('system', `Revoked ${res.revoked} active share link(s) before shutdown.`);
        }
      }

      const pid = child.pid;
      const exitPromise = new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(undefined);
          return;
        }
        child.once('exit', () => resolve(undefined));
      });

      // Closing stdin signals `--launch` MeshCentral to exit cleanly; allow brief grace before tree-kill.
      try {
        child.stdin?.end();
      } catch {
        // Ignore already-closed stdin.
      }

      if (child.exitCode === null && !child.killed) {
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let graceTimer;
        await Promise.race([
          exitPromise,
          new Promise((resolve) => {
            graceTimer = setTimeout(resolve, Math.min(1_500, this.stopTimeoutMs));
          }),
        ]).finally(() => {
          if (graceTimer) clearTimeout(graceTimer);
        });
      }

      if (child.exitCode === null) {
        try {
          await this._killTree(pid);
        } catch {
          // Continue teardown even if process already exited or killTree errored.
        }
      }

      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let exitTimer;
      try {
        await Promise.race([
          exitPromise,
          new Promise((resolve) => {
            exitTimer = setTimeout(resolve, this.stopTimeoutMs);
          }),
        ]);
      } finally {
        if (exitTimer) clearTimeout(exitTimer);
      }

      await this._waitForPortRelease(portToRelease, Math.min(3_000, this.stopTimeoutMs));
    } finally {
      this._child = null;
      this._reachedRunning = false;
      this._runningPort = null;
      this._runningLoginUser = null;
      this._agentOnline = false;
      if (intentionalStop && !this._isInstalled()) {
        this._setState('not_installed', MESHCENTRAL_NOT_INSTALLED_MESSAGE);
      } else {
        this._setState(intentionalStop ? 'stopped' : 'crashed', preserveError);
      }
      this._stopping = intentionalStop ? true : prevStopping;
      this._cleaningUpStartFailure = prevCleaningUp;
    }
  }

  /**
   * Performs a serialized `stop()` -> `start()` restart so overlapping restart calls never race.
   *
   * @returns {Promise<void>}
   */
  restart() {
    this._stopGeneration += 1;
    const gen = this._stopGeneration;
    this._startAbortRequested = true;
    this._startAbortController?.abort(new Error('MeshCentral restart requested.'));
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    return this._withLock(async () => {
      if (this._stopGeneration !== gen) {
        return;
      }
      this._setState('restarting', null);
      await this._stopUnlocked(null, true, true);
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
