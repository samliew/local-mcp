// @ts-check
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  DEFAULT_USER_SETTINGS,
  mergeUserSettings,
  readSettingsFileSync,
  VALID_CLOUD_PROVIDER_IDS,
  VALID_LOCAL_RUNNER_IDS,
  VALID_VERTEX_LOCATION_RE,
} from './settings-store.js';

import { PACKAGE_VERSION } from './version.js';

export { PACKAGE_VERSION };

/**
 * @typedef {'start' | 'status' | 'doctor' | 'token' | 'rotate-token' | 'stop' | 'restart' | 'update' | 'install-startup' | 'uninstall-startup' | 'tunnel' | 'tui' | 'ask' | 'chat' | 'init' | 'client-config' | 'connect' | 'backup' | 'keys' | 'config' | 'audit' | 'logs' | 'help'} CliCommand
 */

/**
 */

/**
 * @typedef {Object} AppConfig
 * @property {CliCommand} command
 * @property {'127.0.0.1'} host
 * @property {number} playwrightPort
 * @property {number} proxyPort
 * @property {number} dashboardPort
 * @property {boolean} funnelEnabled
 * @property {import('./settings-store.js').LinkMode} linkMode
 * @property {import('./settings-store.js').TunnelProviderId} tunnelProvider
 * @property {string} cloudflareHostname
 * @property {import('./settings-store.js').TunnelSecrets} tunnelSecrets
 * @property {number} tunnelHealthIntervalMs
 * @property {number} tunnelMaxConsecutiveFailures
 * @property {string | null} tunnelSubcommand
 * @property {string | null} clientConfigTarget
 * @property {boolean} initYes
 * @property {boolean} initReset
 * @property {boolean} initReadOnly
 * @property {boolean} initTunnel
 * @property {string[] | null} initServices
 * @property {string[] | null} initMounts
 * @property {number | null} initPort
 * @property {string | null} initToolProfile
 * @property {boolean} json
 * @property {boolean} clientConfigWrite
 * @property {boolean} clientConfigReveal
 * @property {boolean} clientConfigForce
 * @property {boolean} clientConfigGlobal
 * @property {string} clientConfigService
 * @property {string | null} clientConfigPath
 * @property {boolean} enableOpenApi
 * @property {boolean} tui
 * @property {boolean} pickFolder
 * @property {import('./settings-store.js').ServicesSettings} services
 * @property {BrowserMode} browserMode
 * @property {BrowserEngine} browserEngine
 * @property {string} browserProfileName
 * @property {'standard' | 'reduced-fingerprint'} stealthPreset
 * @property {string | null} storageStateName
 * @property {string | null} cdpEndpoint
 * @property {boolean} allowRemoteCdp
 * @property {string} profileDir
 * @property {boolean} headless
 * @property {boolean} sharedBrowserContext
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
 * @property {import('./settings-store.js').WebhookSettings} [webhooks]
 * @property {boolean} autoOpenDashboard
 * @property {boolean} dashboardLanEnabled
 * @property {string} dashboardLanAllowlist
 * @property {boolean} agentEnabled
 * @property {import('./settings-store.js').AgentProviderId} agentProvider
 * @property {string} agentModel
 * @property {number} agentMaxSteps
 * @property {number} agentTimeoutMs
 * @property {number} agentLlmTimeoutMs
 * @property {boolean} agentVisionFallback
 * @property {import('../local-browser/humanize.js').HumanizeMode} humanizeMode
 * @property {boolean} agentFallbackEnabled
 * @property {import('./settings-store.js').ToggleableProviderId[]} agentDisabledProviders
 * @property {Record<string, string>} agentLocalModels
 * @property {import('./settings-store.js').LocalRunnerId[]} agentLocalFallbackOrder
 * @property {import('./settings-store.js').CloudProviderId[]} agentCloudFallbackOrder
 * @property {string} agentCustomLocalUrl
 * @property {string} agentCustomLocalModel
 * @property {string} agentCustomCloudUrl
 * @property {string} agentCustomCloudModel
 * @property {string} agentOpenRouterModel
 * @property {string} agentOpenAiModel
 * @property {string} agentGoogleAiModel
 * @property {string} agentVertexProject
 * @property {string} agentVertexLocation
 * @property {string} agentVertexModel
 * @property {string} agentAnthropicModel
 * @property {Partial<Record<import('./settings-store.js').SecretProviderId, string>>} agentSecrets
 * @property {boolean} playwrightIgnoreRoots
 * @property {number} playwrightNavigationTimeoutMs
 * @property {number} playwrightActionTimeoutMs
 * @property {number} playwrightSettleTimeoutMs
 * @property {string} playwrightCaps
 * @property {string} playwrightViewportSize
 * @property {'error' | 'warning' | 'info' | 'debug'} playwrightConsoleLevel
 * @property {string} playwrightRedactUrlParams
 * @property {boolean} playwrightBlockServiceWorkers
 * @property {boolean} playwrightBackground
 * @property {boolean} playwrightNoTabGroup
 * @property {string} playwrightExtensionToken
 * @property {string} playwrightOutputDir
 * @property {Record<string, boolean>} dashboardCollapsedSections
 * @property {boolean} dashboardAdvancedMode
 * @property {boolean} dashboardSetupDismissed
 * @property {Record<string, boolean>} dashboardSetupDismissedPages
 * @property {Record<string, 'pending' | 'done' | 'skipped'>} dashboardSetupSteps
 * @property {boolean} daemon
 * @property {boolean} daemonChild
 * @property {boolean} updateCheckEnabled
 * @property {boolean} autoUpdateEnabled
 * @property {string | null} updateTargetVersion
 * @property {boolean} updateForceClean
 * @property {boolean} updateNightly
 * @property {number} rateLimitMaxFailures
 * @property {number} rateLimitWindowMs
 * @property {number} rateLimitLockoutMs
 * @property {number} playwrightStartupTimeoutMs
 * @property {string} dataDir
 * @property {boolean} portableMode
 * @property {string} meshcentralDir
 * @property {string} downloadDir
 * @property {string} mdmBinDir
 * @property {string} configFile
 * @property {string} keysFile
 * @property {string} oauthFile
 * @property {string} binDir
 * @property {string} recipesFile
 * @property {string} stateFile
 * @property {string} logsDir
 * @property {string} tailscaleBin
 * @property {string | null} playwrightCmd
 * @property {string[]} playwrightExtraArgs
 */

