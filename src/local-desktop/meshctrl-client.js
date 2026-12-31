// @ts-check
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_DEVICE_GROUP_CONSENT,
  DEFAULT_DEVICE_GROUP_DESC,
  DEFAULT_DEVICE_GROUP_NAME,
  resolveDefaultMeshCentralBaseDir,
  resolveMeshCentralPaths,
  resolveMeshCtrlEntry,
} from '../../scripts/setup-meshcentral.mjs';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../shared/settings-store.js';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';
import { assertSafeCliArg as assertSafeSharedCliArg } from '../shared/subprocess-runner.js';
import { redactMeshCentralLog } from './meshcentral-manager.js';

const execFileAsync = promisify(execFile);

const ALLOWED_SHARE_TYPES = new Set(['desktop', 'desktop,files']);
const ALLOWED_CONSENT_MODES = new Set(['notify', 'prompt']);
const ALLOWED_POWER_ACTIONS = new Set(['sleep', 'reset', 'off']);
const VALID_SHARE_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{3,63}$/;

/**
 * Rejects leading dashes and control characters in CLI option values.
 *
 * @param {string} label
 * @param {string} value
 */
function assertSafeCliArg(label, value) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${label}: leading dashes and control characters are not allowed.`);
  }
  try {
    assertSafeSharedCliArg(value, label);
  } catch {
    throw new Error(`Invalid ${label}: leading dashes and control characters are not allowed.`);
  }
}

/**
 * Checks whether an HTTP Host header hostname is a loopback, private/LAN/Tailscale IP, or local interface IP.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
export function isAllowedRequestHostname(hostname) {
  const raw = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const lower = raw.toLowerCase();
  if (lower === '0.0.0.0' || lower === '::' || lower === '::0') return false;
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1') return true;
  if (net.isIPv4(raw)) {
    const [a, b] = raw.split('.').map(Number);
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  } else if (net.isIPv6(raw)) {
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) return true;
  }
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.address.toLowerCase() === lower) return true;
    }
  }
  return false;
}

/**
 * @typedef {Object} MeshCtrlDevice
 * @property {string} nodeId
 * @property {string} name
 * @property {string} host
 * @property {string} os
 * @property {boolean} online
 * @property {number} conn
 * @property {string} groupId
 * @property {string} groupName
 * @property {boolean} isLocalHost
 */

/**
 * @typedef {Object} MeshCtrlShareMetadata
 * @property {string} shareId
 * @property {string} name
 * @property {string} type
 * @property {boolean} viewOnly
 * @property {string} consent
 * @property {string | null} startTime
 * @property {string | null} expiresAt
 * @property {number | null} durationMinutes
 */

/**
 * @typedef {Object} MeshCtrlCreatedShare
 * @property {string} shareId
 * @property {string} url
 * @property {string} nodeId
 * @property {string} guestName
 * @property {number} durationMinutes
 * @property {string} expiresAt
 * @property {'desktop' | 'desktop,files'} type
 * @property {boolean} interactive
 * @property {'notify' | 'prompt'} consent
 */

/**
 * @typedef {Object} MeshCtrlDeviceEvent
 * @property {string | null} time
 * @property {string} etype
 * @property {string} action
 * @property {string | null} userid
 * @property {string} msg
 */

/**
 * @typedef {Object} MeshCtrlClientOptions
 * @property {import('./meshcentral-manager.js').MeshCentralManager | null} [manager]
 * @property {string} [baseDir]
 * @property {() => import('../shared/settings-store.js').MeshCentralSettings} [getSettings]
 * @property {string} [meshctrlEntry]
 * @property {string} [nodeExecPath]
 * @property {number} [timeoutMs]
 * @property {() => string} [getHostname]
 * @property {() => string | null} [getFirstLanIpv4]
 * @property {import('../../scripts/setup-meshcentral.mjs').ExecFileRunner} [execFileFn]
 */

/**
 * Checks whether a MeshCentral device's `name` or `host` matches this machine's hostname
 * (case-insensitive exact match or short-name match before the first dot).
 *
 * @param {string} deviceName
 * @param {string} deviceHost
 * @param {string} localHostname
 * @returns {boolean}
 */
export function isLocalHostDevice(deviceName, deviceHost, localHostname) {
  const hostLower = String(localHostname ?? '')
    .trim()
    .toLowerCase();
  if (!hostLower) return false;
  const localShort = hostLower.split('.')[0];
  const nameLower = String(deviceName ?? '')
    .trim()
    .toLowerCase();
  const devHostLower = String(deviceHost ?? '')
    .trim()
    .toLowerCase();
  const shortName = nameLower.split('.')[0];
  const shortHost = devHostLower.split('.')[0];
  if (hostLower.includes('.') && (nameLower.includes('.') || devHostLower.includes('.'))) {
    return nameLower === hostLower || devHostLower === hostLower;
  }
  return (
    nameLower === hostLower ||
    devHostLower === hostLower ||
    Boolean(localShort && (shortName === localShort || shortHost === localShort))
  );
}

/**
 * Returns the preferred non-internal IPv4 LAN address on this host, prioritizing RFC 1918
 * private subnets (`192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`) over CGNAT/other interfaces,
 * or `null` if none exists.
 *
 * @returns {string | null}
 */
const VIRTUAL_IFACE_RE = /^(?:docker|veth|br-|virbr|vboxnet|vmnet|wsl|vethernet|hyper-v|default switch)/i;

export function getFirstLanIpv4() {
  /** @type {string[]} */
  const phys192 = [];
  /** @type {string[]} */
  const physOtherRfc = [];
  /** @type {string[]} */
  const virtRfc = [];
  /** @type {string[]} */
  const other = [];
  const ifaces = os.networkInterfaces();
  for (const [ifaceName, list] of Object.entries(ifaces)) {
    if (!list) continue;
    const isVirtual = VIRTUAL_IFACE_RE.test(ifaceName);
    for (const info of list) {
      if (!info.internal && info.family === 'IPv4' && info.address) {
        const is192 = info.address.startsWith('192.168.');
        const isRfc1918 = is192 || info.address.startsWith('10.') || /^172\.(?:1[6-9]|2\d|3[01])\./.test(info.address);
        if (isRfc1918) {
          if (isVirtual) virtRfc.push(info.address);
          else if (is192) phys192.push(info.address);
          else physOtherRfc.push(info.address);
        } else {
          other.push(info.address);
        }
      }
    }
  }
  for (const bucket of [phys192, physOtherRfc, virtRfc, other]) {
    if (bucket.length > 0) {
      bucket.sort();
      return bucket[0];
    }
  }
  return null;
}

/**
 * Extracts a bare hostname from an HTTP `Host` header (handling IPv6 `[::1]:8933` and `host:port`).
 *
 * @param {string | null | undefined} hostHeader
 * @returns {string | null}
 */
export function extractHostnameFromHeader(hostHeader) {
  const raw = String(hostHeader ?? '').trim();
  if (!raw || /[\s/\\@?#%\r\n\0]/.test(raw)) return null;
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx <= 1) return null;
    return raw.slice(0, closeIdx + 1);
  }
  const colonIdx = raw.indexOf(':');
  const host = colonIdx === -1 ? raw : raw.slice(0, colonIdx);
  return host || null;
}

/**
 * Normalizes a configured `externalHost` by stripping any leading `http(s)://` scheme and trailing slashes.
 *
 * @param {string | null | undefined} externalHost
 * @returns {string}
 */
