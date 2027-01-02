// @ts-check
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { access, mkdir, readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { redactInlineCredentials } from '../shared/audit-log.js';
import { BrowserSessionRegistry } from './session-registry.js';
import { redactToken } from '../shared/keyring-store.js';
import { processRegistry } from '../shared/process-registry.js';
import { validateOutboundUrl } from '../shared/ssrf-guard.js';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';
import { startEgressProxy } from './egress-proxy.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

/** Official `@playwright/mcp` Chrome/Edge Bridge extension ID. */
export const PLAYWRIGHT_EXTENSION_ID = 'mmlmfjhmonkocbjadbfplnigmagldckm';

/**
 * @typedef {'stopped' | 'starting' | 'running' | 'restarting' | 'crashed'} PlaywrightStatus
 */

/**
 * @typedef {Object} PlaywrightLogLine
 * @property {string} timestamp
 * @property {'stdout' | 'stderr' | 'system'} stream
 * @property {string} text
 */

/**
 * @typedef {Object} PlaywrightManagerOptions
 * @property {number} port
 * @property {import('../shared/config.js').BrowserMode} browserMode
 * @property {import('../shared/config.js').BrowserEngine} [browserEngine]
 * @property {string | null} [cdpEndpoint]
 * @property {boolean} [allowRemoteCdp]
 * @property {string | null} [headlessCdpEndpoint]
 * @property {number} [maxSessions]
 * @property {boolean} [skipCdpPreflight]
 * @property {typeof preflightCdpEndpoint} [cdpPreflightFn]
 * @property {boolean} [blockInternalUrls]
 * @property {boolean} [adBlockOnExtension]
 * @property {string | null} [adBlockListPath]
 * @property {() => import('./egress-proxy.js').EgressRequestPolicy | null | undefined} [getPolicy]
 * @property {'standard' | 'reduced-fingerprint'} [stealthPreset]
 * @property {string | null} [storageStatePath]
 * @property {string} profileDir
 * @property {boolean} headless
 * @property {boolean} sharedBrowserContext
 * @property {number} startupTimeoutMs
 * @property {string | null} playwrightCmd
 * @property {string[]} playwrightExtraArgs
 * @property {boolean} [playwrightIgnoreRoots]
 * @property {number} [playwrightNavigationTimeoutMs]
 * @property {number} [playwrightActionTimeoutMs]
 * @property {number} [playwrightSettleTimeoutMs]
 * @property {string} [playwrightCaps]
 * @property {string} [playwrightViewportSize]
 * @property {'error' | 'warning' | 'info' | 'debug'} [playwrightConsoleLevel]
 * @property {string} [playwrightRedactUrlParams]
 * @property {boolean} [playwrightBlockServiceWorkers]
 * @property {boolean} [playwrightBackground]
 * @property {boolean} [playwrightNoTabGroup]
 * @property {string} [playwrightExtensionToken]
 * @property {string} [playwrightOutputDir]
 * @property {boolean} [autoRestart]
 * @property {number} [crashBackoffBaseMs]
 * @property {() => string} [getActiveToken]
 * @property {() => Promise<boolean>} [detectExtensionFn]
 */

/**
 * Determines whether the managed loopback egress proxy should be attached for a browser mode.
 * Bridge-attached personal Chrome tabs (`extension`) and external `cdp` endpoints remain
 * untouched unless `options.adBlockOnExtension` is explicitly opted in for `extension` mode.
 *
 * @param {string} browserMode
 * @param {Pick<PlaywrightManagerOptions, 'blockInternalUrls' | 'adBlockOnExtension'>} options
 * @param {import('./egress-proxy.js').EgressRequestPolicy | null | undefined} [policy]
 * @returns {boolean}
 */
export function shouldStartEgressProxy(browserMode, options, policy = null) {
  if (browserMode === 'cdp') return false;
  const wantsProxy = Boolean(
    options.blockInternalUrls || policy?.blockAdsAndTrackers || policy?.blockHeavyResourcesInTextMode
  );
  if (!wantsProxy) return false;
  if (browserMode === 'extension') {
    return Boolean(
      options.adBlockOnExtension && (policy?.blockAdsAndTrackers || policy?.blockHeavyResourcesInTextMode)
    );
  }
  return true;
}

/**
 * Quotes a single Windows cmd.exe argument safely and rejects control characters.
 *
 * @param {string} arg
 * @returns {string}
 */
export function quoteWindowsCmdArg(arg) {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('Playwright CLI arguments must not contain newline or NUL characters.');
  }
  if (/["&|<>^!]/.test(arg)) {
    throw new Error('Playwright CLI arguments must not contain Windows cmd.exe metacharacters (" & | < > ^ !).');
  }
  if (/^[A-Za-z0-9_./:@=-]+$/.test(arg)) {
    return arg;
  }
  const escaped = arg.replace(/(\\+)$/, '$1$1').replace(/%/g, '%%');
  return `"${escaped}"`;
}

/**
 * Returns standard Chrome and Edge `User Data` directories for the current OS.
 *
 * @param {NodeJS.Platform} [platform]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [homeDir]
 * @returns {string[]}
 */
export function getDefaultBrowserUserDataDirs(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    return [
      path.join(localAppData, 'Google', 'Chrome', 'User Data'),
      path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
    ];
  }
  if (platform === 'darwin') {
    return [
      path.join(homeDir, 'Library', 'Application Support', 'Google', 'Chrome'),
      path.join(homeDir, 'Library', 'Application Support', 'Microsoft Edge'),
    ];
  }
  return [path.join(homeDir, '.config', 'google-chrome'), path.join(homeDir, '.config', 'microsoft-edge')];
}

/**
 * Checks whether a filesystem path exists.
 *
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether the Playwright MCP Bridge extension is installed in a specific browser profile directory.
 *
 * @param {string} profileDir
 * @returns {Promise<boolean>}
 */
async function isExtensionInProfileDir(profileDir) {
  let explicitlyDisabled = false;
  for (const prefsFile of ['Preferences', 'Secure Preferences']) {
    try {
      const raw = await readFile(path.join(profileDir, prefsFile), 'utf8');
      const parsed = JSON.parse(raw);
      const record = parsed?.extensions?.settings?.[PLAYWRIGHT_EXTENSION_ID];
      if (record && typeof record === 'object' && Object.keys(record).length > 0) {
        if (typeof record.state === 'number' && record.state === 0) {
          explicitlyDisabled = true;
          continue;
        }
        return true;
      }
    } catch {
      // Ignore missing or unreadable profile preferences.
    }
  }
  if (explicitlyDisabled) {
    return false;
  }
  if (await pathExists(path.join(profileDir, 'Extensions', PLAYWRIGHT_EXTENSION_ID))) {
    return true;
  }
  return false;
}

/**
 * Detects whether the Playwright MCP Bridge Chrome/Edge extension is installed in any local browser profile.
 *
 * @param {string[]} [userDataDirs]
 * @returns {Promise<boolean>}
 */
export async function isPlaywrightExtensionInstalled(userDataDirs = getDefaultBrowserUserDataDirs()) {
  for (const userDataDir of userDataDirs) {
    if (!(await pathExists(userDataDir))) continue;
    /** @type {Set<string>} */
    const profileNames = new Set(['Default']);
    try {
      const localStateRaw = await readFile(path.join(userDataDir, 'Local State'), 'utf8');
      const localState = JSON.parse(localStateRaw);
      const infoCache = localState?.profile?.info_cache;
      if (infoCache && typeof infoCache === 'object') {
        for (const name of Object.keys(infoCache)) {
          if (name) profileNames.add(name);
        }
      }
    } catch {
      // Ignore missing Local State.
    }
    try {
      const entries = await readdir(userDataDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && /^Profile \d+$/i.test(entry.name)) {
          profileNames.add(entry.name);
        }
      }
    } catch {
      // Ignore directory read failure.
    }
    for (const profileName of profileNames) {
      if (await isExtensionInProfileDir(path.join(userDataDir, profileName))) {
        return true;
      }
    }
  }
  return false;
}