const VALID_COMMANDS = new Set([
  'start',
  'status',
  'doctor',
  'token',
  'rotate-token',
  'stop',
  'restart',
  'update',
  'install-startup',
  'uninstall-startup',
  'tunnel',
  'tui',
  'ask',
  'chat',
  'init',
  'client-config',
  'connect',
  'backup',
  'keys',
  'config',
  'audit',
  'logs',
  'help',
]);
/**
 * @typedef {'extension' | 'isolated' | 'profile' | 'cdp'} BrowserMode
 */

/**
 * @typedef {'chrome' | 'chromium' | 'msedge' | 'firefox' | 'webkit'} BrowserEngine
 */

export const VALID_BROWSER_MODES = new Set(['extension', 'isolated', 'profile', 'cdp']);
export const VALID_BROWSER_ENGINES = new Set(['chrome', 'chromium', 'msedge', 'firefox', 'webkit']);

/**
 * Returns the default engine-namespaced profile directory to prevent cross-engine corruption.
 * Chrome and Chromium share `chrome-profile` for backward compatibility.
 *
 * @param {string} dataDir
 * @param {BrowserEngine} engine
 * @returns {string}
 */
export function defaultProfileDirForEngine(dataDir, engine) {
  if (engine === 'msedge') return path.join(dataDir, 'msedge-profile');
  if (engine === 'firefox') return path.join(dataDir, 'firefox-profile');
  if (engine === 'webkit') return path.join(dataDir, 'webkit-profile');
  return path.join(dataDir, 'chrome-profile');
}
const VALID_SCREENSHOT_FORMATS = new Set(['jpeg', 'webp', 'png']);
const VALID_AGENT_PROVIDERS = new Set(['auto', ...VALID_LOCAL_RUNNER_IDS, ...VALID_CLOUD_PROVIDER_IDS]);

/**
 * Parses a human-readable duration string (e.g. "30m", "90s", "2h", "0") into milliseconds.
 * Bare positive numbers are treated as minutes for operator ergonomics (0 disables).
 *
 * @param {string} raw
 * @returns {number}
 */
export function parseDurationMs(raw) {
  const trimmed = String(raw).trim().toLowerCase();
  if (trimmed === '0' || trimmed === 'off' || trimmed === 'none' || trimmed === 'false') {
    return 0;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid duration "${raw}". Use e.g. 30m, 90s, 2h, or 0.`);
  }
  const value = Number(match[1]);
  const unit = match[2] ?? 'm';
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid duration "${raw}".`);
  }
  switch (unit) {
    case 'ms':
      return Math.round(value);
    case 's':
      return Math.round(value * 1000);
    case 'm':
      return Math.round(value * 60_000);
    case 'h':
      return Math.round(value * 3_600_000);
    default:
      throw new Error(`Unsupported duration unit "${unit}".`);
  }
}

/**
 * Validates and parses a TCP port number (1-65535).
 *
 * @param {string} raw
 * @param {string} label
 * @returns {number}
 */