function normalizeExternalHost(externalHost) {
  return String(externalHost ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

/**
 * Computes the advertised MeshCentral HTTPS base URL using `externalHost` or this host's LAN IPv4.
 *
 * @param {string | null | undefined} externalHost
 * @param {number} port
 * @param {string | null | undefined} [lanIpv4]
 * @returns {string}
 */
export function buildLanBaseUrl(externalHost, port, lanIpv4) {
  const ext = normalizeExternalHost(externalHost);
  if (ext) {
    if (net.isIPv6(ext)) {
      return `https://[${ext}]${port === 443 ? '' : `:${port}`}`;
    }
    const hasPort = (ext.startsWith('[') && /\]:\d+$/.test(ext)) || (!ext.startsWith('[') && /:\d+$/.test(ext));
    return hasPort ? `https://${ext}` : `https://${ext}${port === 443 ? '' : `:${port}`}`;
  }
  const host = lanIpv4 || '127.0.0.1';
  return `https://${host}${port === 443 ? '' : `:${port}`}`;
}

/**
 * Rewrites a MeshCentral share URL so browsers on loopback or LAN reach the right host and port.
 *
 * Priority:
 * 1. `externalHost` if explicitly configured
 * 2. `requestHost` (from Dashboard HTTP `Host` header, keeping loopback as loopback and LAN IP as LAN IP)
 * 3. `lanIpv4` (for MCP tool calls) or `'127.0.0.1'`
 *
 * @param {string} rawUrl
 * @param {{
 *   externalHost?: string,
 *   requestHost?: string | null,
 *   port: number,
 *   lanIpv4?: string | null,
 * }} options
 * @returns {string}
 */
export function rewriteShareUrl(rawUrl, options) {
  const parsed = new URL(String(rawUrl ?? '').trim());
  parsed.protocol = 'https:';

  const ext = normalizeExternalHost(options.externalHost);

  if (ext) {
    // Allow explicit host:port override in externalHost; otherwise apply MeshCentral port.
    if (net.isIPv6(ext)) {
      parsed.hostname = `[${ext}]`;
      parsed.port = options.port === 443 ? '' : String(options.port);
      return parsed.toString();
    }
    const hasBracketedPort = ext.startsWith('[') && /\]:\d+$/.test(ext);
    const hasStandardPort = !ext.startsWith('[') && /:\d+$/.test(ext);
    if (hasBracketedPort || hasStandardPort) {
      const dummy = new URL(`https://${ext}`);
      parsed.hostname = dummy.hostname;
      parsed.port = dummy.port;
    } else {
      parsed.hostname = ext;
      parsed.port = options.port === 443 ? '' : String(options.port);
    }
    return parsed.toString();
  }

  const reqHostname = extractHostnameFromHeader(options.requestHost);
  if (reqHostname && isAllowedRequestHostname(reqHostname)) {
    parsed.hostname = reqHostname;
    parsed.port = options.port === 443 ? '' : String(options.port);
    return parsed.toString();
  }

  const fallbackHost = options.lanIpv4 || '127.0.0.1';
  parsed.hostname = fallbackHost;
  parsed.port = options.port === 443 ? '' : String(options.port);
  return parsed.toString();
}

/**
 * Maps `process.platform` + `process.arch` to MeshCentral v1.3.1 agent architecture numbers.
 *
 * @param {NodeJS.Platform} [platform]
 * @param {string} [arch]
 * @returns {number}
 */
export function resolveOsAgentType(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') {
    if (arch === 'arm64') return 43;
    if (arch === 'ia32') return 3;
    return 4; // Windows x86-64 service
  }
  if (platform === 'darwin') {
    return arch === 'arm64' ? 29 : 16;
  }
  if (platform === 'linux') {
    return arch === 'arm64' ? 26 : 6;
  }
  throw new Error(`Unsupported platform "${platform}" for automatic MeshAgent download.`);
}

/**
 * Parses `meshctrl.js DeviceSharing --id <nodeId>` output into sanitized share metadata.
 * Deliberately strips all bearer URLs and tokens so `remote_desktop_share_list` never leaks access.
 *
 * @param {string} rawOutput
 * @returns {MeshCtrlShareMetadata[]}
 */