const PLAYWRIGHT_SENSITIVE_ENV_RE =
  /^(?:LOCAL_MCP_|LMCP_|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GITHUB_TOKEN|GH_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)/i;

/**
 * Builds the child process environment for `@playwright/mcp` when `PLAYWRIGHT_MCP_EXTENSION_TOKEN`
 * needs to be injected or explicitly cleared from an inherited shell environment.
 *
 * @param {string | undefined} extensionToken
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv | undefined}
 */
export function buildPlaywrightEnv(extensionToken, baseEnv = process.env) {
  const trimmed = typeof extensionToken === 'string' ? extensionToken.trim() : '';
  const extra = /** @type {Record<string, string | undefined>} */ ({});
  // Preserve Playwright-specific non-secret config vars when present
  for (const [k, v] of Object.entries(baseEnv ?? {})) {
    if (v === undefined) continue;
    if (
      (k.startsWith('PLAYWRIGHT_') && k !== 'PLAYWRIGHT_MCP_EXTENSION_TOKEN' && !PLAYWRIGHT_SENSITIVE_ENV_RE.test(k)) ||
      k === 'CHROME_PATH'
    ) {
      extra[k] = v;
    }
  }
  if (trimmed) {
    extra.PLAYWRIGHT_MCP_EXTENSION_TOKEN = trimmed;
  } else {
    extra.PLAYWRIGHT_MCP_EXTENSION_TOKEN = undefined;
  }
  return buildMinimalSubprocessEnv(extra, baseEnv);
}

/**
 * Locates the locally installed `@playwright/mcp` CLI script (`cli.js`) for instant offline startup.
 *
 * @returns {string | null}
 */
export function resolveLocalPlaywrightMcpBin() {
  try {
    const pkgJsonPath = require.resolve('@playwright/mcp/package.json');
    const pkgDir = path.dirname(pkgJsonPath);
    const pkg = /** @type {{ bin?: string | Record<string, string> }} */ (
      JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    );
    const binRel = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.['playwright-mcp'] ?? 'cli.js');
    const absBin = path.resolve(pkgDir, binRel);
    return existsSync(absBin) ? absBin : null;
  } catch {
    return null;
  }
}

/**
 * Locates npm's `npx-cli.js` beside the running Node.js binary so Windows can spawn Node directly
 * (`shell: false`) without invoking `cmd.exe`.
 *
 * @param {string} [execPath]
 * @returns {string | null}
 */
export function resolveNpxCliScript(execPath = process.execPath) {
  const candidate = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return existsSync(candidate) ? candidate : null;
}

/**
 * Supported Playwright browser engines for `@playwright/mcp --browser`.
 */
const VALID_ENGINES = new Set(['chrome', 'chromium', 'msedge', 'firefox', 'webkit']);

/**
 * Derives runtime capabilities for the selected browser engine and mode.
 *
 * @param {import('../shared/config.js').BrowserEngine | string | undefined} engine
 * @param {import('../shared/config.js').BrowserMode | string | undefined} [mode]
 * @returns {{ supportsExtension: boolean, supportsPdf: boolean }}
 */
export function getBrowserCapabilities(engine, mode = 'profile') {
  const eng = typeof engine === 'string' && engine ? engine.toLowerCase() : 'chrome';
  const isChromium = eng === 'chrome' || eng === 'chromium' || eng === 'msedge';
  const supportsExtension = (eng === 'chrome' || eng === 'msedge') && mode !== 'cdp';
  const supportsPdf = isChromium;
  return { supportsExtension, supportsPdf };
}

/**
 * Validates a Chrome DevTools Protocol (CDP) endpoint URL.
 * Allows only `http:`, `https:`, `ws:`, and `wss:` schemes without embedded credentials,
 * whitespace, control characters, or Windows `cmd.exe` metacharacters.
 * Restricts hosts to loopback unless `allowRemoteCdp` is explicitly enabled.
 *
 * @param {unknown} rawUrl
 * @param {{ allowRemoteCdp?: boolean }} [options]
 * @returns {string}
 */
export function validateCdpEndpoint(rawUrl, options = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('CDP mode requires a non-empty cdpEndpoint URL (e.g. http://127.0.0.1:9222).');
  }
  if (/[\s\x00-\x1f\x7f]/.test(rawUrl)) {
    throw new Error('Invalid cdpEndpoint: must not contain whitespace or control characters.');
  }
  const trimmed = rawUrl.trim();
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Invalid cdpEndpoint: must not contain whitespace or control characters.');
  }
  if (/[&|<>^%!"'`]/.test(trimmed)) {
    throw new Error('Invalid cdpEndpoint: must not contain shell metacharacters.');
  }
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid cdpEndpoint URL: "${trimmed}".`);
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error(`Invalid cdpEndpoint scheme "${parsed.protocol}". Allowed: http:, https:, ws:, wss:.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid cdpEndpoint: embedded credentials (user:pass@) are forbidden.');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!isLoopback && !options.allowRemoteCdp) {
    throw new Error(
      `Remote cdpEndpoint host "${parsed.hostname}" is blocked. Only loopback hosts are allowed unless allowRemoteCdp is enabled.`
    );
  }
  return trimmed;
}

/**
 * Strictly validates an opt-in external headless CDP endpoint as loopback-only
 * (`127.0.0.1`, `localhost`, `::1`, `[::1]`, or a local Unix domain socket `unix://` / `ws+unix://`).
 * Never permits remote hosts regardless of `allowRemoteCdp`.
 *
 * @param {unknown} rawUrl
 * @returns {string}
 */
/**
 * Strictly validates an opt-in external headless CDP endpoint as loopback-only
 * (`127.0.0.1`, `localhost`, `::1`, or `[::1]`). Unix socket endpoints (`unix://`, `ws+unix://`) are rejected.
 *
 * @param {unknown} rawUrl
 * @param {{ allowedUnixDirs?: string[] }} [_options]
 * @returns {string}
 */
export function validateHeadlessCdpEndpoint(rawUrl, _options = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('headlessCdpEndpoint must be a non-empty loopback URL.');
  }
  const trimmed = rawUrl.trim();
  if (/^((?:ws\+)?unix):\/\//i.test(trimmed)) {
    throw new Error(
      'Invalid headlessCdpEndpoint: Unix socket endpoints (unix://, ws+unix://) are not supported. Use a loopback http:// or ws:// URL.'
    );
  }
  return validateCdpEndpoint(trimmed, { allowRemoteCdp: false });
}

/**
 * Checks whether a resolved IP literal is strictly loopback (`127.0.0.0/8`, `::1`, or `::ffff:127.x.x.x`).
 * @param {string} addr
 * @returns {boolean}
 */
function isLoopbackIpAddress(addr) {
  const clean = String(addr || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (clean === '::1') return true;
  if (clean.startsWith('::ffff:')) {
    const v4 = clean.slice('::ffff:'.length);
    return /^127\./.test(v4);
  }
  return net.isIPv4(clean) && /^127\./.test(clean);
}

/**
 * Async CDP endpoint validator that verifies `'localhost'` via DNS resolves exclusively to loopback IPs
 * (preventing `/etc/hosts` or DNS-hijack redirects when `allowRemoteCdp` is false).
 *
 * @param {string} rawUrl
 * @param {{ allowRemoteCdp?: boolean }} [options]
 * @param {(hostname: string, opts: { all: true }) => Promise<Array<{ address: string, family: number }>>} [lookupFn]
 * @returns {Promise<string>}
 */
export async function validateCdpEndpointAsync(rawUrl, options = {}, lookupFn = dns.lookup) {
  const validated = validateCdpEndpoint(rawUrl, options);
  const parsed = new URL(validated);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' && !options.allowRemoteCdp) {
    let records;
    try {
      records = await lookupFn(host, { all: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`CDP endpoint host "localhost" failed DNS verification: ${msg}`);
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error('CDP endpoint host "localhost" returned no DNS records.');
    }
    for (const rec of records) {
      if (!isLoopbackIpAddress(rec.address)) {
        throw new Error(
          `CDP endpoint host "localhost" resolved to non-loopback IP "${rec.address}" while allowRemoteCdp is disabled.`
        );
      }
    }
  }
  return validated;
}

/**
 * Redacts userinfo and query-string tokens from a CDP URL or `webSocketDebuggerUrl`.
 * @param {string} rawUrl
 * @returns {string}
 */
function sanitizeCdpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    return parsed.toString();
  } catch {
    return redactInlineCredentials(String(rawUrl || ''));
  }
}