export function parsePort(raw, label) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label} "${raw}". Must be an integer between 1 and 65535.`);
  }
  return port;
}

const CONFIG_INSTALL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Resolves the Local MCP data directory and whether Portable Data Mode is active.
 * Precedence: `--data-dir` CLI flag > `LOCAL_MCP_DATA_DIR` / `LBM_DATA_DIR` >
 * `LOCAL_MCP_HOME` > `<installRoot>/data` (when that directory already exists) > `~/.local-mcp`.
 *
 * @param {{
 *   mainArgs?: string[],
 *   env?: NodeJS.ProcessEnv,
 *   installRoot?: string,
 * }} [options]
 * @returns {{ dataDir: string, portableMode: boolean }}
 */
export function resolveDataDir(options = {}) {
  const mainArgs = Array.isArray(options.mainArgs) ? options.mainArgs : [];
  const env = options.env ?? process.env;
  const installRoot = options.installRoot ? path.resolve(options.installRoot) : CONFIG_INSTALL_ROOT;

  let cliDataDir = '';
  for (let i = 0; i < mainArgs.length; i++) {
    const arg = mainArgs[i];
    if (arg === '--data-dir' && mainArgs[i + 1] && !mainArgs[i + 1].startsWith('-')) {
      cliDataDir = path.resolve(mainArgs[i + 1]);
    } else if (typeof arg === 'string' && arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) cliDataDir = path.resolve(val);
    }
  }
  if (cliDataDir) {
    return { dataDir: cliDataDir, portableMode: false };
  }
  const envDataDir = env.LOCAL_MCP_DATA_DIR?.trim() || env.LBM_DATA_DIR?.trim() || env.LOCAL_MCP_HOME?.trim();
  if (envDataDir) {
    return { dataDir: path.resolve(envDataDir), portableMode: false };
  }
  const portableDir = path.join(installRoot, 'data');
  try {
    if (fs.existsSync(portableDir) && fs.statSync(portableDir).isDirectory()) {
      return { dataDir: portableDir, portableMode: true };
    }
  } catch {
    // Fall back to home directory.
  }
  return { dataDir: path.resolve(path.join(os.homedir(), '.local-mcp')), portableMode: false };
}

/**
 * Parses CLI argv, environment variables, and persisted `config.json` into a validated {@link AppConfig}.
 * Precedence: CLI flags > `LOCAL_MCP_*` / `LBM_*` env vars > `~/.local-mcp/config.json` > defaults.
 *
 * @param {string[]} [argv] - Arguments after node & script path (default `process.argv.slice(2)`).
 * @param {NodeJS.ProcessEnv} [env] - Environment object (default `process.env`).
 * @returns {AppConfig}
 */
export function parseConfig(argv = process.argv.slice(2), env = process.env) {
  const passthroughIdx = argv.indexOf('--');
  const mainArgs = passthroughIdx === -1 ? argv : argv.slice(0, passthroughIdx);
  /** @type {string[]} */
  const playwrightExtraArgs = passthroughIdx === -1 ? [] : argv.slice(passthroughIdx + 1);

  // Pre-scan --data-dir and portable ./data mode so we load config.json from the right directory.
  const { dataDir: resolvedDataDir, portableMode } = resolveDataDir({ mainArgs, env });
  const resolvedBinDir = path.join(resolvedDataDir, 'bin');
  const meshcentralDir = env.LOCAL_MCP_MESHCENTRAL_DIR
    ? path.resolve(env.LOCAL_MCP_MESHCENTRAL_DIR)
    : path.join(resolvedDataDir, 'meshcentral');
  const downloadDir = env.LOCAL_MCP_DOWNLOAD_DIR
    ? path.resolve(env.LOCAL_MCP_DOWNLOAD_DIR)
    : path.join(resolvedDataDir, 'download');
  const mdmBinDir = env.LOCAL_MCP_MDM_BIN_DIR
    ? path.resolve(env.LOCAL_MCP_MDM_BIN_DIR)
    : path.join(resolvedBinDir, 'mdm');
  const configFile = path.join(resolvedDataDir, 'config.json');
  const persisted = mergeUserSettings(readSettingsFileSync(configFile), DEFAULT_USER_SETTINGS);

  const rawProfileEnv = env.LOCAL_MCP_PROFILE_DIR ?? env.LBM_PROFILE_DIR;
  let customProfileDir = Boolean(rawProfileEnv);
  /** @type {CliCommand} */
  let command = 'start';
  const rawPwPort = env.LOCAL_MCP_PLAYWRIGHT_PORT ?? env.LBM_PLAYWRIGHT_PORT;
  const rawProxyPort = env.LOCAL_MCP_PROXY_PORT ?? env.LBM_PROXY_PORT;
  const rawDashPort = env.LOCAL_MCP_DASHBOARD_PORT ?? env.LBM_DASHBOARD_PORT;
  let playwrightPort = rawPwPort ? parsePort(rawPwPort, 'PLAYWRIGHT_PORT') : 8931;
  let proxyPort = rawProxyPort ? parsePort(rawProxyPort, 'PROXY_PORT') : 8932;
  let dashboardPort = rawDashPort ? parsePort(rawDashPort, 'DASHBOARD_PORT') : 8933;

  const rawFunnelEnv = env.LOCAL_MCP_FUNNEL ?? env.LBM_FUNNEL;
  let funnelEnabled =
    rawFunnelEnv !== undefined ? rawFunnelEnv !== 'false' && rawFunnelEnv !== '0' : persisted.funnelEnabled;

  /** @type {BrowserEngine} */
  let browserEngine = persisted.browserEngine ?? 'chrome';
  const rawEngineEnv = env.LOCAL_MCP_BROWSER_ENGINE ?? env.LBM_BROWSER_ENGINE;
  if (rawEngineEnv) {
    const normalizedEngine = rawEngineEnv.trim().toLowerCase();
    if (!VALID_BROWSER_ENGINES.has(normalizedEngine)) {
      throw new Error(
        `Invalid LOCAL_MCP_BROWSER_ENGINE "${rawEngineEnv}". Must be chrome, chromium, msedge, firefox, or webkit.`
      );
    }
    browserEngine = /** @type {BrowserEngine} */ (normalizedEngine);
  }

  /** @type {BrowserMode} */
  let browserMode = persisted.browserMode;
  if (env.LBM_BROWSER_MODE) {
    const rawMode = env.LBM_BROWSER_MODE.trim().toLowerCase();
    if (!VALID_BROWSER_MODES.has(rawMode)) {
      throw new Error(
        `Invalid LBM_BROWSER_MODE "${env.LBM_BROWSER_MODE}". Must be extension, isolated, profile, or cdp.`
      );
    }
    browserMode = /** @type {BrowserMode} */ (rawMode);
  }

  const browserProfileName =
    typeof persisted.browserProfileName === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(persisted.browserProfileName)
      ? persisted.browserProfileName
      : 'default';
  /** @type {'standard' | 'reduced-fingerprint'} */
  const stealthPreset = persisted.stealthPreset === 'reduced-fingerprint' ? 'reduced-fingerprint' : 'standard';
  const storageStateName =
    typeof persisted.storageStateName === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(persisted.storageStateName)
      ? persisted.storageStateName
      : null;

  const rawCdpEnv = env.LOCAL_MCP_CDP_ENDPOINT ?? env.LBM_CDP_ENDPOINT;
  /** @type {string | null} */
  let cdpEndpoint = rawCdpEnv !== undefined ? rawCdpEnv.trim() || null : (persisted.cdpEndpoint ?? null);
  let allowRemoteCdp = Boolean(persisted.allowRemoteCdp);

  let profileDir = rawProfileEnv
    ? path.resolve(rawProfileEnv)
    : defaultProfileDirForEngine(resolvedDataDir, browserEngine);
  let headless =
    env.LBM_HEADLESS !== undefined ? env.LBM_HEADLESS === '1' || env.LBM_HEADLESS === 'true' : persisted.headless;
  let sharedBrowserContext =
    env.LBM_SHARED_BROWSER_CONTEXT !== undefined
      ? env.LBM_SHARED_BROWSER_CONTEXT === '1' || env.LBM_SHARED_BROWSER_CONTEXT === 'true'
      : persisted.sharedBrowserContext;

  const rawReadOnlyEnv = env.LOCAL_MCP_READ_ONLY ?? env.LBM_READ_ONLY;
  let readOnlyMode =
    rawReadOnlyEnv !== undefined ? rawReadOnlyEnv === '1' || rawReadOnlyEnv === 'true' : persisted.readOnlyMode;
  let blockInternalUrls =
    env.LBM_BLOCK_INTERNAL_URLS !== undefined
      ? env.LBM_BLOCK_INTERNAL_URLS !== '0' && env.LBM_BLOCK_INTERNAL_URLS !== 'false'
      : persisted.blockInternalUrls;
  /** @type {string[]} */
  const blockedDomains = [...persisted.blockedDomains];
  /** @type {string[]} */
  const allowedDomains = [...persisted.allowedDomains];
  let approvalEnabled =
    env.LBM_REQUIRE_APPROVAL !== undefined
      ? env.LBM_REQUIRE_APPROVAL === '1' || env.LBM_REQUIRE_APPROVAL === 'true'
      : persisted.approvalEnabled;
  const approvalTools = [...persisted.approvalTools];
  let approvalTimeoutMs = persisted.approvalTimeoutMs;
  let autoRestartPlaywright =
    env.LBM_AUTO_RESTART !== undefined
      ? env.LBM_AUTO_RESTART !== '0' && env.LBM_AUTO_RESTART !== 'false'
      : persisted.autoRestartPlaywright;
  const auditRetentionDays = persisted.auditRetentionDays;
  let screenshotOptimize = persisted.screenshotOptimize;
  /** @type {'jpeg' | 'webp' | 'png'} */
  let screenshotFormat = persisted.screenshotFormat;
  let screenshotMaxWidth = persisted.screenshotMaxWidth;
  let screenshotQuality = persisted.screenshotQuality;
  let sessionRecovery = persisted.sessionRecovery;
  const rawTrayEnv = env.LOCAL_MCP_TRAY ?? env.LBM_TRAY;
  let trayEnabled = rawTrayEnv !== undefined ? rawTrayEnv !== '0' && rawTrayEnv !== 'false' : persisted.trayEnabled;
  const rawNotifyEnv = env.LOCAL_MCP_NOTIFY ?? env.LBM_NOTIFY;
  let notifyEnabled =
    rawNotifyEnv !== undefined ? rawNotifyEnv !== '0' && rawNotifyEnv !== 'false' : persisted.notifyEnabled;
  const rawOpenEnv = env.LOCAL_MCP_OPEN ?? env.LBM_OPEN;
  let autoOpenDashboard =
    rawOpenEnv !== undefined ? rawOpenEnv === '1' || rawOpenEnv === 'true' : persisted.autoOpenDashboard;
  const dashboardLanEnabled = persisted.dashboardLanEnabled;
  const dashboardLanAllowlist = persisted.dashboardLanAllowlist;

  let agentEnabled =
    env.LBM_AGENT_ENABLED !== undefined
      ? env.LBM_AGENT_ENABLED !== '0' && env.LBM_AGENT_ENABLED !== 'false'
      : persisted.agentEnabled;
  /** @type {import('./settings-store.js').AgentProviderId} */
  let agentProvider = persisted.agentProvider;
  if (env.LBM_AGENT_PROVIDER) {
    const rawProv = env.LBM_AGENT_PROVIDER.trim().toLowerCase();
    if (!VALID_AGENT_PROVIDERS.has(rawProv)) {
      throw new Error(`Invalid LBM_AGENT_PROVIDER "${env.LBM_AGENT_PROVIDER}".`);
    }
    agentProvider = /** @type {import('./settings-store.js').AgentProviderId} */ (rawProv);
  }
  let agentModel = env.LBM_AGENT_MODEL !== undefined ? env.LBM_AGENT_MODEL.trim() : persisted.agentModel;
  let agentMaxSteps = persisted.agentMaxSteps;
  if (env.LBM_AGENT_MAX_STEPS) {
    const n = Number(env.LBM_AGENT_MAX_STEPS);
    if (!Number.isInteger(n) || n < 1 || n > 30) {
      throw new Error(`Invalid LBM_AGENT_MAX_STEPS "${env.LBM_AGENT_MAX_STEPS}". Must be integer 1-30.`);
    }
    agentMaxSteps = n;
  }
  const agentTimeoutMs = persisted.agentTimeoutMs;
  const agentLlmTimeoutMs = persisted.agentLlmTimeoutMs;
  const agentVisionFallback = persisted.agentVisionFallback;
  let humanizeMode = persisted.humanizeMode;
  if (env.LBM_HUMANIZE_MODE !== undefined) {
    const mode = env.LBM_HUMANIZE_MODE.trim().toLowerCase();
    if (mode !== 'off' && mode !== 'default' && mode !== 'careful') {
      throw new Error(`Invalid LBM_HUMANIZE_MODE "${env.LBM_HUMANIZE_MODE}". Must be off, default, or careful.`);
    }
    humanizeMode = mode;
  }
  const agentFallbackEnabled = persisted.agentFallbackEnabled;
  const agentDisabledProviders = [...persisted.agentDisabledProviders];
  const agentLocalModels = { ...persisted.agentLocalModels };
  const agentLocalFallbackOrder = [...persisted.agentLocalFallbackOrder];
  const agentCloudFallbackOrder = [...persisted.agentCloudFallbackOrder];
  let agentCustomLocalUrl = persisted.agentCustomLocalUrl;
  if (env.LBM_CUSTOM_LOCAL_URL !== undefined) {
    const rawLocal = env.LBM_CUSTOM_LOCAL_URL.trim();
    if (!rawLocal) {
      agentCustomLocalUrl = '';
    } else {
      let parsedUrl;
      try {
        parsedUrl = new URL(rawLocal);
      } catch {
        throw new Error(`Invalid LBM_CUSTOM_LOCAL_URL "${rawLocal}".`);
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`Invalid LBM_CUSTOM_LOCAL_URL "${rawLocal}". Must be http:// or https://.`);
      }
      agentCustomLocalUrl = rawLocal.replace(/\/+$/, '');
    }
  }
  const agentCustomLocalModel =
    env.LBM_CUSTOM_LOCAL_MODEL !== undefined ? env.LBM_CUSTOM_LOCAL_MODEL.trim() : persisted.agentCustomLocalModel;
  let agentCustomCloudUrl = persisted.agentCustomCloudUrl;
  if (env.LBM_CUSTOM_CLOUD_URL !== undefined) {
    const rawCloud = env.LBM_CUSTOM_CLOUD_URL.trim();
    if (!rawCloud) {
      agentCustomCloudUrl = '';
    } else {
      let parsedUrl;
      try {
        parsedUrl = new URL(rawCloud);
      } catch {
        throw new Error(`Invalid LBM_CUSTOM_CLOUD_URL "${rawCloud}".`);
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`Invalid LBM_CUSTOM_CLOUD_URL "${rawCloud}". Must be http:// or https://.`);
      }
      agentCustomCloudUrl = rawCloud.replace(/\/+$/, '');
    }
  }
  const agentCustomCloudModel =
    env.LBM_CUSTOM_CLOUD_MODEL !== undefined ? env.LBM_CUSTOM_CLOUD_MODEL.trim() : persisted.agentCustomCloudModel;
  const agentOpenRouterModel = persisted.agentOpenRouterModel;
  const agentOpenAiModel = persisted.agentOpenAiModel;
  const agentGoogleAiModel = persisted.agentGoogleAiModel;
  const agentVertexProject =
    env.LBM_VERTEX_PROJECT ?? env.GOOGLE_CLOUD_PROJECT ?? env.GCLOUD_PROJECT ?? persisted.agentVertexProject;
  let agentVertexLocation = persisted.agentVertexLocation;
  if (env.LBM_VERTEX_LOCATION !== undefined) {
    const loc = env.LBM_VERTEX_LOCATION.trim().toLowerCase();
    if (!VALID_VERTEX_LOCATION_RE.test(loc)) {
      throw new Error(`Invalid LBM_VERTEX_LOCATION "${env.LBM_VERTEX_LOCATION}".`);
    }
    agentVertexLocation = loc;
  }
  const agentVertexModel = persisted.agentVertexModel;
  const agentAnthropicModel = persisted.agentAnthropicModel;
  const playwrightIgnoreRoots = persisted.playwrightIgnoreRoots;
  const playwrightNavigationTimeoutMs = persisted.playwrightNavigationTimeoutMs;
  const playwrightActionTimeoutMs = persisted.playwrightActionTimeoutMs;
  const playwrightSettleTimeoutMs = persisted.playwrightSettleTimeoutMs;
  const playwrightCaps = persisted.playwrightCaps;
  const playwrightViewportSize = persisted.playwrightViewportSize;
  const playwrightConsoleLevel = persisted.playwrightConsoleLevel;
  const playwrightRedactUrlParams = persisted.playwrightRedactUrlParams;
  const playwrightBlockServiceWorkers = persisted.playwrightBlockServiceWorkers;
  const playwrightBackground = persisted.playwrightBackground;
  const playwrightNoTabGroup = persisted.playwrightNoTabGroup;
  const playwrightExtensionToken =
    persisted.playwrightExtensionToken ||
    env.PLAYWRIGHT_MCP_EXTENSION_TOKEN ||
    env.LBM_PLAYWRIGHT_EXTENSION_TOKEN ||
    '';
  const playwrightOutputDir = persisted.playwrightOutputDir || path.join(resolvedDataDir, 'output');
  const dashboardCollapsedSections = { ...persisted.dashboardCollapsedSections };
  const dashboardAdvancedMode = Boolean(persisted.dashboardAdvancedMode);
  const dashboardSetupDismissed = persisted.dashboardSetupDismissed;
  const dashboardSetupDismissedPages = { ...(persisted.dashboardSetupDismissedPages ?? {}) };
  const dashboardSetupSteps = { ...persisted.dashboardSetupSteps };

  let daemon = false;
  let daemonChild = false;

  let rateLimitMaxFailures = env.LBM_RATE_LIMIT_MAX ? Number(env.LBM_RATE_LIMIT_MAX) : 20;
  let rateLimitWindowMs = env.LBM_RATE_LIMIT_WINDOW ? parseDurationMs(env.LBM_RATE_LIMIT_WINDOW) : 60_000;
  let rateLimitLockoutMs = env.LBM_RATE_LIMIT_LOCKOUT ? parseDurationMs(env.LBM_RATE_LIMIT_LOCKOUT) : 5 * 60_000;
  const playwrightStartupTimeoutMs = env.LBM_STARTUP_TIMEOUT ? parseDurationMs(env.LBM_STARTUP_TIMEOUT) : 30_000;
  let tailscaleBin = env.LOCAL_MCP_TAILSCALE_BIN || env.LBM_TAILSCALE_BIN || 'tailscale';
  /** @type {string | null} */
  let playwrightCmd = env.LBM_PLAYWRIGHT_CMD || null;
  let tunnelHealthIntervalMs =
    env.LOCAL_MCP_TUNNEL_HEALTH_INTERVAL_MS !== undefined
      ? Math.max(0, Number(env.LOCAL_MCP_TUNNEL_HEALTH_INTERVAL_MS))
      : (persisted.tunnel?.healthIntervalMs ?? 30_000);
  if (!Number.isFinite(tunnelHealthIntervalMs)) {
    throw new Error('Invalid LOCAL_MCP_TUNNEL_HEALTH_INTERVAL_MS.');
  }
  const tunnelMaxConsecutiveFailures = persisted.tunnel?.maxConsecutiveFailures ?? 3;
  /** @type {string | null} */
  let tunnelSubcommand = null;
  /** @type {string | null} */
  let clientConfigTarget = null;
  let initYes = false;
  let initReset = false;
  let initReadOnly = false;
  let initTunnel = false;
  /** @type {string[] | null} */
  let initServices = null;
  /** @type {string[] | null} */
  let initMounts = null;
  /** @type {number | null} */
  let initPort = null;
  /** @type {string | null} */
  let initToolProfile = null;
  let json = false;
  let clientConfigWrite = false;
  let clientConfigReveal = false;
  let clientConfigForce = false;
  let clientConfigGlobal = false;
  let clientConfigService = 'shared';
  /** @type {string | null} */
  let clientConfigPath = null;
  let enableOpenApi = false;
  let tui = false;
  let pickFolder = false;
  const rawNoUpdateCheck = env.LOCAL_MCP_NO_UPDATE_CHECK;
  let updateCheckEnabled =
    rawNoUpdateCheck === '1' || rawNoUpdateCheck === 'true' ? false : persisted.updateCheckEnabled !== false;
  const autoUpdateEnabled = Boolean(persisted.autoUpdateEnabled);
  /** @type {string | null} */
  let updateTargetVersion = null;
  let updateForceClean = false;
  let updateNightly = false;

  let idx = 0;
  if (mainArgs.length > 0 && !mainArgs[0].startsWith('-')) {
    const candidate = mainArgs[0];
    if (!VALID_COMMANDS.has(candidate)) {
      throw new Error(`Unknown command "${candidate}". Run with --help to view available commands.`);
    }
    command = /** @type {CliCommand} */ (candidate);
    idx = 1;
    if (command === 'tunnel' && mainArgs[1] && !mainArgs[1].startsWith('-')) {
      tunnelSubcommand = mainArgs[1];
      idx = 2;
    } else if (command === 'client-config' && mainArgs[1] && !mainArgs[1].startsWith('-')) {
      clientConfigTarget = mainArgs[1];
      idx = 2;
    } else if (
      command === 'backup' ||
      command === 'keys' ||
      command === 'config' ||
      command === 'audit' ||
      command === 'logs'
    ) {
      idx = mainArgs.length;
    }
  }

  /**
   * Reads the next argument value for an option flag.
   *
   * @param {string} flag
   * @returns {string}
   */
  function nextValue(flag) {
    const val = mainArgs[++idx];
    if (val === undefined || val.startsWith('-')) {
      throw new Error(`Missing value for ${flag}.`);
    }
    return val;
  }

  for (; idx < mainArgs.length; idx++) {
    const arg = mainArgs[idx];
    switch (arg) {
      case '-h':
      case '--fix':
        break;
      case '--json':
        json = true;
        break;
      case '--help':
        command = 'help';
        break;
      case '--yes':
      case '-y':
      case '--non-interactive':
        initYes = true;
        break;
      case '--reset':
        initReset = true;
        break;
      case '--tunnel':
        initTunnel = true;
        break;
      case '--services': {
        const raw = nextValue(arg);
        const list = raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (list.length === 0) throw new Error('--services requires at least one service ID.');
        initServices = list;
        break;
      }
      case '--mounts': {
        const raw = nextValue(arg);
        const list = raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (list.length === 0) throw new Error('--mounts requires at least one folder path.');
        initMounts = list;
        break;
      }
      case '--port': {
        const parsedPort = parsePort(nextValue(arg), '--port');
        proxyPort = parsedPort;
        initPort = parsedPort;
        break;
      }
      case '--tool-profile':
      case '--surface': {
        const val = nextValue(arg).trim();
        if (!val) throw new Error(`${arg} requires a profile preset name.`);
        initToolProfile = val;
        break;
      }
      case '--write':
        clientConfigWrite = true;
        break;
      case '--reveal':
        clientConfigReveal = true;
        break;
      case '--force':
        clientConfigForce = true;
        break;
      case '--global':
        clientConfigGlobal = true;
        break;
      case '--service':
        clientConfigService = nextValue(arg);
        break;
      case '--path':
        clientConfigPath = nextValue(arg);
        break;
      case '--no-funnel':
        funnelEnabled = false;
        break;
      case '--no-update-check':
        updateCheckEnabled = false;
        break;
      case '--update-check':
        updateCheckEnabled = true;
        break;
      case '--target-version':
        updateTargetVersion = nextValue(arg);
        break;
      case '--force-clean':
        updateForceClean = true;
        break;
      case '--nightly':
        updateNightly = true;
        break;
      case '--funnel':
        funnelEnabled = true;
        break;
      case '--tunnel-health-interval': {
        const secs = Number(nextValue(arg));
        if (!Number.isFinite(secs) || secs < 0) {
          throw new Error('--tunnel-health-interval must be a non-negative number of seconds (0 disables).');
        }
        tunnelHealthIntervalMs = Math.round(secs * 1000);
        break;
      }
      case '--no-tunnel-health-check':
        tunnelHealthIntervalMs = 0;
        break;
      case '--enable-openapi':
        enableOpenApi = true;
        break;
      case '--tui':
        tui = true;
        break;
      case '--pick-folder':
        pickFolder = true;
        break;
      case '--playwright-port':
        playwrightPort = parsePort(nextValue(arg), arg);
        break;
      case '--proxy-port':
        proxyPort = parsePort(nextValue(arg), arg);
        break;
      case '--dashboard-port':
        dashboardPort = parsePort(nextValue(arg), arg);
        break;
      case '--extension':
        browserMode = 'extension';
        break;
      case '--isolated':
        browserMode = 'isolated';
        break;
      case '--browser': {
        const rawEng = nextValue(arg).trim().toLowerCase();
        if (!VALID_BROWSER_ENGINES.has(rawEng)) {
          throw new Error(`Invalid --browser "${rawEng}". Must be chrome, chromium, msedge, firefox, or webkit.`);
        }
        browserEngine = /** @type {BrowserEngine} */ (rawEng);
        if (!customProfileDir) {
          profileDir = defaultProfileDirForEngine(resolvedDataDir, browserEngine);
        }
        break;
      }
      case '--cdp':
      case '--cdp-endpoint': {
        browserMode = 'cdp';
        cdpEndpoint = nextValue(arg).trim() || null;
        break;
      }
      case '--allow-remote-cdp':
        allowRemoteCdp = true;
        break;
      case '--profile': {
        browserMode = 'profile';
        const peek = mainArgs[idx + 1];
        if (peek && !peek.startsWith('-')) {
          profileDir = path.resolve(mainArgs[++idx]);
          customProfileDir = true;
        }
        break;
      }
      case '--headless':
        headless = true;
        break;
      case '--shared-browser-context':
        sharedBrowserContext = true;
        break;
      case '--read-only':
        readOnlyMode = true;
        initReadOnly = true;
        break;
      case '--no-read-only':
        readOnlyMode = false;
        break;
      case '--no-ssrf-block':
        blockInternalUrls = false;
        break;
      case '--block-domain': {
        const dom = nextValue(arg).trim().toLowerCase();
        if (dom && !blockedDomains.includes(dom)) blockedDomains.push(dom);
        break;
      }
      case '--allow-domain': {
        const dom = nextValue(arg).trim().toLowerCase();
        if (dom && !allowedDomains.includes(dom)) allowedDomains.push(dom);
        break;
      }
      case '--require-approval':
        approvalEnabled = true;
        break;
      case '--approval-timeout': {
        const ms = parseDurationMs(nextValue(arg));
        if (ms < 5_000 || ms > 600_000) {
          throw new Error(`Invalid --approval-timeout "${ms}ms". Must be between 5s and 10m (5000-600000ms).`);
        }
        approvalTimeoutMs = ms;
        break;
      }
      case '--no-auto-restart':
        autoRestartPlaywright = false;
        break;
      case '--no-screenshot-optimize':
        screenshotOptimize = false;
        break;
      case '--screenshot-format': {
        const fmt = nextValue(arg).trim().toLowerCase();
        if (!VALID_SCREENSHOT_FORMATS.has(fmt)) {
          throw new Error(`Invalid --screenshot-format "${fmt}". Use jpeg, webp, or png.`);
        }
        screenshotFormat = /** @type {'jpeg' | 'webp' | 'png'} */ (fmt);
        break;
      }
      case '--screenshot-max-width': {
        const w = Number(nextValue(arg));
        if (!Number.isInteger(w) || w < 320 || w > 4096) {
          throw new Error('--screenshot-max-width must be an integer between 320 and 4096.');
        }
        screenshotMaxWidth = w;
        break;
      }
      case '--screenshot-quality': {
        const q = Number(nextValue(arg));
        if (!Number.isInteger(q) || q < 20 || q > 100) {
          throw new Error('--screenshot-quality must be an integer between 20 and 100.');
        }
        screenshotQuality = q;
        break;
      }
      case '--no-session-recovery':
        sessionRecovery = false;
        break;
      case '--tray':
        trayEnabled = true;
        break;
      case '--no-tray':
        trayEnabled = false;
        break;
      case '--notify':
        notifyEnabled = true;
        break;
      case '--no-notify':
        notifyEnabled = false;
        break;
      case '--open':
        autoOpenDashboard = true;
        break;
      case '--no-open':
        autoOpenDashboard = false;
        break;
      case '--agent':
        agentEnabled = true;
        break;
      case '--no-agent':
        agentEnabled = false;
        break;
      case '--agent-provider': {
        const prov = nextValue(arg).trim().toLowerCase();
        if (!VALID_AGENT_PROVIDERS.has(prov)) {
          throw new Error(`Invalid --agent-provider "${prov}".`);
        }
        agentProvider = /** @type {import('./settings-store.js').AgentProviderId} */ (prov);
        break;
      }
      case '--agent-model':
        agentModel = nextValue(arg).trim();
        break;
      case '--agent-max-steps': {
        const steps = Number(nextValue(arg));
        if (!Number.isInteger(steps) || steps < 1 || steps > 30) {
          throw new Error('--agent-max-steps must be an integer between 1 and 30.');
        }
        agentMaxSteps = steps;
        break;
      }
      case '--agent-local-url': {
        const rawUrl = nextValue(arg).trim();
        let parsedUrl;
        try {
          parsedUrl = new URL(rawUrl);
        } catch {
          throw new Error(`Invalid --agent-local-url "${rawUrl}".`);
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          throw new Error(`Invalid --agent-local-url "${rawUrl}". Must be http:// or https://.`);
        }
        agentCustomLocalUrl = rawUrl.replace(/\/+$/, '');
        break;
      }
      case '--daemon':
        daemon = true;
        break;
      case '--daemon-child':
        daemonChild = true;
        break;
      case '--rate-limit-max': {
        const parsed = Number(nextValue(arg));
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error('--rate-limit-max must be a positive integer.');
        }
        rateLimitMaxFailures = parsed;
        break;
      }
      case '--rate-limit-window':
        rateLimitWindowMs = parseDurationMs(nextValue(arg));
        break;
      case '--rate-limit-lockout':
        rateLimitLockoutMs = parseDurationMs(nextValue(arg));
        break;
      case '--data-dir': {
        const dir = path.resolve(nextValue(arg));
        if (!customProfileDir) {
          profileDir = defaultProfileDirForEngine(dir, browserEngine);
        }
        break;
      }
      case '--playwright-cmd':
        playwrightCmd = nextValue(arg);
        break;
      case '--tailscale-bin':
        tailscaleBin = nextValue(arg);
        break;
      default:
        throw new Error(`Unknown option "${arg}". Use "-- <args>" to pass extra flags to @playwright/mcp.`);
    }
  }

  const distinctPorts = new Set([playwrightPort, proxyPort, dashboardPort]);
  if (distinctPorts.size !== 3) {
    throw new Error(
      `Ports must be distinct (playwright=${playwrightPort}, proxy=${proxyPort}, dashboard=${dashboardPort}).`
    );
  }

  if (!Number.isInteger(rateLimitMaxFailures) || rateLimitMaxFailures < 1) {
    throw new Error('rateLimitMaxFailures must be a positive integer.');
  }
  if (rateLimitWindowMs < 1000) {
    throw new Error('rateLimitWindowMs must be at least 1000ms (1s).');
  }
  if (rateLimitLockoutMs < 1000) {
    throw new Error('rateLimitLockoutMs must be at least 1000ms (1s).');
  }
  if (playwrightStartupTimeoutMs < 1000) {
    throw new Error('playwrightStartupTimeoutMs must be at least 1000ms (1s).');
  }

  return {
    command,
    host: '127.0.0.1',
    playwrightPort,
    proxyPort,
    dashboardPort,
    funnelEnabled,
    linkMode: persisted.linkMode,
    tunnelProvider: persisted.tunnelProvider,
    cloudflareHostname: persisted.cloudflareHostname,
    tunnelSecrets: persisted.tunnelSecrets,
    tunnelHealthIntervalMs,
    tunnelMaxConsecutiveFailures,
    tunnelSubcommand,
    clientConfigTarget,
    initYes,
    initReset,
    initReadOnly,
    initTunnel,
    initServices,
    initMounts,
    initPort,
    initToolProfile,
    json,
    clientConfigWrite,
    clientConfigReveal,
    clientConfigForce,
    clientConfigGlobal,
    clientConfigService,
    clientConfigPath,
    enableOpenApi,
    tui,
    pickFolder,
    services: {
      ...persisted.services,
      browser: {
        ...persisted.services.browser,
        ...(enableOpenApi ? { enableOpenApi: true } : {}),
        taskAgent: {
          ...persisted.services.browser.taskAgent,
          enabled: agentEnabled,
          fallbackEnabled: agentFallbackEnabled,
          maxSteps: agentMaxSteps,
          timeoutMs: agentTimeoutMs,
          llmTimeoutMs: agentLlmTimeoutMs,
          visionFallback: agentVisionFallback,
          localFallbackOrder: agentLocalFallbackOrder,
          cloudFallbackOrder: agentCloudFallbackOrder,
        },
      },
      ...(enableOpenApi
        ? {
            folder: { ...persisted.services.folder, enableOpenApi: true },
            terminal: { ...persisted.services.terminal, enableOpenApi: true },
            desktop: { ...persisted.services.desktop, enableOpenApi: true },
            download: { ...persisted.services.download, enableOpenApi: true },
          }
        : {}),
    },
    browserMode,
    browserEngine,
    browserProfileName,
    stealthPreset,
    storageStateName,
    cdpEndpoint,
    allowRemoteCdp,
    profileDir,
    headless,
    sharedBrowserContext,
    readOnlyMode,
    blockInternalUrls,
    blockedDomains,
    allowedDomains,
    approvalEnabled,
    approvalTools,
    approvalTimeoutMs,
    autoRestartPlaywright,
    auditRetentionDays,
    screenshotOptimize,
    screenshotFormat,
    screenshotMaxWidth,
    screenshotQuality,
    sessionRecovery,
    trayEnabled,
    notifyEnabled,
    webhooks: persisted.webhooks,
    autoOpenDashboard,
    dashboardLanEnabled,
    dashboardLanAllowlist,
    agentEnabled,
    agentProvider,
    agentModel,
    agentMaxSteps,
    agentTimeoutMs,
    agentLlmTimeoutMs,
    agentVisionFallback,
    humanizeMode,
    agentFallbackEnabled,
    agentDisabledProviders,
    agentLocalModels,
    agentLocalFallbackOrder,
    agentCloudFallbackOrder,
    agentCustomLocalUrl,
    agentCustomLocalModel,
    agentCustomCloudUrl,
    agentCustomCloudModel,
    agentOpenRouterModel,
    agentOpenAiModel,
    agentGoogleAiModel,
    agentVertexProject,
    agentVertexLocation,
    agentVertexModel,
    agentAnthropicModel,
    agentSecrets: persisted.agentSecrets,
    playwrightIgnoreRoots,
    playwrightNavigationTimeoutMs,
    playwrightActionTimeoutMs,
    playwrightSettleTimeoutMs,
    playwrightCaps,
    playwrightViewportSize,
    playwrightConsoleLevel,
    playwrightRedactUrlParams,
    playwrightBlockServiceWorkers,
    playwrightBackground,
    playwrightNoTabGroup,
    playwrightExtensionToken,
    playwrightOutputDir,
    dashboardCollapsedSections,
    dashboardAdvancedMode,
    dashboardSetupDismissed,
    dashboardSetupDismissedPages,
    dashboardSetupSteps,
    daemon,
    daemonChild,
    updateCheckEnabled,
    autoUpdateEnabled,
    updateTargetVersion,
    updateForceClean,
    updateNightly,
    rateLimitMaxFailures,
    rateLimitWindowMs,
    rateLimitLockoutMs,
    playwrightStartupTimeoutMs,
    dataDir: resolvedDataDir,
    portableMode,
    meshcentralDir,
    downloadDir,
    mdmBinDir,
    configFile,
    keysFile: path.join(resolvedDataDir, 'keys.json'),
    oauthFile: path.join(resolvedDataDir, 'oauth.json'),
    binDir: resolvedBinDir,
    recipesFile: path.join(resolvedDataDir, 'browser-recipes.json'),
    stateFile: path.join(resolvedDataDir, 'state.json'),
    logsDir: path.join(resolvedDataDir, 'logs'),
    tailscaleBin,
    playwrightCmd,
    playwrightExtraArgs,
  };
}