export function parseDeviceSharesList(rawOutput) {
  const text = String(rawOutput ?? '').trim();
  if (!text || /no device sharing links/i.test(text)) return [];

  // Support valid JSON array if a future MeshCtrl version emits JSON.
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        /** @type {MeshCtrlShareMetadata[]} */
        const out = [];
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const s = /** @type {Record<string, unknown>} */ (item);
          const shareId = String(s.publicid ?? s.shareid ?? s.id ?? '').trim();
          if (!shareId) continue;
          const pBits = Number(s.p ?? 2);
          const types = [];
          if ((pBits & 2) !== 0) types.push(s.viewOnly ? 'View Only Desktop' : 'Desktop');
          if ((pBits & 4) !== 0) types.push('Files');
          if ((pBits & 1) !== 0) types.push('Terminal');
          out.push({
            shareId,
            name: String(s.guestName ?? s.name ?? 'Guest'),
            type: types.join(' + ') || 'Desktop',
            viewOnly: Boolean(s.viewOnly),
            consent: typeof s.consent === 'string' ? s.consent : String(s.consent ?? 'notify'),
            startTime: s.startTime ? new Date(Number(s.startTime)).toISOString() : null,
            expiresAt: s.expireTime ? new Date(Number(s.expireTime)).toISOString() : null,
            durationMinutes: typeof s.duration === 'number' ? s.duration : null,
          });
        }
        return out;
      }
    } catch {
      // Fall through to structured text parsing.
    }
  }

  /** @type {MeshCtrlShareMetadata[]} */
  const shares = [];
  const blocks = text.split(/^-{4,}\s*$/m);
  for (const block of blocks) {
    const trimmedBlock = block.trim();
    if (!trimmedBlock) continue;
    /** @type {Record<string, string>} */
    const fields = {};
    for (const line of trimmedBlock.split(/\r?\n/)) {
      const m = /^([A-Za-z ]+?):\s*(.*)$/.exec(line.trim());
      if (!m) continue;
      const key = m[1].trim().toLowerCase();
      // Never capture bearer URL field
      if (key === 'url') continue;
      fields[key] = m[2].trim();
    }
    const shareId = fields.identifier || fields.publicid || fields.id || '';
    if (!shareId || !VALID_SHARE_ID_RE.test(shareId)) continue;
    const typeStr = fields.type || 'Desktop';
    const durMatch = /^(\d+)\s*minute/i.exec(fields.duration || '');
    shares.push({
      shareId,
      name: fields['guest name'] || fields.name || 'Guest',
      type: typeStr,
      viewOnly: /view\s*only/i.test(typeStr),
      consent: fields['user consent'] || fields.consent || 'notify',
      startTime: fields['start time'] || null,
      expiresAt: fields['expire time'] || null,
      durationMinutes: durMatch ? Number(durMatch[1]) : null,
    });
  }
  return shares;
}

/**
 * Parses `ID:` and `URL:` lines emitted by `meshctrl.js DeviceSharing --add`.
 *
 * @param {string} rawOutput
 * @returns {{ shareId: string, url: string }}
 */
export function parseCreateShareOutput(rawOutput) {
  const text = String(rawOutput ?? '').trim();
  let shareId = '';
  let url = '';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const idMatch = /^(?:ID|Identifier)\s*:\s*([A-Za-z0-9_-]{4,64})$/i.exec(trimmed);
    if (idMatch) {
      shareId = idMatch[1];
      continue;
    }
    const urlMatch = /^URL\s*:\s*(https?:\/\/\S+)$/i.exec(trimmed);
    if (urlMatch) {
      url = urlMatch[1];
    }
  }
  if (!url) {
    const fallbackUrl = /(https?:\/\/\S+)/i.exec(text);
    if (fallbackUrl) url = fallbackUrl[1];
  }
  if (!url) {
    throw new Error(`MeshCtrl DeviceSharing did not return a share URL: ${redactMeshCentralLog(text).slice(0, 200)}`);
  }
  if (!shareId) {
    try {
      const parsed = new URL(url);
      shareId = parsed.searchParams.get('share') || parsed.searchParams.get('c') || '';
    } catch {
      shareId = '';
    }
  }
  if (!shareId) {
    shareId = 'unknown';
  }
  return { shareId, url };
}

/**
 * Normalizes a MeshCentral device group ID (`mesh//<64-char>` or `<64-char>`) to its 64-char ID
 * required by `meshctrl.js AgentDownload`.
 *
 * @param {string} rawMeshId
 * @returns {string}
 */
export function normalizeGroupMeshId(rawMeshId) {
  const trimmed = String(rawMeshId ?? '').trim();
  const parts = trimmed.split('/');
  const last = parts[parts.length - 1] || '';
  return last.trim();
}

/**
 * Default safe subprocess runner (`shell: false`).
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
 * Safe out-of-process wrapper around `node_modules/meshcentral/meshctrl.js`.
 *
 * Enforces `shell: false`, isolated `cwd`, secret redaction on all errors,
 * strict host-pinned node resolution (never falling back to foreign machines),
 * and request-aware LAN URL rewriting.
 */