/**
 * Preflights a CDP endpoint via `/json/version` with a short timeout (default 2,500 ms),
 * returning redacted debugger metadata or throwing actionable diagnostics on failure.
 *
 * @param {string} rawUrl
 * @param {{ allowRemoteCdp?: boolean, timeoutMs?: number, fetchFn?: typeof fetch, lookupFn?: (hostname: string, opts: { all: true }) => Promise<Array<{ address: string, family: number }>> }} [options]
 * @returns {Promise<{ ok: true, browser: string | null, protocolVersion: string | null, webSocketDebuggerUrl: string | null }>}
 */
export async function preflightCdpEndpoint(rawUrl, options = {}) {
  const validated = await validateCdpEndpointAsync(
    rawUrl,
    { allowRemoteCdp: options.allowRemoteCdp },
    options.lookupFn
  );
  const parsed = new URL(validated);
  const scheme = parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'https:' : 'http:';
  const versionUrl = `${scheme}//${parsed.host}/json/version`;
  const timeoutMs = options.timeoutMs ?? 2_500;
  const doFetch = options.fetchFn ?? fetch;

  let res;
  try {
    res = await doFetch(versionUrl, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const msg = redactInlineCredentials(err instanceof Error ? err.message : String(err));
    throw new Error(
      `CDP preflight failed for ${sanitizeCdpUrl(versionUrl)} (timeout ${timeoutMs}ms): ${msg}. Ensure Chrome is running with --remote-debugging-port.`
    );
  }
  if (!res.ok) {
    throw new Error(
      `CDP preflight returned HTTP ${res.status} for ${sanitizeCdpUrl(versionUrl)}. Ensure Chrome remote debugging is enabled on that port.`
    );
  }
  /** @type {Record<string, unknown>} */
  const data = /** @type {Record<string, unknown>} */ (await res.json().catch(() => ({})));
  return {
    ok: true,
    browser: typeof data.Browser === 'string' ? data.Browser : null,
    protocolVersion: typeof data['Protocol-Version'] === 'string' ? data['Protocol-Version'] : null,
    webSocketDebuggerUrl:
      typeof data.webSocketDebuggerUrl === 'string' ? sanitizeCdpUrl(data.webSocketDebuggerUrl) : null,
  };
}

/**
 * Returns a copyable Chrome 136+ launch command configured for safe CDP debugging.
 *
 * @param {string} [dataDir]
 * @returns {string}
 */
export function getChrome136CdpLaunchHint(dataDir) {
  const base = dataDir || getDefaultDataDir();
  const cdpDir = path.join(base, 'chrome-cdp-profile');
  if (process.platform === 'win32') {
    return `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9222 --user-data-dir="${cdpDir}"`;
  }
  if (process.platform === 'darwin') {
    return `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9222 --user-data-dir="${cdpDir}"`;
  }
  return `google-chrome --remote-debugging-port=9222 --user-data-dir="${cdpDir}"`;
}

/**
 * Launches a local installed Chrome/Edge browser detached with `--remote-debugging-port`
 * and a dedicated Chrome 136+-compatible `--user-data-dir` (`~/.local-mcp/chrome-cdp-profile`).
 * Loopback-only: never kills or registers the external browser PID in `processRegistry`.
 *
 * @param {{ dataDir?: string, port?: number, binaryPath?: string, spawnFn?: typeof spawn }} [options]
 * @returns {{ launched: boolean, pid: number | null, endpoint: string, command: string, userDataDir: string, warning?: string }}
 */
export function launchLocalChromeForCdp(options = {}) {
  const port = options.port ?? 9222;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid CDP port "${port}". Must be an integer between 1 and 65535.`);
  }
  const baseDir = options.dataDir || getDefaultDataDir();
  const userDataDir = path.join(baseDir, 'chrome-cdp-profile');
  const endpoint = `http://127.0.0.1:${port}`;
  const candidates = options.binaryPath
    ? [options.binaryPath]
    : process.platform === 'win32'
      ? [
          path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(
            process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
            'Google',
            'Chrome',
            'Application',
            'chrome.exe'
          ),
          path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(
            process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
            'Microsoft',
            'Edge',
            'Application',
            'msedge.exe'
          ),
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];

  const found = candidates.find((c) => Boolean(c) && existsSync(c)) ?? null;
  const launchArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  const command = found
    ? `"${found}" ${launchArgs.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`
    : getChrome136CdpLaunchHint(baseDir);

  if (!found && !options.spawnFn) {
    return {
      launched: false,
      pid: null,
      endpoint,
      command,
      userDataDir,
      warning: 'No local Chrome/Edge binary found; launch manually using the command above.',
    };
  }

  const doSpawn = options.spawnFn ?? spawn;
  const child = doSpawn(found || 'google-chrome', launchArgs, {
    detached: true,
    stdio: 'ignore',
    env: buildPlaywrightEnv(undefined),
  });
  if (typeof child.on === 'function') {
    child.on('error', () => {});
  }
  if (typeof child.unref === 'function') {
    child.unref();
  }
  return {
    launched: true,
    pid: child.pid ?? null,
    endpoint,
    command,
    userDataDir,
  };
}

/**
 * Builds validated CLI arguments for `@playwright/mcp`.
 * Always binds strictly to `127.0.0.1` and blocks unsafe host/allowed-hosts overrides.
 *
 * @param {Pick<PlaywrightManagerOptions, 'port' | 'browserMode' | 'browserEngine' | 'cdpEndpoint' | 'allowRemoteCdp' | 'stealthPreset' | 'storageStatePath' | 'profileDir' | 'headless' | 'sharedBrowserContext' | 'playwrightExtraArgs' | 'playwrightIgnoreRoots' | 'playwrightNavigationTimeoutMs' | 'playwrightActionTimeoutMs' | 'playwrightSettleTimeoutMs' | 'playwrightCaps' | 'playwrightViewportSize' | 'playwrightConsoleLevel' | 'playwrightRedactUrlParams' | 'playwrightBlockServiceWorkers' | 'playwrightBackground' | 'playwrightNoTabGroup' | 'playwrightOutputDir'>} options
 * @returns {string[]}
 */
export function buildPlaywrightArgs(options) {
  /** @type {string[]} */
  const args = ['--port', String(options.port), '--host', '127.0.0.1'];
  const extraSet = new Set(options.playwrightExtraArgs.map((t) => t.split('=')[0]));

  const engine =
    typeof options.browserEngine === 'string' && options.browserEngine.trim()
      ? options.browserEngine.trim().toLowerCase()
      : 'chrome';
  if (!VALID_ENGINES.has(engine)) {
    throw new Error(
      `Invalid browserEngine "${options.browserEngine}". Must be chrome, chromium, msedge, firefox, or webkit.`
    );
  }

  const isCdp = options.browserMode === 'cdp';
  if (isCdp) {
    const validatedCdp = validateCdpEndpoint(options.cdpEndpoint, {
      allowRemoteCdp: Boolean(options.allowRemoteCdp),
    });
    args.push('--cdp-endpoint', validatedCdp);
  } else {
    if (engine !== 'chrome' && !extraSet.has('--browser')) {
      args.push('--browser', engine);
    }
    if (options.browserMode === 'extension') {
      args.push('--extension');
    } else if (options.browserMode === 'isolated') {
      args.push('--isolated');
    } else {
      args.push('--user-data-dir', options.profileDir);
    }

    if (options.headless) {
      args.push('--headless');
    }
    if (options.sharedBrowserContext || options.browserMode === 'profile') {
      args.push('--shared-browser-context');
    }
    if (options.storageStatePath && !extraSet.has('--storage-state')) {
      args.push('--storage-state', options.storageStatePath);
    }
    const isChromiumEngine = engine === 'chrome' || engine === 'chromium' || engine === 'msedge';
    if (
      options.stealthPreset === 'reduced-fingerprint' &&
      isChromiumEngine &&
      !extraSet.has('--disable-blink-features')
    ) {
      args.push('--disable-blink-features=AutomationControlled');
    }
  }
  if (options.playwrightIgnoreRoots && !extraSet.has('--ignore-roots')) {
    args.push('--ignore-roots');
  }
  if (options.playwrightOutputDir && !extraSet.has('--output-dir')) {
    args.push('--output-dir', options.playwrightOutputDir);
  }
  if (typeof options.playwrightNavigationTimeoutMs === 'number' && !extraSet.has('--timeout-navigation')) {
    args.push('--timeout-navigation', String(options.playwrightNavigationTimeoutMs));
  }
  if (typeof options.playwrightActionTimeoutMs === 'number' && !extraSet.has('--timeout-action')) {
    args.push('--timeout-action', String(options.playwrightActionTimeoutMs));
  }
  if (typeof options.playwrightSettleTimeoutMs === 'number' && !extraSet.has('--timeout-settle')) {
    args.push('--timeout-settle', String(options.playwrightSettleTimeoutMs));
  }
  if (options.playwrightCaps && !extraSet.has('--caps')) {
    args.push('--caps', options.playwrightCaps);
  }
  if (
    options.playwrightViewportSize &&
    options.browserMode !== 'extension' &&
    options.browserMode !== 'cdp' &&
    !extraSet.has('--viewport-size')
  ) {
    args.push('--viewport-size', options.playwrightViewportSize);
  }
  if (options.playwrightConsoleLevel && !extraSet.has('--console-level')) {
    args.push('--console-level', options.playwrightConsoleLevel);
  }
  if (options.playwrightRedactUrlParams && !extraSet.has('--redact-url-params')) {
    args.push('--redact-url-params', options.playwrightRedactUrlParams);
  }
  if (options.playwrightBlockServiceWorkers && !extraSet.has('--block-service-workers')) {
    args.push('--block-service-workers');
  }
  if (options.browserMode === 'extension') {
    if (options.playwrightBackground && !extraSet.has('--background')) {
      args.push('--background');
    }
    if (options.playwrightNoTabGroup && !extraSet.has('--no-tab-group')) {
      args.push('--no-tab-group');
    }
  }

  const BLOCKED_EXTRA_FLAGS = new Set([
    '--host',
    '--port',
    '--cdp-endpoint',
    '--user-data-dir',
    '--storage-state',
    '--output-dir',
    '--executable-path',
    '--browser',
    '--init-script',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--proxy-server',
    '--allowed-origins',
  ]);
  for (let i = 0; i < options.playwrightExtraArgs.length; i++) {
    const token = options.playwrightExtraArgs[i];
    if (/[\r\n\0]/.test(token)) {
      throw new Error('Extra Playwright arguments must not contain newline or NUL characters.');
    }
    const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (BLOCKED_EXTRA_FLAGS.has(flagName)) {
      if (flagName === '--host') {
        throw new Error('Overriding --host in extra Playwright args is forbidden; loopback 127.0.0.1 is mandatory.');
      }
      if (flagName === '--port') {
        throw new Error('Overriding --port in extra Playwright args is forbidden; managed port is mandatory.');
      }
      if (flagName === '--cdp-endpoint') {
        throw new Error(
          'Overriding --cdp-endpoint in extra Playwright args is forbidden; use the managed CDP setting.'
        );
      }
      throw new Error(`Passing ${flagName} in extra Playwright args is forbidden for security confinement.`);
    }
    if (token === '--allowed-hosts') {
      const nextVal = options.playwrightExtraArgs[i + 1];
      if (nextVal === undefined || !nextVal.trim() || nextVal.startsWith('-')) {
        throw new Error('Passing --allowed-hosts without a valid value is forbidden.');
      }
      const hosts = nextVal.split(',').map((h) => h.trim());
      if (hosts.includes('*')) {
        throw new Error('Passing --allowed-hosts "*" is forbidden; the reverse proxy rewrites Host safely.');
      }
    } else if (token.startsWith('--allowed-hosts=')) {
      const hosts = token
        .slice('--allowed-hosts='.length)
        .split(',')
        .map((h) => h.trim());
      if (hosts.includes('*')) {
        throw new Error('Passing --allowed-hosts "*" is forbidden; the reverse proxy rewrites Host safely.');
      }
    }
    args.push(token);
  }

  return args;
}

/**
 * Checks whether a loopback TCP port is already accepting connections.
 *
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function isLoopbackPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    /** @param {boolean} result */
    const finish = (result) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(300);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * Polls `127.0.0.1:<port>` until a TCP connection succeeds, the process exits/aborts, or timeout expires.
 *
 * @param {number} port
 * @param {number} timeoutMs
 * @param {() => 'exited' | 'aborted' | null} getAbortReason
 * @returns {Promise<void>}
 */
function waitForLoopbackPort(port, timeoutMs, getAbortReason) {
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve, reject) => {
    /** @type {ReturnType<typeof setTimeout> | null} */
    let retryTimer = null;
    let finished = false;

    /**
     * @param {Error | null} [err]
     */
    const finish = (err = null) => {
      if (finished) return;
      finished = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (err) reject(err);
      else resolve(undefined);
    };

    const attempt = () => {
      if (finished) return;
      const abortReason = getAbortReason();
      if (abortReason === 'aborted') {
        finish(new Error('Playwright startup aborted due to stop request.'));
        return;
      }
      if (abortReason === 'exited') {
        finish(new Error('Playwright MCP process exited before listening on loopback port.'));
        return;
      }
      if (Date.now() > deadline) {
        finish(new Error(`Timed out after ${timeoutMs}ms waiting for Playwright MCP on 127.0.0.1:${port}.`));
        return;
      }

      const socket = net.createConnection({ host: '127.0.0.1', port });
      let settled = false;
      socket.setTimeout(500);
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        socket.end();
        if (getAbortReason() === 'aborted') {
          finish(new Error('Playwright startup aborted due to stop request.'));
          return;
        }
        finish(null);
      });
      const retry = () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        const retryAbortReason = getAbortReason();
        if (retryAbortReason === 'aborted') {
          finish(new Error('Playwright startup aborted due to stop request.'));
          return;
        }
        if (retryAbortReason === 'exited') {
          finish(new Error('Playwright MCP process exited before listening on loopback port.'));
          return;
        }
        retryTimer = setTimeout(() => {
          retryTimer = null;
          attempt();
        }, 50);
      };
      socket.once('timeout', retry);
      socket.once('error', retry);
    };

    attempt();
  });
}