/**
 * Formats CLI usage documentation.
 *
 * @returns {string}
 */
export function formatHelpText() {
  return [
    `local-mcp — Multi-Service Local MCP Gateway (v${PACKAGE_VERSION})`,
    '',
    'Usage:',
    '  local-mcp [command] [options] [-- <extra @playwright/mcp args>]',
    '',
    'Commands:',
    '  start              Launch Playwright MCP, auth proxy, local dashboard, and Funnel (default)',
    '  status             Show live status from running dashboard or Tailscale Funnel',
    '  doctor             Run environment, Playwright, sharp, Tailscale, and port diagnostics',
    '  token              Print (or initialize) the persistent 256-bit secret token',
    '  rotate-token       Rotate the secret token and live-reload a running instance',
    '  stop               Gracefully stop the running orchestrator and remove our Funnel mount',
    '  restart            Stop, rebuild assets (npm run build), and restart the background daemon',
    '  update             Check for and apply the latest Local MCP release, then restart',
    '  install-startup    Register detached daemon autostart on Windows login (Funnel ON by default)',
    '  uninstall-startup  Remove Windows login autostart launcher',
    '  tunnel setup       Interactive wizard to configure a Cloudflare Named Tunnel',
    '  tui                Attach the Terminal UI to a running local-mcp daemon',
    '  init               Interactive onboarding wizard to configure services, mounts, and tunnels',
    '  client-config [id] Print or merge MCP config for claude-desktop, cursor, windsurf, vscode, antigravity',
    '  backup <subcmd>    Export, inspect, or restore AES-256-GCM encrypted backups (export|inspect|restore)',
    '  keys <subcmd>      Manage API keys headlessly (list|create|revoke) [--json]',
    '  config <subcmd>    Read/update settings headlessly (get|set|diff|profile) [--json]',
    '  audit [filters]    Query and export audit logs (--since|--until|--service|--outcome|--tool|--format)',
    '  logs [options]     Tail daemon or service logs (--service|--lines|--json)',
    '  help               Show this help message',
    '',
    'Options:',
    '  --daemon                   Start detached in the background (logs to ~/.local-mcp/logs/daemon.log)',
    '  --open / --no-open         Auto-open local dashboard in default browser (default: off)',
    '  --tray / --no-tray         Enable/disable desktop system tray icon (default: on)',
    '  --notify / --no-notify     Enable/disable desktop toast notifications (default: on)',
    '  --no-funnel                Run locally without enabling Tailscale Funnel',
    '  --no-update-check          Disable startup update check (or set LOCAL_MCP_NO_UPDATE_CHECK=1)',
    '  --update-check             Force-enable startup update check',
    '  --tunnel-health-interval <s> Quick Tunnel probe interval in seconds (default: 30, 0 disables)',
    '  --no-tunnel-health-check   Disable automatic Quick Tunnel health probing',
    '  --enable-openapi           Enable OpenAPI 3.1 / REST Action endpoints on all services',
    '  --tui                      Launch the interactive Terminal UI in the foreground',
    '  --pick-folder              Open the interactive Folder Navigator before starting',
    '  --extension                Attach to existing Chrome/Edge via extension (default)',
    '  --isolated                 Use ephemeral clean browser profile',
    '  --profile [dir]            Use dedicated persistent profile (~/.local-mcp/chrome-profile)',
    '  --headless                 Run browser headless (with --isolated or --profile)',
    '  --shared-browser-context   Reuse one browser context across HTTP clients',
    '  --read-only                Block mutating Playwright tools (allow snapshot/screenshot/navigate)',
    '  --no-ssrf-block            Disable default internal/localhost/file:// URL navigation guard',
    '  --block-domain <pattern>   Block navigation matching domain/wildcard (repeatable)',
    '  --allow-domain <pattern>   Restrict navigation to matching domain/wildcard (repeatable)',
    '  --require-approval         Hold high-risk tools in Dashboard Approval Queue before executing',
    '  --no-auto-restart          Disable automatic Playwright MCP restart on unexpected crash',
    '  --agent / --no-agent       Enable/disable local/cloud LLM browser_run_task tool (default: on)',
    '  --agent-provider <id>      Force LLM provider (default: auto)',
    '  --agent-model <name>       Override active LLM model name',
    '  --agent-max-steps <n>      Max steps per browser_run_task call (1-30, default: 15)',
    '  --agent-local-url <url>    Custom local OpenAI-compatible base URL',
    '  --playwright-port <port>   Loopback port for Playwright MCP (default: 8931)',
    '  --proxy-port <port>        Loopback port for Auth Reverse Proxy (default: 8932)',
    '  --dashboard-port <port>    Loopback port for Local Audit Dashboard (default: 8933)',
    '  --rate-limit-max <n>       Failed auth attempts before IP lockout (default: 20)',
    '  --rate-limit-window <dur>  Sliding window for failed attempts (default: 60s)',
    '  --rate-limit-lockout <dur> Lockout duration after threshold (default: 5m)',
    '  --data-dir <dir>           Custom runtime directory (default: ~/.local-mcp)',
    '  --playwright-cmd <cmd>     Custom executable instead of local @playwright/mcp',
    '  --tailscale-bin <path>     Custom tailscale binary path',
  ].join('\n');
}