export class MeshCtrlClient {
  /**
   * @param {MeshCtrlClientOptions} [options]
   */
  constructor(options = {}) {
    this._manager = options.manager ?? null;
    this._baseDir = options.baseDir
      ? path.resolve(options.baseDir)
      : (this._manager?.getPaths().baseDir ?? resolveDefaultMeshCentralBaseDir());
    this._paths = resolveMeshCentralPaths(this._baseDir);
    this._getSettings =
      options.getSettings ??
      (() => this._manager?.getSettings() ?? mergeMeshCentralSettings({}, DEFAULT_MESHCENTRAL_SETTINGS));
    this._meshctrlEntry = options.meshctrlEntry ? path.resolve(options.meshctrlEntry) : resolveMeshCtrlEntry();
    this._nodeExecPath = options.nodeExecPath || process.execPath;
    this._timeoutMs = options.timeoutMs ?? 15_000;
    this._getHostname = options.getHostname ?? (() => os.hostname());
    this._getFirstLanIpv4 = options.getFirstLanIpv4 ?? getFirstLanIpv4;
    /** @type {{ at: number, devices: MeshCtrlDevice[] } | null} */
    this._devicesCache = null;
    /** @type {Promise<MeshCtrlDevice[]> | null} */
    this._listDevicesInFlight = null;
    this._execFile = options.execFileFn ?? defaultExecFile;
    this._hasCustomExecFile = Boolean(options.execFileFn);
  }

  /**
   * Resolves active connection details (preferring the live running port from `MeshCentralManager`).
   *
   * @returns {{ port: number, loginUser: string, settings: import('../shared/settings-store.js').MeshCentralSettings }}
   */
  _getConnectionConfig() {
    const settings = mergeMeshCentralSettings(this._getSettings(), DEFAULT_MESHCENTRAL_SETTINGS);
    const snap = this._manager?.getSnapshot() ?? null;
    const port = snap && snap.state === 'running' ? snap.port : settings.port;
    return { port, loginUser: settings.loginUser, settings };
  }

  /**
   * Computes the advertised MeshCentral HTTPS base URL using `externalHost` or this host's LAN IPv4.
   *
   * @returns {string}
   */
  getLanBaseUrl() {
    const { port, settings } = this._getConnectionConfig();
    return buildLanBaseUrl(settings.externalHost, port, this._getFirstLanIpv4());
  }

  /**
   * Invokes `meshctrl.js` safely (`shell: false`) with login-key authentication and secret redaction.
   *
   * @param {string} action
   * @param {string[]} [args]
   * @param {{ cwd?: string, timeoutMs?: number, signal?: AbortSignal, allowNonZeroExit?: boolean }} [opts]
   * @returns {Promise<{ stdout: string, stderr: string }>}
   */
  async run(action, args = [], opts = {}) {
    if (!this._hasCustomExecFile) {
      if (!existsSync(this._meshctrlEntry)) {
        throw new Error('MeshCentral CLI (meshctrl.js) is not installed.');
      }
      if (!existsSync(this._paths.loginKeyFile)) {
        throw new Error('MeshCentral login key is missing. Start MeshCentral or run "npm run setup:meshcentral".');
      }
    }

    const { port, loginUser } = this._getConnectionConfig();
    const authArgs = [
      '--url',
      `wss://127.0.0.1:${port}`,
      '--loginuser',
      loginUser,
      '--loginkeyfile',
      this._paths.loginKeyFile,
    ];

    try {
      return await this._execFile(this._nodeExecPath, [this._meshctrlEntry, action, ...args, ...authArgs], {
        cwd: opts.cwd ?? this._paths.baseDir,
        env: buildMinimalSubprocessEnv(),
        timeout: opts.timeoutMs ?? this._timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      const e = /** @type {Error & { stdout?: string, stderr?: string }} */ (err);
      if (opts.allowNonZeroExit && (typeof e?.stdout === 'string' || typeof e?.stderr === 'string')) {
        return { stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
      }
      const rawMsg = [e?.message, e?.stderr, e?.stdout].filter(Boolean).join(' ').trim();
      const safeMsg = redactMeshCentralLog(rawMsg || `MeshCtrl ${action} failed.`, [this._paths.loginKeyFile]);
      throw new Error(`MeshCtrl ${action} failed: ${safeMsg.slice(0, 300)}`);
    }
  }

  /**
   * Fetches server metadata via `ServerInfo --json`.
   *
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<Record<string, unknown>>}
   */
  async getServerInfo(opts = {}) {
    const { stdout } = await this.run('ServerInfo', ['--json'], opts);
    const trimmed = stdout.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? /** @type {Record<string, unknown>} */ (parsed)
        : {};
    } catch {
      return { raw: redactMeshCentralLog(trimmed).slice(0, 200) };
    }
  }

  /**
   * Lists all enrolled devices via `ListDevices --json` and updates cached local node info.
   * Uses a short 2s cache to avoid spawning redundant `ListDevices` subprocesses
   * during compound status and host-pinning checks.
   *
   * @param {{ signal?: AbortSignal, forceRefresh?: boolean }} [opts]
   * @returns {Promise<MeshCtrlDevice[]>}
   */
  async listDevices(opts = {}) {
    if (!opts.forceRefresh && this._listDevicesInFlight) {
      const shared = await this._listDevicesInFlight;
      return shared.map((d) => ({ ...d }));
    }
    const fetchPromise = this._listDevicesUncached(opts);
    if (!opts.forceRefresh) {
      this._listDevicesInFlight = fetchPromise;
    }
    try {
      const devices = await fetchPromise;
      return devices.map((d) => ({ ...d }));
    } finally {
      if (this._listDevicesInFlight === fetchPromise) {
        this._listDevicesInFlight = null;
      }
    }
  }

  /**
   * @param {{ signal?: AbortSignal, forceRefresh?: boolean }} [opts]
   * @returns {Promise<MeshCtrlDevice[]>}
   */
  async _listDevicesUncached(opts = {}) {
    const { stdout } = await this.run('ListDevices', ['--json'], opts);
    const trimmed = stdout.trim();
    if (!trimmed || /^none$/i.test(trimmed)) {
      this._devicesCache = null;
      this._manager?.setLocalNodeInfo({ localNodeId: null, agentEnrolled: false, agentOnline: false });
      return [];
    }
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this._devicesCache = null;
      throw new Error(`Unable to parse ListDevices output: ${redactMeshCentralLog(trimmed).slice(0, 200)}`);
    }
    if (!Array.isArray(parsed)) {
      this._devicesCache = null;
      return [];
    }

    const localHostname = this._getHostname();
    /** @type {MeshCtrlDevice[]} */
    const devices = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const d = /** @type {Record<string, unknown>} */ (item);
      const nodeId = typeof d._id === 'string' ? d._id : '';
      if (!nodeId) continue;
      const name = String(d.name ?? '');
      const host = String(d.host ?? '');
      const conn = Number(d.conn ?? 0);
      const online = Number.isFinite(conn) && conn > 0;
      const isLocal = isLocalHostDevice(name, host, localHostname);
      devices.push({
        nodeId,
        name,
        host,
        os: String(d.osdesc ?? d.os ?? ''),
        online,
        conn: Number.isFinite(conn) ? conn : 0,
        groupId: String(d.meshid ?? ''),
        groupName: String(d.groupname ?? ''),
        isLocalHost: isLocal,
      });
    }

    const localDevices = devices.filter((d) => d.isLocalHost);
    const onlineLocal = localDevices.find((d) => d.online);
    this._manager?.setLocalNodeInfo({
      localNodeId: (onlineLocal ?? localDevices[0])?.nodeId ?? null,
      agentEnrolled: localDevices.length > 0,
      agentOnline: Boolean(onlineLocal),
    });

    this._devicesCache = { at: Date.now(), devices: devices.map((d) => ({ ...d })) };
    return devices;
  }