/**
 * Manages the local `@playwright/mcp` child process bound strictly to `127.0.0.1`,
 * with instant local-binary launch and exponential-backoff crash auto-restart.
 */
export class PlaywrightManager extends EventEmitter {
  /**
   * @param {PlaywrightManagerOptions} options
   */
  constructor(options) {
    super();
    this.options = options;
    this.autoRestart = options.autoRestart ?? true;
    this._crashBackoffBaseMs = options.crashBackoffBaseMs ?? 1000;
    this._getActiveToken = options.getActiveToken ?? (() => '');
    this._detectExtension = options.detectExtensionFn ?? (() => isPlaywrightExtensionInstalled());
    /** @type {import('../shared/config.js').BrowserMode} */
    this._effectiveBrowserMode = options.browserMode;
    /** @type {import('../shared/config.js').BrowserEngine} */
    this._runningEngine = options.browserEngine ?? 'chrome';
    /** @type {import('../shared/config.js').BrowserMode} */
    this._runningMode = options.browserMode;
    /** @type {import('../shared/config.js').BrowserMode} */
    this._requestedMode = options.browserMode;
    /** @type {{ url: string, port: number, getStats: () => import('./egress-proxy.js').EgressBlockedStats, resetStats: () => void, close: () => Promise<void> } | null} */
    this._egressProxy = null;
    /** @type {import('node:child_process').ChildProcess | null} */
    this._child = null;
    /** @type {PlaywrightStatus} */
    this._status = 'stopped';
    /** @type {string | null} */
    this._lastError = null;
    /** @type {number | null} */
    this._exitCode = null;
    /** @type {PlaywrightLogLine[]} */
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
    /** @type {Promise<void>} */
    this._lifecycleLock = Promise.resolve();
    this.sessionRegistry = new BrowserSessionRegistry({
      ...(typeof options.maxSessions === 'number' ? { maxSessions: options.maxSessions } : {}),
    });
    this._textModeDepth = 0;
    this._headlessCdpEndpoint = options.headlessCdpEndpoint
      ? validateHeadlessCdpEndpoint(options.headlessCdpEndpoint)
      : null;
  }

