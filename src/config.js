// @ts-check
import os from 'node:os';
import path from 'node:path';

/**
 * @typedef {'start' | 'status' | 'token' | 'rotate-token' | 'stop' | 'help'} CliCommand
 */

/**
 * @typedef {'extension' | 'isolated' | 'profile'} BrowserMode
 */

/**
 * @typedef {Object} AppConfig
 * @property {CliCommand} command
 * @property {'127.0.0.1'} host
 * @property {number} playwrightPort
 * @property {number} proxyPort
 * @property {number} dashboardPort
 * @property {boolean} funnelEnabled
 * @property {443 | 8443 | 10000} funnelHttpsPort
 * @property {string} funnelPath - Normalized mount path (e.g. '/browser' or '' for root).
 * @property {BrowserMode} browserMode
 * @property {string} profileDir
 * @property {boolean} headless
 * @property {boolean} sharedBrowserContext
 * @property {number} idleTimeoutMs
 * @property {number} rateLimitMaxFailures
 * @property {number} rateLimitWindowMs
 * @property {number} rateLimitLockoutMs
 * @property {number} playwrightStartupTimeoutMs
 * @property {string} dataDir
 * @property {string} tokenFile
 * @property {string} stateFile
 * @property {string} tailscaleBin
 * @property {string | null} playwrightCmd
 * @property {string[]} playwrightExtraArgs
 */

const VALID_COMMANDS = new Set(['start', 'status', 'token', 'rotate-token', 'stop', 'help']);
const VALID_FUNNEL_PORTS = new Set([443, 8443, 10000]);
const VALID_BROWSER_MODES = new Set(['extension', 'isolated', 'profile']);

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

/**
 * Normalizes a Tailscale Funnel mount path:
 * - '/' or '' -> '' (root)
 * - 'browser' or '/browser/' -> '/browser'
 * Rejects path traversal or whitespace/query characters.
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeFunnelPath(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed === '/') {
    return '';
  }
  if (/[\s?#\\]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid --funnel-path "${raw}". Must be a clean URL path prefix.`);
  }
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const cleaned = withLeading.replace(/\/+$/, '');
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(cleaned)) {
    throw new Error(`Invalid --funnel-path "${raw}". Only URL-safe path characters are allowed.`);
  }
  return cleaned;
}

/**
 * Parses CLI argv and environment variables into a validated {@link AppConfig}.
 *
 * @param {string[]} [argv] - Arguments after node & script path (default `process.argv.slice(2)`).
 * @param {NodeJS.ProcessEnv} [env] - Environment object (default `process.env`).
 * @returns {AppConfig}
 */