  /**
   * Resolves the target MeshAgent node strictly pinned to this host (`os.hostname()`).
   *
   * - If `defaultNodeId` is configured, verifies it belongs to this host.
   * - If `defaultNodeId` points to a stale offline duplicate left over from an agent reinstall
   *   while a newer online local agent exists, prefers the online local node.
   * - Never falls back to another machine's node ID.
   *
   * @param {{ requireOnline?: boolean, signal?: AbortSignal }} [opts]
   * @returns {Promise<MeshCtrlDevice>}
   */
  async resolveLocalHostNode(opts = {}) {
    const requireOnline = opts.requireOnline !== false;
    const { settings } = this._getConnectionConfig();
    const devices = await this.listDevices({ signal: opts.signal });
    const localDevices = devices.filter((d) => d.isLocalHost);

    if (localDevices.length === 0) {
      throw new Error(
        `Local host "${this._getHostname()}" is not enrolled in MeshCentral. Install the local MeshAgent first.`
      );
    }

    const preferredId = settings.defaultNodeId.trim();
    const preferredLocal = preferredId ? localDevices.find((d) => d.nodeId === preferredId) : undefined;
    const onlineLocal = localDevices.find((d) => d.online);

    if (preferredLocal && preferredLocal.online) {
      return preferredLocal;
    }
    if (onlineLocal) {
      return onlineLocal;
    }
    if (!requireOnline) {
      return preferredLocal ?? localDevices[0];
    }

    throw new Error(
      `Local MeshAgent on "${this._getHostname()}" is enrolled but currently offline. Verify the MeshAgent service is running.`
    );
  }

  /**
   * Resolves and verifies a local-host `nodeId`. When a caller supplies a `nodeId`
   * that was just confirmed as a local host device by `listDevices()` within the
   * last 2 seconds, reuses that verification to avoid redundant `ListDevices` spawns.
   *
   * @param {string | undefined} requestedNodeId
   * @param {{ requireOnline?: boolean, signal?: AbortSignal }} [opts]
   * @returns {Promise<string>}
   */
  async _resolveVerifiedNodeId(requestedNodeId, opts = {}) {
    const requireOnline = opts.requireOnline !== false;
    if (requestedNodeId && this._devicesCache && Date.now() - this._devicesCache.at < 2_000) {
      const cached = this._devicesCache.devices.find(
        (d) => d.isLocalHost && d.nodeId === requestedNodeId && (!requireOnline || d.online)
      );
      if (cached) {
        assertSafeCliArg('nodeId', cached.nodeId);
        return cached.nodeId;
      }
    }
    const localNode = await this.resolveLocalHostNode(opts);
    if (requestedNodeId && requestedNodeId !== localNode.nodeId) {
      throw new Error('nodeId does not match this local host.');
    }
    assertSafeCliArg('nodeId', localNode.nodeId);
    return localNode.nodeId;
  }