  /**
   * Returns whether any text-only extraction run is currently active for `blockHeavyResourcesInTextMode`.
   *
   * @returns {boolean}
   */
  isTextModeActive() {
    return this._textModeDepth > 0;
  }

  /**
   * Executes an async operation with text-only egress resource filtering active.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async withTextMode(fn) {
    this._textModeDepth += 1;
    try {
      return await fn();
    } finally {
      this._textModeDepth = Math.max(0, this._textModeDepth - 1);
    }
  }

  /**
   * Evaluates an extraction expression against the configured loopback-only `headlessCdpEndpoint`
   * via native CDP HTTP (`/json/version` / `/json/new`) + WebSocket (`Page.navigate` + `Runtime.evaluate`).
   *
   * @param {{ url?: string | null, expression: string, timeoutMs?: number }} opts
   * @returns {Promise<string>}
   */
  async executeHeadlessCdpExtract(opts) {
    const endpoint = this._headlessCdpEndpoint;
    if (!endpoint) {
      throw new Error('External headless CDP tier is not configured.');
    }
    const timeoutMs =
      typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) ? Math.max(1000, opts.timeoutMs) : 15_000;
    const deadline = Date.now() + timeoutMs;
    const remainingMs = () => Math.max(250, deadline - Date.now());
    const blockInternal = this.options.blockInternalUrls !== false;

    const httpBase = endpoint
      .replace(/^ws(s?):\/\//i, 'http$1://')
      .replace(/\/devtools\/.*$/i, '')
      .replace(/\/$/, '');
    let wsUrl = /^wss?:\/\//i.test(endpoint) ? endpoint : null;
    /** @type {string | null} */
    let createdTargetId = null;
    /** @type {WebSocket | null} */
    let ws = null;

    if (opts.url) {
      let parsedTarget;
      try {
        parsedTarget = new URL(opts.url);
      } catch {
        throw new Error(`Invalid headless CDP target URL: "${opts.url}".`);
      }
      if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
        throw new Error(
          `Headless CDP target URL scheme "${parsedTarget.protocol}" is blocked. Only http: and https: are allowed.`
        );
      }
      const check = await validateOutboundUrl(opts.url, {
        allowPrivate: !blockInternal,
        blockMetadataIps: true,
      });
      if (!check.ok) {
        throw new Error(`Headless CDP target URL blocked by SSRF guard: ${check.reason}`);
      }
    }

