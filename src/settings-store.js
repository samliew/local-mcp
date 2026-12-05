// @ts-check
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * @typedef {Object} UserSettings
 * @property {boolean} funnelEnabled
 * @property {443 | 8443 | 10000} funnelHttpsPort
 * @property {string} funnelPath
 * @property {'extension' | 'isolated' | 'profile'} browserMode
 * @property {boolean} headless
 * @property {boolean} sharedBrowserContext
 * @property {number} idleTimeoutMs
 * @property {boolean} readOnlyMode
 * @property {boolean} blockInternalUrls
 * @property {string[]} blockedDomains
 * @property {string[]} allowedDomains
 * @property {boolean} approvalEnabled
 * @property {string[]} approvalTools
 * @property {number} approvalTimeoutMs
 * @property {boolean} autoRestartPlaywright
 * @property {number} auditRetentionDays
 * @property {boolean} screenshotOptimize
 * @property {'jpeg' | 'webp' | 'png'} screenshotFormat
 * @property {number} screenshotMaxWidth
 * @property {number} screenshotQuality
 * @property {boolean} sessionRecovery
 * @property {boolean} trayEnabled
 * @property {boolean} notifyEnabled
 * @property {boolean} autoOpenDashboard
 */

/** @type {UserSettings} */
export const DEFAULT_USER_SETTINGS = {
  funnelEnabled: true,
  funnelHttpsPort: 443,
  funnelPath: '/browser',
  browserMode: 'extension',
  headless: false,
  sharedBrowserContext: false,
  idleTimeoutMs: 30 * 60_000,
  readOnlyMode: false,
  blockInternalUrls: true,
  blockedDomains: [],
  allowedDomains: [],
  approvalEnabled: false,
  approvalTools: ['browser_evaluate', 'browser_run_code', 'browser_file_upload', 'browser_fill_form'],
  approvalTimeoutMs: 60_000,
  autoRestartPlaywright: true,
  auditRetentionDays: 14,
  screenshotOptimize: true,
  screenshotFormat: 'jpeg',
  screenshotMaxWidth: 1280,
  screenshotQuality: 80,
  sessionRecovery: true,
  trayEnabled: true,
  notifyEnabled: true,
  autoOpenDashboard: false,
};

const VALID_FUNNEL_PORTS = new Set([443, 8443, 10000]);
const VALID_BROWSER_MODES = new Set(['extension', 'isolated', 'profile']);
const VALID_SCREENSHOT_FORMATS = new Set(['jpeg', 'webp', 'png']);

/**
 * Normalizes a string array (trims, removes empties, deduplicates).
 *
 * @param {unknown} raw
 * @param {string[]} fallback
 * @returns {string[]}
 */