  /**
   * Creates an auto-login MeshCentral browser sharing link pinned strictly to this host.
   * Rejects `terminal`, `http`, `https`, and `consent='none'`.
   *
   * @param {{
   *   nodeId?: string,
   *   guestName?: string,
   *   durationMinutes?: number,
   *   interactive?: boolean,
   *   fileSharing?: boolean,
   *   type?: string,
   *   consent?: string,
   *   requestHost?: string | null,
   *   signal?: AbortSignal,
   * }} [options]
   * @returns {Promise<MeshCtrlCreatedShare>}
   */
  async createShare(options = {}) {
    const { port, settings } = this._getConnectionConfig();

    const rawType =
      options.type !== undefined
        ? String(options.type).trim().toLowerCase()
        : (options.fileSharing ?? settings.allowFileSharing)
          ? 'desktop,files'
          : 'desktop';
    if (!ALLOWED_SHARE_TYPES.has(rawType)) {
      throw new Error(
        `Invalid share type "${rawType}". Only "desktop" and "desktop,files" are allowed (shell/terminal/http/https are disabled).`
      );
    }
    if (options.type !== undefined && options.fileSharing !== undefined) {
      const expectsFiles = rawType === 'desktop,files';
      if (Boolean(options.fileSharing) !== expectsFiles) {
        throw new Error(
          `Conflicting options: fileSharing=${Boolean(options.fileSharing)} does not match type="${rawType}".`
        );
      }
    }
    const shareType = /** @type {'desktop' | 'desktop,files'} */ (rawType);

    const rawConsent =
      options.consent !== undefined ? String(options.consent).trim().toLowerCase() : settings.consentMode;
    if (!ALLOWED_CONSENT_MODES.has(rawConsent)) {
      throw new Error(`Invalid consent mode "${rawConsent}". Only "notify" and "prompt" are allowed.`);
    }
    const consent = /** @type {'notify' | 'prompt'} */ (rawConsent);

    const durationRaw =
      options.durationMinutes !== undefined ? Number(options.durationMinutes) : settings.defaultDurationMinutes;
    if (!Number.isInteger(durationRaw) || durationRaw < 5 || durationRaw > 480) {
      throw new Error('durationMinutes must be an integer between 5 and 480.');
    }

    const interactive = options.interactive !== undefined ? Boolean(options.interactive) : settings.interactiveControl;
    const guestName =
      String(options.guestName ?? 'Local MCP User')
        .replace(/[\x00-\x1F\x7F]+/g, ' ')
        .trim()
        .slice(0, 64) || 'Local MCP User';

    assertSafeCliArg('guestName', guestName);
    const nodeId = await this._resolveVerifiedNodeId(options.nodeId, { requireOnline: true, signal: options.signal });

    const cliArgs = [
      '--id',
      nodeId,
      '--add',
      guestName,
      '--type',
      shareType,
      '--consent',
      consent,
      '--duration',
      String(durationRaw),
    ];
    if (!interactive) {
      cliArgs.push('--viewonly');
    }

    const { stdout } = await this.run('DeviceSharing', cliArgs, { signal: options.signal });
    const created = parseCreateShareOutput(stdout);
    const rewrittenUrl = rewriteShareUrl(created.url, {
      externalHost: settings.externalHost,
      requestHost: options.requestHost,
      port,
      lanIpv4: this._getFirstLanIpv4(),
    });
    const expiresAt = new Date(Date.now() + durationRaw * 60_000).toISOString();

    return {
      shareId: created.shareId,
      url: rewrittenUrl,
      nodeId,
      guestName,
      durationMinutes: durationRaw,
      expiresAt,
      type: shareType,
      interactive,
      consent,
    };
  }

  /**
   * Lists active remote desktop shares for this host, returning metadata only (no bearer URLs/tokens).
   *
   * @param {{ nodeId?: string, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ nodeId: string, shares: MeshCtrlShareMetadata[] }>}
   */
  async listShares(opts = {}) {
    const nodeId = await this._resolveVerifiedNodeId(opts.nodeId, { requireOnline: false, signal: opts.signal });
    const { stdout } = await this.run('DeviceSharing', ['--id', nodeId], { signal: opts.signal });
    return {
      nodeId,
      shares: parseDeviceSharesList(stdout),
    };
  }

  /**
   * Revokes a single sharing link by `shareId` on this host's local node.
   *
   * @param {string} shareId
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<{ ok: boolean, nodeId: string, shareId: string }>}
   */
  async revokeShare(shareId, opts = {}) {
    const cleaned = String(shareId ?? '').trim();
    if (!VALID_SHARE_ID_RE.test(cleaned)) {
      throw new Error('Invalid shareId. Must be 4–64 alphanumeric, hyphen, or underscore characters.');
    }
    const localNode = await this.resolveLocalHostNode({ requireOnline: false, signal: opts.signal });
    await this.run('DeviceSharing', ['--id', localNode.nodeId, '--remove', cleaned], { signal: opts.signal });
    return { ok: true, nodeId: localNode.nodeId, shareId: cleaned };
  }