    const closeCreatedTab = async () => {
      if (!createdTargetId) return;
      const targetToClose = createdTargetId;
      createdTargetId = null;
      await fetch(`${httpBase}/json/close/${encodeURIComponent(targetToClose)}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(3000),
      }).catch(() => {});
    };

    try {
      if (!wsUrl || !wsUrl.includes('/devtools/page/')) {
        // When SSRF blocking is active, open about:blank first so CDP Fetch interception
        // is enabled before navigating to the target URL (prevents 3xx redirect pivots).
        const createUrl = opts.url && !blockInternal ? encodeURIComponent(opts.url) : 'about:blank';
        let newRes = await fetch(`${httpBase}/json/new?${createUrl}`, {
          method: 'PUT',
          redirect: 'manual',
          signal: AbortSignal.timeout(remainingMs()),
        });
        if (newRes.status === 405 && Date.now() < deadline) {
          newRes = await fetch(`${httpBase}/json/new?${createUrl}`, {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(remainingMs()),
          });
        }
        if (newRes.status >= 300 && newRes.status < 400) {
          throw new Error(`Headless CDP /json/new returned unexpected redirect HTTP ${newRes.status}.`);
        }
        if (!newRes.ok) {
          throw new Error(`Headless CDP /json/new failed with HTTP ${newRes.status}.`);
        }
        const rawBody = await newRes.text();
        /** @type {{ id?: string, webSocketDebuggerUrl?: string }} */
        let targetInfo;
        try {
          targetInfo = /** @type {{ id?: string, webSocketDebuggerUrl?: string }} */ (JSON.parse(rawBody));
        } catch (err) {
          const idMatch = /"id"\s*:\s*"([^"]+)"/.exec(rawBody);
          if (idMatch?.[1]) createdTargetId = idMatch[1];
          throw new Error(
            `Headless CDP /json/new returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        if (targetInfo.id) createdTargetId = targetInfo.id;
        if (targetInfo.webSocketDebuggerUrl) {
          wsUrl = validateHeadlessCdpEndpoint(targetInfo.webSocketDebuggerUrl);
        }
      }
      if (!wsUrl) {
        throw new Error('Headless CDP endpoint did not return a valid WebSocket debugger URL.');
      }

      const activeWs = new WebSocket(wsUrl);
      ws = activeWs;
      let nextId = 1;
      /** @type {Map<number, { resolve: (v: Record<string, unknown>) => void, reject: (e: Error) => void }>} */
      const pending = new Map();
      /** @param {Error} err */
      const failAllPending = (err) => {
        for (const [id, waiter] of pending.entries()) {
          pending.delete(id);
          waiter.reject(err);
        }
      };
      const sendCmd = (/** @type {string} */ method, /** @type {Record<string, unknown>} */ params = {}) =>
        new Promise((resolve, reject) => {
          if (activeWs.readyState !== WebSocket.OPEN) {
            reject(
              new Error(`Headless CDP WebSocket is not open (state=${activeWs.readyState}) while sending ${method}.`)
            );
            return;
          }
          const id = nextId++;
          const waitMs = remainingMs();
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`Headless CDP ${method} timed out after ${waitMs}ms.`));
          }, waitMs);
          pending.set(id, {
            resolve: (val) => {
              clearTimeout(timer);
              resolve(val);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          try {
            activeWs.send(JSON.stringify({ id, method, params }));
          } catch (err) {
            const waiter = pending.get(id);
            pending.delete(id);
            waiter?.reject(err instanceof Error ? err : new Error(String(err)));
          }
        });

      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Headless CDP WebSocket connect timed out.')), remainingMs());
        activeWs.addEventListener('open', () => {
          clearTimeout(t);
          resolve(undefined);
        });
        activeWs.addEventListener('error', () => {
          clearTimeout(t);
          reject(new Error('Headless CDP WebSocket connection failed.'));
        });
      });
      activeWs.addEventListener('close', () => {
        failAllPending(new Error('Headless CDP WebSocket closed before command completed.'));
      });
      activeWs.addEventListener('error', () => {
        failAllPending(new Error('Headless CDP WebSocket errored before command completed.'));
      });
      activeWs.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (blockInternal && msg.method === 'Fetch.requestPaused' && msg.params?.requestId) {
            const reqId = String(msg.params.requestId);
            const reqUrl = String(msg.params.request?.url || '');
            void (async () => {
              try {
                if (reqUrl === 'about:blank') {
                  await sendCmd('Fetch.continueRequest', { requestId: reqId });
                  return;
                }
                const allowed = await validateOutboundUrl(reqUrl, {
                  allowPrivate: false,
                  blockMetadataIps: true,
                });
                if (allowed.ok) {
                  await sendCmd('Fetch.continueRequest', { requestId: reqId });
                } else {
                  await sendCmd('Fetch.failRequest', { requestId: reqId, errorReason: 'BlockedByClient' });
                }
              } catch {
                await sendCmd('Fetch.failRequest', { requestId: reqId, errorReason: 'Failed' }).catch(() => {});
              }
            })();
            return;
          }
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const waiter = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) {
              waiter?.reject(new Error(String(msg.error.message || 'CDP command error')));
            } else {
              waiter?.resolve(msg.result ?? {});
            }
          }
        } catch {
          // Ignore malformed CDP frames.
        }
      });

      if (blockInternal && opts.url) {
        await sendCmd('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      }
      if (opts.url && (blockInternal || !createdTargetId)) {
        await sendCmd('Page.enable');
        await sendCmd('Page.navigate', { url: opts.url });
      }
      await sendCmd('Runtime.enable');
      const evalRes = await sendCmd('Runtime.evaluate', {
        expression: opts.expression,
        awaitPromise: true,
        returnByValue: true,
      });
      const val = /** @type {{ result?: { value?: unknown }, exceptionDetails?: { text?: string } }} */ (evalRes);
      if (val.exceptionDetails) {
        throw new Error(val.exceptionDetails.text || 'Headless CDP Runtime.evaluate exception.');
      }
      const raw = val.result?.value;
      return typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
    } finally {
      if (ws) {
        const activeWs = ws;
        try {
          if (activeWs.readyState !== WebSocket.CLOSED) {
            /** @type {ReturnType<typeof setTimeout> | null} */
            let closeTimer = null;
            try {
              await Promise.race([
                new Promise((resolve) => {
                  activeWs.addEventListener('close', () => resolve(undefined), { once: true });
                  try {
                    activeWs.close();
                  } catch {
                    resolve(undefined);
                  }
                }),
                new Promise((resolve) => {
                  closeTimer = setTimeout(resolve, 1500);
                }),
              ]);
            } finally {
              if (closeTimer) clearTimeout(closeTimer);
            }
          }
        } catch {
          // Ignore close errors.
        }
      }
      await closeCreatedTab();
    }
  }

  /**
   * Returns the validated loopback-only opt-in headless CDP endpoint, or `null` when unset.
   *
   * @returns {string | null}
   */
  getHeadlessCdpEndpoint() {
    return this._headlessCdpEndpoint;
  }

  /**
   * Returns active explicit browser sessions tracked by this manager.
   *
   * @returns {import('./session-registry.js').BrowserSessionSnapshot[]}
   */
  getSessions() {
    return this.sessionRegistry.listSessions();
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
   * Appends a redacted log line to the ring buffer and notifies listeners.
   *
   * @param {'stdout' | 'stderr' | 'system'} stream
   * @param {string} rawText
   */
  _appendLog(stream, rawText) {
    const lines = rawText.split(/\r?\n/);
    const activeToken = this._getActiveToken();
    const extToken =
      typeof this.options.playwrightExtensionToken === 'string' ? this.options.playwrightExtensionToken.trim() : '';
    for (const rawLine of lines) {
      let cleaned = redactToken(rawLine, activeToken);
      if (extToken) {
        cleaned = redactToken(cleaned, extToken);
      }
      cleaned = redactInlineCredentials(cleaned).trimEnd();
      if (!cleaned) continue;
      /** @type {PlaywrightLogLine} */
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
    }
  }

  /**
   * Updates lifecycle status and emits `'state'`.
   *
   * @param {PlaywrightStatus} status
   * @param {string | null} [error]
   */
  _setStatus(status, error = null) {
    this._status = status;
    this._lastError = error;
    this.emit('state', this.getSnapshot());
  }

  /**
   * Schedules exponential-backoff auto-restart after an unexpected runtime crash.
   *
   * @param {string} crashReason
   */
  _scheduleCrashRecovery(crashReason) {
    if (!this.autoRestart || this._stopping) return;

    const now = Date.now();
    const fiveMinAgo = now - 5 * 60_000;
    this._recentCrashes = this._recentCrashes.filter((t) => t > fiveMinAgo);
    this._recentCrashes.push(now);

    if (this._recentCrashes.length > 5) {
      const errMsg = `Playwright MCP crashed ${this._recentCrashes.length} times within 5 minutes; auto-restart halted.`;
      this._appendLog('system', errMsg);
      this._setStatus('crashed', errMsg);
      this.emit('crash_halted', errMsg);
      return;
    }

    const attempt = this._recentCrashes.length;
    const delayMs = Math.min(16_000, this._crashBackoffBaseMs * 2 ** (attempt - 1));
    this._appendLog('system', `Scheduling auto-restart #${attempt} in ${delayMs}ms (${crashReason})...`);
    this._setStatus('restarting', `Auto-restarting in ${Math.round(delayMs / 1000)}s...`);
    this.emit('restarting', { attempt, delayMs, reason: crashReason });

    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this._stopping) return;
      this._restartCount++;
      void this.start().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this._appendLog('system', `Auto-restart #${attempt} failed: ${msg}`);
        if (!this._stopping && this.autoRestart) {
          this._scheduleCrashRecovery(msg);
        }
      });
    }, delayMs);
    if (typeof this._restartTimer.unref === 'function') {
      this._restartTimer.unref();
    }
  }

  /**
   * Spawns `@playwright/mcp` and waits until `127.0.0.1:<port>` accepts connections.
   *
   * @returns {Promise<void>}
   */
  start() {
    return this._withLock(() => {
      this._startAbortRequested = false;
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
      throw new Error('Playwright startup aborted due to stop request.');
    }
    const requestedEngine = this.options.browserEngine ?? 'chrome';
    const engineOrModeChanged =
      this._runningEngine !== requestedEngine || this._requestedMode !== this.options.browserMode;
    if (this._child && (this._status === 'running' || this._status === 'starting') && !engineOrModeChanged) {
      return;
    }

    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }

    let effectiveBrowserMode = this.options.browserMode;
    const caps = getBrowserCapabilities(requestedEngine, effectiveBrowserMode);
    if (effectiveBrowserMode === 'extension' && !caps.supportsExtension) {
      effectiveBrowserMode = 'profile';
      this._appendLog(
        'system',
        `Playwright Extension is not supported on "${requestedEngine}"; launching managed browser window (--user-data-dir).`
      );
    } else if (effectiveBrowserMode === 'extension') {
      const hasExtension = await this._detectExtension().catch(() => false);
      if (this._startAbortRequested) {
        throw new Error('Playwright startup aborted due to stop request.');
      }
      if (!hasExtension) {
        effectiveBrowserMode = 'profile';
        this._appendLog(
          'system',
          `Playwright Extension (${PLAYWRIGHT_EXTENSION_ID}) not detected in Chrome/Edge; launching managed browser window (--user-data-dir).`
        );
      }
    }
    this._requestedMode = this.options.browserMode;
    this._effectiveBrowserMode = effectiveBrowserMode;
    this._runningEngine = requestedEngine;
    this._runningMode = effectiveBrowserMode;

    if (effectiveBrowserMode === 'cdp' && this.options.cdpEndpoint && !this.options.skipCdpPreflight) {
      const preflightFn = this.options.cdpPreflightFn ?? preflightCdpEndpoint;
      const info = await preflightFn(this.options.cdpEndpoint, {
        allowRemoteCdp: Boolean(this.options.allowRemoteCdp),
      });
      if (this._startAbortRequested) {
        throw new Error('Playwright startup aborted due to stop request.');
      }
      this._appendLog(
        'system',
        `CDP preflight OK (${info.browser || 'unknown browser'}, protocol ${info.protocolVersion || 'unknown'}).`
      );
    }

    const pwArgs = buildPlaywrightArgs({
      ...this.options,
      browserMode: effectiveBrowserMode,
      browserEngine: requestedEngine,
    });

    // Wait briefly if a just-stopped local process is releasing the loopback socket on Windows.
    let portBusy = await isLoopbackPortOpen(this.options.port);
    if (portBusy) {
      await new Promise((r) => setTimeout(r, 250));
      if (this._startAbortRequested) {
        throw new Error('Playwright startup aborted due to stop request.');
      }
      portBusy = await isLoopbackPortOpen(this.options.port);
    }
    if (this._startAbortRequested) {
      throw new Error('Playwright startup aborted due to stop request.');
    }
    if (portBusy) {
      const errMsg = `Port 127.0.0.1:${this.options.port} is already in use by another process.`;
      this._setStatus('crashed', errMsg);
      throw new Error(errMsg);
    }

    if (effectiveBrowserMode === 'profile') {
      await mkdir(this.options.profileDir, { recursive: true, mode: 0o700 });
    }
    if (this.options.playwrightOutputDir) {
      await mkdir(this.options.playwrightOutputDir, { recursive: true, mode: 0o700 });
    }
    if (this._startAbortRequested) {
      throw new Error('Playwright startup aborted due to stop request.');
    }

    const currentPolicy = this.options.getPolicy?.() ?? null;
    if (shouldStartEgressProxy(effectiveBrowserMode, this.options, currentPolicy)) {
      if (this._egressProxy) {
        await this._egressProxy.close().catch(() => {});
        this._egressProxy = null;
      }
      const proxy = await startEgressProxy({
        getPolicy: this.options.getPolicy,
        adBlockListPath: this.options.adBlockListPath,
        isTextMode: () => this.isTextModeActive(),
      });
      if (this._startAbortRequested) {
        await proxy.close().catch(() => {});
        throw new Error('Playwright startup aborted due to stop request.');
      }
      this._egressProxy = proxy;
      pwArgs.push(`--proxy-server=${this._egressProxy.url}`);
    } else if (this._egressProxy) {
      await this._egressProxy.close().catch(() => {});
      this._egressProxy = null;
    }

    this._stopping = false;
    this._exitCode = null;
    this._setStatus('starting', null);

    /** @type {import('node:child_process').ChildProcess} */
    let child;
    const customCmd = this.options.playwrightCmd;
    const spawnEnv = buildPlaywrightEnv(this.options.playwrightExtensionToken);
    const baseSpawnOpts = {
      stdio: /** @type {import('node:child_process').StdioOptions} */ (['ignore', 'pipe', 'pipe']),
      detached: process.platform !== 'win32',
      ...(spawnEnv ? { env: spawnEnv } : {}),
    };

    const safePwArgsText = redactInlineCredentials(pwArgs.join(' '));
    if (customCmd) {
      if (customCmd.endsWith('.js') || customCmd.endsWith('.mjs')) {
        this._appendLog('system', `Starting custom Playwright script: node ${customCmd} ${safePwArgsText}`);
        child = spawn(process.execPath, [customCmd, ...pwArgs], {
          ...baseSpawnOpts,
          windowsHide: true,
        });
      } else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(customCmd)) {
        const innerCmd = [customCmd, ...pwArgs].map(quoteWindowsCmdArg).join(' ');
        this._appendLog('system', `Starting custom Playwright command: ${redactInlineCredentials(innerCmd)}`);
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${innerCmd}"`], {
          ...baseSpawnOpts,
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      } else {
        this._appendLog('system', `Starting custom Playwright command: ${customCmd} ${safePwArgsText}`);
        child = spawn(customCmd, pwArgs, {
          ...baseSpawnOpts,
          windowsHide: true,
        });
      }
    } else {
      const localBin = resolveLocalPlaywrightMcpBin();
      if (localBin) {
        this._appendLog('system', `Starting local @playwright/mcp: node ${path.basename(localBin)} ${safePwArgsText}`);
        child = spawn(process.execPath, [localBin, ...pwArgs], {
          ...baseSpawnOpts,
          windowsHide: true,
        });
      } else if (process.platform === 'win32') {
        const npxCli = resolveNpxCliScript();
        if (npxCli) {
          const fullArgs = [npxCli, '--yes', '@playwright/mcp@latest', ...pwArgs];
          this._appendLog(
            'system',
            `Starting Playwright MCP: node npx-cli.js --yes @playwright/mcp@latest ${safePwArgsText}`
          );
          child = spawn(process.execPath, fullArgs, {
            ...baseSpawnOpts,
            windowsHide: true,
          });
        } else {
          const innerCmd = ['npx', '--yes', '@playwright/mcp@latest', ...pwArgs].map(quoteWindowsCmdArg).join(' ');
          this._appendLog('system', `Starting Playwright MCP: ${redactInlineCredentials(innerCmd)}`);
          child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${innerCmd}"`], {
            ...baseSpawnOpts,
            windowsHide: true,
            windowsVerbatimArguments: true,
          });
        }
      } else {
        const fullArgs = ['--yes', '@playwright/mcp@latest', ...pwArgs];
        this._appendLog('system', `Starting Playwright MCP: npx ${redactInlineCredentials(fullArgs.join(' '))}`);
        child = spawn('npx', fullArgs, baseSpawnOpts);
      }
    }

    this._child = child;
    processRegistry.registerChild(child, { label: 'playwright' });
    let exited = false;
    let reachedRunning = false;

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    let stderrBuf = '';
    const MAX_LINE_BUF = 64 * 1024;
    /** @param {'stdout' | 'stderr'} stream @param {string} chunkStr @param {boolean} flush */
    const pushLines = (stream, chunkStr, flush) => {
      if (stream === 'stdout') {
        stdoutBuf += chunkStr;
        const parts = stdoutBuf.split(/\r?\n/);
        stdoutBuf = flush ? '' : (parts.pop() ?? '');
        if (!flush && stdoutBuf.length > MAX_LINE_BUF) {
          parts.push(stdoutBuf.slice(0, MAX_LINE_BUF));
          stdoutBuf = '';
        }
        const text = parts.join('\n').trim();
        if (text) this._appendLog('stdout', text);
      } else {
        stderrBuf += chunkStr;
        const parts = stderrBuf.split(/\r?\n/);
        stderrBuf = flush ? '' : (parts.pop() ?? '');
        if (!flush && stderrBuf.length > MAX_LINE_BUF) {
          parts.push(stderrBuf.slice(0, MAX_LINE_BUF));
          stderrBuf = '';
        }
        const text = parts.join('\n').trim();
        if (text) this._appendLog('stderr', text);
      }
    };

    child.stdout?.on('data', (chunk) => {
      pushLines('stdout', stdoutDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)), false);
    });
    child.stderr?.on('data', (chunk) => {
      pushLines('stderr', stderrDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)), false);
    });
    child.stdout?.on('close', () => pushLines('stdout', stdoutDecoder.end(), true));
    child.stderr?.on('close', () => pushLines('stderr', stderrDecoder.end(), true));

    child.on('error', (err) => {
      exited = true;
      this._appendLog('system', `Process error: ${err.message}`);
      if (!this._stopping && !this._cleaningUpStartFailure) {
        this._setStatus('crashed', err.message);
      }
    });

    child.on('exit', (code, signal) => {
      exited = true;
      this._exitCode = code;
      if (this._child === child) {
        this._child = null;
      }
      const reason = `Exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
      this._appendLog('system', `Playwright MCP exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`);
      if (this._cleaningUpStartFailure) {
        return;
      }
      if (this._stopping) {
        this._setStatus('stopped', this._lastError);
      } else if (reachedRunning && this.autoRestart) {
        this._scheduleCrashRecovery(reason);
      } else {
        this._setStatus('crashed', reason);
      }
    });

    try {
      await waitForLoopbackPort(this.options.port, this.options.startupTimeoutMs, () =>
        this._startAbortRequested ? 'aborted' : exited ? 'exited' : null
      );
      if (this._startAbortRequested) {
        throw new Error('Playwright startup aborted due to stop request.');
      }
      reachedRunning = true;
      this._setStatus('running', null);
      this._appendLog('system', `Playwright MCP listening on http://127.0.0.1:${this.options.port}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this._startAbortRequested) {
        await this._stopUnlocked(null, true);
      } else {
        await this._stopUnlocked(msg, false);
        if (!this._startAbortRequested && (this._status !== 'crashed' || this._lastError !== msg)) {
          this._setStatus('crashed', msg);
        }
      }
      throw err;
    }
  }

  /**
   * Cleanly terminates the Playwright MCP process tree (including Windows child processes).
   *
   * @returns {Promise<void>}
   */
  stop() {
    this._stopGeneration += 1;
    this._startAbortRequested = true;
    this._stopping = true;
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
      if (!child || !child.pid) {
        this._child = null;
        if (!this._startAbortRequested || intentionalStop) {
          this._setStatus(intentionalStop ? 'stopped' : 'crashed', preserveError);
        }
        return;
      }

      const pid = child.pid;
      const exitPromise = new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(undefined);
          return;
        }
        child.once('exit', () => resolve(undefined));
      });

      if (process.platform === 'win32') {
        try {
          await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F'], {
            windowsHide: true,
            timeout: 10_000,
          });
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
        }
      } else {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGTERM');
          else child.kill('SIGTERM');
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
            // Process already exited.
          }
        }
        const forceTimer = setTimeout(() => {
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch {
            try {
              child.kill('SIGKILL');
            } catch {
              // Process already exited.
            }
          }
        }, 3000);
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let waitTimer;
        try {
          await Promise.race([
            exitPromise,
            new Promise((r) => {
              waitTimer = setTimeout(r, 3500);
            }),
          ]);
        } finally {
          if (waitTimer !== undefined) {
            clearTimeout(waitTimer);
          }
          clearTimeout(forceTimer);
        }
      }

      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let postKillTimer;
      try {
        await Promise.race([
          exitPromise,
          new Promise((r) => {
            postKillTimer = setTimeout(r, 2000);
          }),
        ]);
      } finally {
        if (postKillTimer !== undefined) {
          clearTimeout(postKillTimer);
        }
      }
      this._child = null;
      if (!this._startAbortRequested || intentionalStop) {
        this._setStatus(intentionalStop ? 'stopped' : 'crashed', preserveError);
      }
    } finally {
      if (this._egressProxy) {
        const ep = this._egressProxy;
        this._egressProxy = null;
        await ep.close().catch(() => {});
      }
      this._cleaningUpStartFailure = prevCleaningUp;
      if (!intentionalStop && !this._startAbortRequested) {
        this._stopping = prevStopping;
      }
    }
  }

  /**
   * Stops and restarts the Playwright MCP child process atomically under the lifecycle lock.
   *
   * @returns {Promise<void>}
   */
  restart() {
    const gen = ++this._stopGeneration;
    return this._withLock(async () => {
      if (this._stopGeneration !== gen) return;
      this._startAbortRequested = false;
      this._recentCrashes = [];
      await this._stopUnlocked(null, true);
      if (this._stopGeneration !== gen) return;
      await this._startUnlocked();
    });
  }

  /**
   * Pre-warms a newly launched managed `profile` browser context in the background by
   * performing an internal `initialize` + `about:blank` navigation and closing the session.
   * This initializes `--user-data-dir` on startup so the first remote `browser_navigate` is fast.
   *
   * @param {{ timeoutMs?: number, fetchFn?: typeof fetch, force?: boolean }} [options]
   * @returns {Promise<boolean>}
   */
  async warmupProfile(options = {}) {
    if (this._effectiveBrowserMode !== 'profile' || this._status !== 'running' || this._stopping) {
      return false;
    }
    if (!options.force && this.options.playwrightCmd) {
      return false;
    }
    const fetchFn = options.fetchFn ?? fetch;
    const timeoutMs = options.timeoutMs ?? 20_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const baseUrl = `http://127.0.0.1:${this.options.port}/mcp`;
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };

    /** @type {string | null} */
    let sessionId = null;
    try {
      const initRes = await fetchFn(baseUrl, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'local-mcp-warmup', version: '1.0' },
          },
        }),
      });
      sessionId = initRes.headers.get('mcp-session-id');
      await initRes.text();
      if (!initRes.ok) return false;

      const sessionHeaders = sessionId ? { ...headers, 'mcp-session-id': sessionId } : headers;
      const notifRes = await fetchFn(baseUrl, {
        method: 'POST',
        headers: sessionHeaders,
        signal: controller.signal,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      await notifRes.body?.cancel().catch(() => {});
      const navRes = await fetchFn(baseUrl, {
        method: 'POST',
        headers: sessionHeaders,
        signal: controller.signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser_navigate', arguments: { url: 'about:blank' } },
        }),
      });
      await navRes.text();
      this._appendLog('system', 'Managed browser profile initialized and warmed up.');
      return navRes.ok;
    } catch {
      return false;
    } finally {
      if (sessionId) {
        await fetchFn(baseUrl, {
          method: 'DELETE',
          headers: { 'mcp-session-id': sessionId },
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      }
      clearTimeout(timer);
    }
  }

  /**
   * Returns egress-proxy blocked-request counts (zeros when the egress proxy is inactive).
   *
   * @returns {import('./egress-proxy.js').EgressBlockedStats}
   */
  getBlockedRequestStats() {
    return (
      this._egressProxy?.getStats() ?? {
        totalBlocked: 0,
        ssrfBlocked: 0,
        domainBlocked: 0,
        adTrackerBlocked: 0,
        heavyResourceBlocked: 0,
      }
    );
  }

  /**
   * Returns a dashboard-safe snapshot of Playwright MCP state and recent logs.
   *
   * @returns {{ status: PlaywrightStatus, pid: number | null, port: number, browserMode: import('../shared/config.js').BrowserMode, browserEngine: import('../shared/config.js').BrowserEngine, cdpEndpoint: string | null, capabilities: { supportsExtension: boolean, supportsPdf: boolean }, autoRestart: boolean, restartCount: number, lastError: string | null, exitCode: number | null, logs: PlaywrightLogLine[] }}
   */
  getSnapshot() {
    const browserEngine = this._runningEngine ?? this.options.browserEngine ?? 'chrome';
    let safeCdpEndpoint = this.options.cdpEndpoint ?? null;
    if (safeCdpEndpoint) {
      try {
        const parsed = new URL(safeCdpEndpoint);
        parsed.username = '';
        parsed.password = '';
        parsed.search = '';
        safeCdpEndpoint = parsed.toString();
      } catch {
        safeCdpEndpoint = redactInlineCredentials(safeCdpEndpoint);
      }
    }
    return {
      status: this._status,
      pid: this._child?.pid ?? null,
      port: this.options.port,
      browserMode: this._effectiveBrowserMode,
      browserEngine,
      cdpEndpoint: safeCdpEndpoint,
      capabilities: getBrowserCapabilities(browserEngine, this._effectiveBrowserMode),
      autoRestart: this.autoRestart,
      restartCount: this._restartCount,
      lastError: this._lastError,
      exitCode: this._exitCode,
      logs: this._logs.slice(-80),
    };
  }
}