function normalizeStringList(raw, fallback) {
  if (!Array.isArray(raw)) return [...fallback];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * Validates and merges a partial settings object onto a base {@link UserSettings}.
 *
 * @param {Partial<Record<string, unknown>>} patch
 * @param {UserSettings} [base]
 * @returns {UserSettings}
 */
export function mergeUserSettings(patch, base = DEFAULT_USER_SETTINGS) {
  const next = {
    ...base,
    blockedDomains: [...base.blockedDomains],
    allowedDomains: [...base.allowedDomains],
    approvalTools: [...base.approvalTools],
  };

  if (!patch || typeof patch !== 'object') {
    return next;
  }

  if (typeof patch.funnelEnabled === 'boolean') next.funnelEnabled = patch.funnelEnabled;
  if (typeof patch.funnelHttpsPort === 'number' && VALID_FUNNEL_PORTS.has(patch.funnelHttpsPort)) {
    next.funnelHttpsPort = /** @type {443 | 8443 | 10000} */ (patch.funnelHttpsPort);
  }
  if (typeof patch.funnelPath === 'string') {
    const trimmed = patch.funnelPath.trim();
    if (!trimmed || trimmed === '/') {
      next.funnelPath = '';
    } else if (/^\/?[A-Za-z0-9._~/-]+$/.test(trimmed) && !trimmed.includes('..')) {
      next.funnelPath = (trimmed.startsWith('/') ? trimmed : `/${trimmed}`).replace(/\/+$/, '');
    }
  }
  if (typeof patch.browserMode === 'string' && VALID_BROWSER_MODES.has(patch.browserMode)) {
    next.browserMode = /** @type {'extension' | 'isolated' | 'profile'} */ (patch.browserMode);
  }
  if (typeof patch.headless === 'boolean') next.headless = patch.headless;
  if (typeof patch.sharedBrowserContext === 'boolean') next.sharedBrowserContext = patch.sharedBrowserContext;
  if (typeof patch.idleTimeoutMs === 'number' && Number.isFinite(patch.idleTimeoutMs) && patch.idleTimeoutMs >= 0) {
    next.idleTimeoutMs = Math.round(patch.idleTimeoutMs);
  }
  if (typeof patch.readOnlyMode === 'boolean') next.readOnlyMode = patch.readOnlyMode;
  if (typeof patch.blockInternalUrls === 'boolean') next.blockInternalUrls = patch.blockInternalUrls;
  if (patch.blockedDomains !== undefined) {
    next.blockedDomains = normalizeStringList(patch.blockedDomains, next.blockedDomains);
  }
  if (patch.allowedDomains !== undefined) {
    next.allowedDomains = normalizeStringList(patch.allowedDomains, next.allowedDomains);
  }
  if (typeof patch.approvalEnabled === 'boolean') next.approvalEnabled = patch.approvalEnabled;
  if (patch.approvalTools !== undefined) {
    next.approvalTools = normalizeStringList(patch.approvalTools, next.approvalTools);
  }
  if (
    typeof patch.approvalTimeoutMs === 'number' &&
    Number.isFinite(patch.approvalTimeoutMs) &&
    patch.approvalTimeoutMs >= 5_000 &&
    patch.approvalTimeoutMs <= 600_000
  ) {
    next.approvalTimeoutMs = Math.round(patch.approvalTimeoutMs);
  }
  if (typeof patch.autoRestartPlaywright === 'boolean') next.autoRestartPlaywright = patch.autoRestartPlaywright;
  if (
    typeof patch.auditRetentionDays === 'number' &&
    Number.isInteger(patch.auditRetentionDays) &&
    patch.auditRetentionDays >= 1 &&
    patch.auditRetentionDays <= 365
  ) {
    next.auditRetentionDays = patch.auditRetentionDays;
  }
  if (typeof patch.screenshotOptimize === 'boolean') next.screenshotOptimize = patch.screenshotOptimize;
  if (typeof patch.screenshotFormat === 'string' && VALID_SCREENSHOT_FORMATS.has(patch.screenshotFormat)) {
    next.screenshotFormat = /** @type {'jpeg' | 'webp' | 'png'} */ (patch.screenshotFormat);
  }
  if (
    typeof patch.screenshotMaxWidth === 'number' &&
    Number.isFinite(patch.screenshotMaxWidth) &&
    patch.screenshotMaxWidth >= 320 &&
    patch.screenshotMaxWidth <= 4096
  ) {
    next.screenshotMaxWidth = Math.round(patch.screenshotMaxWidth);
  }
  if (
    typeof patch.screenshotQuality === 'number' &&
    Number.isFinite(patch.screenshotQuality) &&
    patch.screenshotQuality >= 20 &&
    patch.screenshotQuality <= 100
  ) {
    next.screenshotQuality = Math.round(patch.screenshotQuality);
  }
  if (typeof patch.sessionRecovery === 'boolean') next.sessionRecovery = patch.sessionRecovery;
  if (typeof patch.trayEnabled === 'boolean') next.trayEnabled = patch.trayEnabled;
  if (typeof patch.notifyEnabled === 'boolean') next.notifyEnabled = patch.notifyEnabled;
  if (typeof patch.autoOpenDashboard === 'boolean') next.autoOpenDashboard = patch.autoOpenDashboard;

  return next;
}

/**
 * Synchronously reads persisted settings from `configFile` if present (used during CLI parseConfig).
 *
 * @param {string} configFile
 * @returns {Partial<UserSettings>}
 */
export function readSettingsFileSync(configFile) {
  try {
    const raw = readFileSync(configFile, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? /** @type {Partial<UserSettings>} */ (parsed) : {};
  } catch {
    return {};
  }
}

/**
 * Persistent atomic JSON settings store (`~/.local-browser-mcp/config.json`).
 */
export class SettingsStore {
  /**
   * @param {string} configFile
   * @param {UserSettings} [initial]
   */
  constructor(configFile, initial = DEFAULT_USER_SETTINGS) {
    this.configFile = configFile;
    /** @type {UserSettings} */
    this._current = mergeUserSettings(initial, DEFAULT_USER_SETTINGS);
    /** @type {Promise<void>} */
    this._saveQueue = Promise.resolve();
  }

  /**
   * Loads persisted settings from disk, merging over defaults.
   *
   * @returns {Promise<UserSettings>}
   */
  async load() {
    try {
      const raw = await readFile(this.configFile, 'utf8');
      const parsed = JSON.parse(raw);
      this._current = mergeUserSettings(parsed, DEFAULT_USER_SETTINGS);
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code !== 'ENOENT') {
        // Keep current defaults if file is unreadable/corrupt rather than crashing startup.
      }
    }
    return this.get();
  }

  /**
   * Returns a cloned snapshot of current settings.
   *
   * @returns {UserSettings}
   */
  get() {
    return mergeUserSettings({}, this._current);
  }

  /**
   * Merges a partial update and atomically persists `config.json`.
   *
   * @param {Partial<Record<string, unknown>>} patch
   * @returns {Promise<UserSettings>}
   */
  async update(patch) {
    this._current = mergeUserSettings(patch, this._current);
    await this.save();
    return this.get();
  }

  /**
   * Atomically writes current settings to `configFile`, serialized to prevent NTFS rename races.
   *
   * @returns {Promise<void>}
   */
  save() {
    const snapshot = `${JSON.stringify(this._current, null, 2)}\n`;
    const run = async () => {
      const dir = path.dirname(this.configFile);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmpFile = `${this.configFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await writeFile(tmpFile, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpFile, this.configFile);
    };
    const next = this._saveQueue.then(run, run);
    this._saveQueue = next.catch(() => {});
    return next;
  }
}