export function parseConfig(argv = process.argv.slice(2), env = process.env) {
  let dataDir = env.LBM_DATA_DIR || path.join(os.homedir(), '.local-browser-mcp');
  let customProfileDir = Boolean(env.LBM_PROFILE_DIR);

  /** @type {CliCommand} */
  let command = 'start';
  let playwrightPort = env.LBM_PLAYWRIGHT_PORT ? parsePort(env.LBM_PLAYWRIGHT_PORT, 'LBM_PLAYWRIGHT_PORT') : 8931;
  let proxyPort = env.LBM_PROXY_PORT ? parsePort(env.LBM_PROXY_PORT, 'LBM_PROXY_PORT') : 8932;
  let dashboardPort = env.LBM_DASHBOARD_PORT ? parsePort(env.LBM_DASHBOARD_PORT, 'LBM_DASHBOARD_PORT') : 8933;
  let funnelEnabled = env.LBM_FUNNEL !== 'false' && env.LBM_FUNNEL !== '0';
  /** @type {443 | 8443 | 10000} */
  let funnelHttpsPort = 443;
  if (env.LBM_FUNNEL_PORT) {
    const parsed = parsePort(env.LBM_FUNNEL_PORT, 'LBM_FUNNEL_PORT');
    if (!VALID_FUNNEL_PORTS.has(parsed)) {
      throw new Error(`Invalid LBM_FUNNEL_PORT "${env.LBM_FUNNEL_PORT}". Tailscale Funnel supports 443, 8443, or 10000.`);
    }
    funnelHttpsPort = /** @type {443 | 8443 | 10000} */ (parsed);
  }
  let funnelPath = normalizeFunnelPath(env.LBM_FUNNEL_PATH ?? '/browser');
  /** @type {BrowserMode} */
  let browserMode = 'extension';
  if (env.LBM_BROWSER_MODE) {
    const rawMode = env.LBM_BROWSER_MODE.trim().toLowerCase();
    if (!VALID_BROWSER_MODES.has(rawMode)) {
      throw new Error(`Invalid LBM_BROWSER_MODE "${env.LBM_BROWSER_MODE}". Must be extension, isolated, or profile.`);
    }
    browserMode = /** @type {BrowserMode} */ (rawMode);
  }
  let profileDir = env.LBM_PROFILE_DIR || path.join(dataDir, 'chrome-profile');
  let headless = env.LBM_HEADLESS === '1' || env.LBM_HEADLESS === 'true';
  let sharedBrowserContext = env.LBM_SHARED_BROWSER_CONTEXT === '1' || env.LBM_SHARED_BROWSER_CONTEXT === 'true';
  let idleTimeoutMs = env.LBM_IDLE_TIMEOUT ? parseDurationMs(env.LBM_IDLE_TIMEOUT) : 30 * 60_000;
  let rateLimitMaxFailures = env.LBM_RATE_LIMIT_MAX ? Number(env.LBM_RATE_LIMIT_MAX) : 20;
  let rateLimitWindowMs = env.LBM_RATE_LIMIT_WINDOW ? parseDurationMs(env.LBM_RATE_LIMIT_WINDOW) : 60_000;
  let rateLimitLockoutMs = env.LBM_RATE_LIMIT_LOCKOUT ? parseDurationMs(env.LBM_RATE_LIMIT_LOCKOUT) : 5 * 60_000;
  let playwrightStartupTimeoutMs = env.LBM_STARTUP_TIMEOUT ? parseDurationMs(env.LBM_STARTUP_TIMEOUT) : 30_000;
  let tailscaleBin = env.LBM_TAILSCALE_BIN || 'tailscale';
  /** @type {string | null} */
  let playwrightCmd = env.LBM_PLAYWRIGHT_CMD || null;
  /** @type {string[]} */
  let playwrightExtraArgs = [];

  const passthroughIdx = argv.indexOf('--');
  const mainArgs = passthroughIdx === -1 ? argv : argv.slice(0, passthroughIdx);
  if (passthroughIdx !== -1) {
    playwrightExtraArgs = argv.slice(passthroughIdx + 1);
  }

  let idx = 0;
  if (mainArgs.length > 0 && !mainArgs[0].startsWith('-')) {
    const candidate = mainArgs[0];
    if (!VALID_COMMANDS.has(candidate)) {
      throw new Error(`Unknown command "${candidate}". Run with --help to view available commands.`);
    }
    command = /** @type {CliCommand} */ (candidate);
    idx = 1;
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
      case '--help':
        command = 'help';
        break;
      case '--no-funnel':
        funnelEnabled = false;
        break;
      case '--funnel':
        funnelEnabled = true;
        break;
      case '--funnel-port':
      case '--https': {
        const parsed = parsePort(nextValue(arg), arg);
        if (!VALID_FUNNEL_PORTS.has(parsed)) {
          throw new Error(`Invalid ${arg} "${parsed}". Tailscale Funnel only supports ports 443, 8443, or 10000.`);
        }
        funnelHttpsPort = /** @type {443 | 8443 | 10000} */ (parsed);
        break;
      }
      case '--funnel-path':
      case '--set-path':
        funnelPath = normalizeFunnelPath(nextValue(arg));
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
      case '--idle-timeout':
        idleTimeoutMs = parseDurationMs(nextValue(arg));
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
      case '--data-dir':
        dataDir = path.resolve(nextValue(arg));
        if (!customProfileDir) {
          profileDir = path.join(dataDir, 'chrome-profile');
        }
        break;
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

  const resolvedDataDir = path.resolve(dataDir);
  return {
    command,
    host: '127.0.0.1',
    playwrightPort,
    proxyPort,
    dashboardPort,
    funnelEnabled,
    funnelHttpsPort,
    funnelPath,
    browserMode,
    profileDir,
    headless,
    sharedBrowserContext,
    idleTimeoutMs,
    rateLimitMaxFailures,
    rateLimitWindowMs,
    rateLimitLockoutMs,
    playwrightStartupTimeoutMs,
    dataDir: resolvedDataDir,
    tokenFile: path.join(resolvedDataDir, 'token'),
    stateFile: path.join(resolvedDataDir, 'state.json'),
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
    'local-browser-mcp — Private Playwright MCP over Tailscale Funnel',
    '',
    'Usage:',
    '  local-browser-mcp [command] [options] [-- <extra @playwright/mcp args>]',
    '',
    'Commands:',
    '  start          Launch Playwright MCP, auth proxy, local dashboard, and Funnel (default)',
    '  status         Show live status from running dashboard or Tailscale Funnel',
    '  token          Print (or initialize) the persistent 256-bit secret token',
    '  rotate-token   Rotate the secret token and live-reload a running instance',
    '  stop           Gracefully stop the running orchestrator and remove our Funnel mount',
    '  help           Show this help message',
    '',
    'Options:',
    '  --no-funnel                Run locally without enabling Tailscale Funnel',
    '  --funnel-path <path>       Tailscale Funnel sub-path (default: /browser)',
    '  --funnel-port <port>       Tailscale Funnel HTTPS port: 443, 8443, or 10000 (default: 443)',
    '  --extension                Attach to existing Chrome/Edge via extension (default)',
    '  --isolated                 Use ephemeral clean browser profile',
    '  --profile [dir]            Use dedicated persistent profile (~/.local-browser-mcp/chrome-profile)',
    '  --headless                 Run browser headless (with --isolated or --profile)',
    '  --shared-browser-context   Reuse one browser context across HTTP clients',
    '  --idle-timeout <dur>       Auto-disable Funnel after idle duration (default: 30m, 0 disables)',
    '  --playwright-port <port>   Loopback port for Playwright MCP (default: 8931)',
    '  --proxy-port <port>        Loopback port for Auth Reverse Proxy (default: 8932)',
    '  --dashboard-port <port>    Loopback port for Local Audit Dashboard (default: 8933)',
    '  --rate-limit-max <n>       Failed auth attempts before IP lockout (default: 20)',
    '  --rate-limit-window <dur>  Sliding window for failed attempts (default: 60s)',
    '  --rate-limit-lockout <dur> Lockout duration after threshold (default: 5m)',
    '  --playwright-cmd <cmd>     Custom executable instead of npx @playwright/mcp@latest',
    '  --tailscale-bin <path>     Custom tailscale binary path',
  ].join('\n');
}