  /**
   * Revokes all active sharing links on this host's local node.
   *
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<{ ok: boolean, nodeId: string | null, revoked: number }>}
   */
  async revokeAllShares(opts = {}) {
    const { nodeId, shares } = await this.listShares(opts);
    let revoked = 0;
    /** @type {string[]} */
    const failed = [];
    const concurrency = Math.min(3, Math.max(1, shares.length));
    let cursor = 0;
    const worker = async () => {
      while (cursor < shares.length) {
        if (opts.signal?.aborted) break;
        const share = shares[cursor++];
        try {
          await this.run('DeviceSharing', ['--id', nodeId, '--remove', share.shareId], { signal: opts.signal });
          revoked += 1;
        } catch {
          failed.push(share.shareId);
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return { ok: failed.length === 0, nodeId, revoked, ...(failed.length > 0 ? { failed } : {}) };
  }

  /**
   * Sends a desktop toast notification to this host via `DeviceToast`.
   *
   * @param {{ message: string, title?: string, nodeId?: string, signal?: AbortSignal }} options
   * @returns {Promise<{ ok: boolean, nodeId: string, title: string }>}
   */
  async sendToast(options) {
    const message = String(options.message ?? '')
      .replace(/[\x00-\x1F\x7F]+/g, ' ')
      .trim();
    if (!message || message.length > 500) {
      throw new Error('Toast message must be between 1 and 500 characters.');
    }
    const title =
      String(options.title ?? 'Local MCP')
        .replace(/[\x00-\x1F\x7F]+/g, ' ')
        .trim()
        .slice(0, 120) || 'Local MCP';

    assertSafeCliArg('message', message);
    assertSafeCliArg('title', title);
    const nodeId = await this._resolveVerifiedNodeId(options.nodeId, { requireOnline: true, signal: options.signal });
    await this.run('DeviceToast', ['--id', nodeId, '--msg', message, '--title', title], {
      signal: options.signal,
    });
    return { ok: true, nodeId, title };
  }

  /**
   * Fetches structured hardware, OS, and network details for this host via `DeviceInfo --json`.
   *
   * @param {{ nodeId?: string, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ nodeId: string, info: Record<string, unknown> }>}
   */
  async getDeviceInfo(opts = {}) {
    const nodeId = await this._resolveVerifiedNodeId(opts.nodeId, { requireOnline: false, signal: opts.signal });
    const { stdout } = await this.run('DeviceInfo', ['--id', nodeId, '--json'], {
      signal: opts.signal,
    });
    const trimmed = stdout.trim();
    if (!trimmed || /^invalid device id/i.test(trimmed)) {
      return { nodeId, info: {} };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { nodeId, info: /** @type {Record<string, unknown>} */ (parsed) };
      }
      return { nodeId, info: {} };
    } catch {
      return {
        nodeId,
        info: { raw: redactMeshCentralLog(trimmed, [this._paths.loginKeyFile]).slice(0, 500) },
      };
    }
  }

  /**
   * Lists recent MeshCentral events for this host via `ListEvents --id <nodeId> --limit <N> --json`
   * with secret redaction on every event message.
   *
   * @param {{ nodeId?: string, limit?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<{ nodeId: string, events: MeshCtrlDeviceEvent[] }>}
   */
  async listEvents(opts = {}) {
    const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.round(opts.limit) : 25;
    const limit = Math.min(100, Math.max(1, rawLimit));
    const nodeId = await this._resolveVerifiedNodeId(opts.nodeId, { requireOnline: false, signal: opts.signal });
    const { stdout } = await this.run('ListEvents', ['--id', nodeId, '--limit', String(limit), '--json'], {
      signal: opts.signal,
    });
    const trimmed = stdout.trim();
    if (!trimmed || /^none$/i.test(trimmed) || /^invalid device id/i.test(trimmed)) {
      return { nodeId, events: [] };
    }
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { nodeId, events: [] };
    }
    if (!Array.isArray(parsed)) {
      return { nodeId, events: [] };
    }
    /** @type {MeshCtrlDeviceEvent[]} */
    const events = [];
    for (const item of parsed.slice(0, limit)) {
      if (!item || typeof item !== 'object') continue;
      const e = /** @type {Record<string, unknown>} */ (item);
      let timeStr = null;
      if (typeof e.time === 'string' && e.time.trim()) {
        timeStr = e.time.trim();
      } else if (typeof e.time === 'number' && Number.isFinite(e.time)) {
        timeStr = new Date(e.time).toISOString();
      }
      events.push({
        time: timeStr,
        etype: String(e.etype ?? ''),
        action: String(e.action ?? ''),
        userid: typeof e.userid === 'string' && e.userid.trim() ? e.userid.trim() : null,
        msg: redactMeshCentralLog(String(e.msg ?? ''), [this._paths.loginKeyFile]).slice(0, 500),
      });
    }
    return { nodeId, events };
  }

  /**
   * Displays an on-screen message box on this host via `DeviceMessage`.
   * Restricts `timeoutMs` strictly to `5_000–300_000` ms (MeshCtrl v1.3.1 treats `0` as falsy).
   *
   * @param {{ message: string, title?: string, timeoutMs?: number, signal?: AbortSignal }} options
   * @returns {Promise<{ ok: boolean, nodeId: string, title: string, timeoutMs: number }>}
   */
  async sendMessage(options) {
    // Strip NUL and all ASCII control characters so CLI arguments stay clean and single-line.
    const message = String(options.message ?? '')
      .replace(/[\x00-\x1F\x7F]+/g, ' ')
      .trim();
    if (!message || message.length > 1000) {
      throw new Error('Message must be between 1 and 1000 characters.');
    }
    const title =
      String(options.title ?? 'Local MCP')
        .replace(/[\x00-\x1F\x7F]+/g, ' ')
        .trim()
        .slice(0, 120) || 'Local MCP';

    const rawTimeout = options.timeoutMs !== undefined ? Number(options.timeoutMs) : 120_000;
    if (!Number.isInteger(rawTimeout) || rawTimeout < 5_000 || rawTimeout > 300_000) {
      throw new Error('timeoutMs must be an integer between 5000 and 300000.');
    }

    assertSafeCliArg('message', message);
    assertSafeCliArg('title', title);
    const localNode = await this.resolveLocalHostNode({ requireOnline: true, signal: options.signal });
    assertSafeCliArg('nodeId', localNode.nodeId);
    await this.run(
      'DeviceMessage',
      ['--id', localNode.nodeId, '--msg', message, '--title', title, '--timeout', String(rawTimeout)],
      { signal: options.signal }
    );
    return { ok: true, nodeId: localNode.nodeId, title, timeoutMs: rawTimeout };
  }

  /**
   * Opens a validated HTTP(S) URL in this host's default browser via `DeviceOpenUrl`.
   *
   * @param {{ url: string, signal?: AbortSignal }} options
   * @returns {Promise<{ ok: boolean, nodeId: string, origin: string }>}
   */
  async openUrl(options) {
    const rawUrl = String(options.url ?? '').trim();
    if (!rawUrl || rawUrl.length > 2048 || /[\r\n\0]/.test(rawUrl)) {
      throw new Error('URL must be a valid single-line HTTP(S) URL (max 2048 chars).');
    }
    /** @type {URL} */
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Invalid URL format.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Disallowed URL scheme "${parsed.protocol}". Only http: and https: are allowed.`);
    }
    if (parsed.username || parsed.password) {
      throw new Error('URLs with embedded credentials are not allowed.');
    }

    const localNode = await this.resolveLocalHostNode({ requireOnline: true, signal: options.signal });
    assertSafeCliArg('nodeId', localNode.nodeId);
    await this.run('DeviceOpenUrl', ['--id', localNode.nodeId, '--openurl', parsed.toString()], {
      signal: options.signal,
    });
    return { ok: true, nodeId: localNode.nodeId, origin: parsed.origin };
  }

  /**
   * Executes a host-pinned power action (`sleep`, `reset`, or `off`) via `DevicePower`.
   *
   * @param {{ action: 'sleep' | 'reset' | 'off', signal?: AbortSignal }} options
   * @returns {Promise<{ ok: boolean, nodeId: string, action: 'sleep' | 'reset' | 'off' }>}
   */
  async sendPowerAction(options) {
    const action = String(options.action ?? '')
      .trim()
      .toLowerCase();
    if (!ALLOWED_POWER_ACTIONS.has(action)) {
      throw new Error(`Invalid power action "${action}". Allowed actions: sleep, reset, off.`);
    }
    const safeAction = /** @type {'sleep' | 'reset' | 'off'} */ (action);
    const flagMap = { sleep: '--sleep', reset: '--reset', off: '--off' };
    const localNode = await this.resolveLocalHostNode({ requireOnline: true, signal: options.signal });
    assertSafeCliArg('nodeId', localNode.nodeId);
    await this.run('DevicePower', ['--id', localNode.nodeId, flagMap[safeAction]], {
      signal: options.signal,
    });
    return { ok: true, nodeId: localNode.nodeId, action: safeAction };
  }

  /**
   * Lists MeshCentral device groups via `ListDeviceGroups --json`.
   *
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<Array<{ id: string, rawId: string, name: string }>>}
   */
  async listDeviceGroups(opts = {}) {
    const { stdout } = await this.run('ListDeviceGroups', ['--json'], opts);
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`MeshCtrl ListDeviceGroups returned invalid JSON: ${redactMeshCentralLog(msg)}`);
    }
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((g) => g && typeof g === 'object' && typeof g._id === 'string')
      .map((g) => ({
        id: normalizeGroupMeshId(String(g._id)),
        rawId: String(g._id),
        name: String(g.name ?? ''),
      }));
  }

  /**
   * Ensures the default `"Local MCP"` device group exists and returns its 64-character group ID.
   *
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<{ groupId: string, name: string, created: boolean }>}
   */
  async ensureLocalMcpGroup(opts = {}) {
    const groups = await this.listDeviceGroups(opts);
    const hit = groups.find((g) => g.name.toLowerCase() === DEFAULT_DEVICE_GROUP_NAME.toLowerCase());
    if (hit && hit.id) {
      return { groupId: hit.id, name: hit.name, created: false };
    }
    await this.run(
      'AddDeviceGroup',
      [
        '--name',
        DEFAULT_DEVICE_GROUP_NAME,
        '--desc',
        DEFAULT_DEVICE_GROUP_DESC,
        '--consent',
        String(DEFAULT_DEVICE_GROUP_CONSENT),
      ],
      opts
    );
    const after = await this.listDeviceGroups(opts);
    const createdHit = after.find((g) => g.name.toLowerCase() === DEFAULT_DEVICE_GROUP_NAME.toLowerCase());
    if (!createdHit || !createdHit.id) {
      throw new Error(`Failed to resolve "${DEFAULT_DEVICE_GROUP_NAME}" device group after creation.`);
    }
    return { groupId: createdHit.id, name: createdHit.name, created: true };
  }

  /**
   * Downloads the OS-specific MeshAgent binary into `<meshcentralDir>/installers/` via `AgentDownload`.
   * Handles MeshCtrl v1.3.1's exit-code-1 quirk after printing `Downloaded <N> byte(s) to "<filename>"`.
   *
   * @param {{ groupId?: string, agentType?: number, installFlags?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ filePath: string, fileName: string, groupId: string, agentType: number }>}
   */
  async downloadAgent(options = {}) {
    const groupId = options.groupId
      ? normalizeGroupMeshId(options.groupId)
      : (await this.ensureLocalMcpGroup({ signal: options.signal })).groupId;
    if (!/^[0-9a-f]{64}$/i.test(groupId)) {
      throw new Error('Invalid MeshCentral device group ID (expected 64 hex characters).');
    }
    const agentType = options.agentType ?? resolveOsAgentType();
    const installersDir = this._paths.installersDir;
    await mkdir(installersDir, { recursive: true, mode: 0o700 });

    // Remove previously downloaded agent binaries in installersDir so meshctrl does not abort on "already exists".
    try {
      const existing = await readdir(installersDir);
      for (const name of existing) {
        if (/^meshagent/i.test(name)) {
          await unlink(path.join(installersDir, name)).catch(() => {});
        }
      }
    } catch {
      // Ignore cleanup failures.
    }

    const cliArgs = ['--id', groupId, '--type', String(agentType)];
    if (options.installFlags !== undefined) {
      cliArgs.push('--installflags', String(options.installFlags));
    }

    const { stdout, stderr } = await this.run('AgentDownload', cliArgs, {
      cwd: installersDir,
      timeoutMs: 30_000,
      signal: options.signal,
      allowNonZeroExit: true,
    });
    const combined = `${stdout}\n${stderr}`;
    const match = /Downloaded\s+(\d+)\s+byte\(s\)\s+to\s+"([^"]+)"/i.exec(combined);
    if (!match) {
      throw new Error(
        `AgentDownload failed: ${redactMeshCentralLog(combined.trim() || 'no output', [this._paths.loginKeyFile]).slice(0, 250)}`
      );
    }
    const fileName = path.basename(match[2]);
    if (!/^meshagent/i.test(fileName) || /[\r\n\0]/.test(fileName)) {
      throw new Error(`AgentDownload produced an unexpected filename: "${fileName}".`);
    }
    const filePath = path.join(installersDir, fileName);
    if (!this._hasCustomExecFile || existsSync(filePath)) {
      const st = await lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('Downloaded MeshAgent binary is not a regular file.');
      }
    }
    return { filePath, fileName, groupId, agentType };
  }
}
