// @ts-check
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import net from 'node:net';
import YAML from 'yaml';
import {
  inspectMeshCentralWebCert,
  resolveMeshCentralEntry,
  resolveMeshCentralPaths,
} from '../../scripts/setup-meshcentral.mjs';
import {
  getChrome136CdpLaunchHint,
  resolveLocalPlaywrightMcpBin,
  validateCdpEndpoint,
} from '../local-browser/playwright-manager.js';
import { findLocalMeshAgentBinary } from '../local-desktop/meshagent-installer.js';
import { resolveMdmBinaries, runMdmSelfCheck } from '../local-download/mdm-installer.js';
import path from 'node:path';
import { isValidTokenFormat } from './keyring-store.js';
import { LlmProviderRouter } from './llm-providers.js';
import { LlmSecretsStore } from './llm-secrets-store.js';
import {
  DEFAULT_MESHCENTRAL_SETTINGS,
  DEFAULT_USER_SETTINGS,
  mergeMeshCentralSettings,
  mergeUserSettings,
} from './settings-store.js';
import { TailscaleManager } from './tailscale-manager.js';

/**
 * @typedef {'pass' | 'warn' | 'fail'} DoctorStatus
 */

/**
 * @typedef {Object} DoctorCheck
 * @property {string} name
 * @property {DoctorStatus} status
 * @property {string} detail
 */

/**
 * @typedef {'blocked' | 'degraded' | 'full'} DoctorReadyTier
 */

/**
 * @typedef {Object} DoctorEnvironment
 * @property {NodeJS.Platform} platform
 * @property {string} arch
 * @property {string} nodeVersion
 * @property {string | null} distro
 * @property {'apt' | 'dnf' | 'pacman' | 'zypper' | 'brew' | 'winget' | null} packageManager
 * @property {'win32' | 'darwin' | 'wayland' | 'x11' | 'headless'} displayServer
 */

/**
 * @typedef {Object} DoctorRecommendation
 * @property {'required' | 'recommended' | 'info'} severity
 * @property {string} checkId
 * @property {string} summary
 * @property {string} command
 */

/**
 * Checks whether an executable binary exists on PATH (zero-spawn).
 *
 * @param {string} bin
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
function hasBinaryOnPath(bin, env = process.env, platform = process.platform) {
  const pathVal = env.PATH || env.Path || '';
  if (!pathVal) return false;
  const sep = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathVal.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      if (existsSync(path.join(dir, `${bin}${ext}`))) return true;
    }
  }
  return false;
}

/**
 * Detects host environment details (OS, arch, Node version, Linux distro, package manager, display server).
 *
 * @param {{
 *   platform?: NodeJS.Platform,
 *   arch?: string,
 *   nodeVersion?: string,
 *   env?: NodeJS.ProcessEnv,
 *   whichFn?: (bin: string) => boolean,
 *   readOsReleaseFn?: () => Promise<string | null>,
 *   checkPyatspi?: () => boolean | Promise<boolean>,
 * }} [deps]
 * @returns {Promise<DoctorEnvironment>}
 */
export async function detectDoctorEnvironment(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const env = deps.env ?? process.env;
  const which = deps.whichFn ?? ((/** @type {string} */ b) => hasBinaryOnPath(b, env, platform));

  /** @type {string | null} */
  let distro = null;
  if (platform === 'linux') {
    const rawOs = deps.readOsReleaseFn
      ? await deps.readOsReleaseFn().catch(() => null)
      : await readFile('/etc/os-release', 'utf8').catch(() => null);
    if (typeof rawOs === 'string' && rawOs.length > 0) {
      const pretty = /^PRETTY_NAME="?([^"\r\n]+)"?/m.exec(rawOs)?.[1];
      const id = /^ID="?([^"\r\n]+)"?/m.exec(rawOs)?.[1];
      distro = pretty || id || null;
    }
  }

  /** @type {DoctorEnvironment['packageManager']} */
  let packageManager = null;
  if (platform === 'win32') {
    if (which('winget')) packageManager = 'winget';
  } else if (platform === 'darwin') {
    if (which('brew')) packageManager = 'brew';
  } else if (platform === 'linux') {
    if (which('apt-get') || which('apt')) packageManager = 'apt';
    else if (which('dnf')) packageManager = 'dnf';
    else if (which('pacman')) packageManager = 'pacman';
    else if (which('zypper')) packageManager = 'zypper';
  }

  /** @type {DoctorEnvironment['displayServer']} */
  let displayServer = 'headless';
  if (platform === 'win32') displayServer = 'win32';
  else if (platform === 'darwin') displayServer = 'darwin';
  else if (platform === 'linux') {
    if (env.WAYLAND_DISPLAY) displayServer = 'wayland';
    else if (env.DISPLAY) displayServer = 'x11';
  }

  return { platform, arch, nodeVersion, distro, packageManager, displayServer };
}

/**
 * Builds deterministic, host-specific remediation recommendations from doctor checks.
 *
 * @param {DoctorCheck[]} checks
 * @param {DoctorEnvironment} envInfo
 * @returns {DoctorRecommendation[]}
 */
function buildDoctorRecommendations(checks, envInfo) {
  /** @type {DoctorRecommendation[]} */
  const recs = [];
  const pkgInstall = (/** @type {string} */ pkgs) => {
    if (envInfo.packageManager === 'apt') return `sudo apt-get install -y ${pkgs}`;
    if (envInfo.packageManager === 'dnf') return `sudo dnf install -y ${pkgs}`;
    if (envInfo.packageManager === 'pacman') return `sudo pacman -S --needed ${pkgs}`;
    if (envInfo.packageManager === 'zypper') return `sudo zypper install -y ${pkgs}`;
    if (envInfo.packageManager === 'brew') return `brew install ${pkgs}`;
    if (envInfo.packageManager === 'winget') return `winget install ${pkgs}`;
    return `Install ${pkgs} using your system package manager`;
  };

  for (const c of checks) {
    if (c.status === 'pass') continue;
    if (c.name === 'Node.js runtime') {
      recs.push({
        severity: 'required',
        checkId: 'node-runtime',
        summary: 'Upgrade Node.js to v22.13 or newer.',
        command:
          envInfo.packageManager === 'winget'
            ? 'winget install OpenJS.NodeJS.LTS'
            : envInfo.packageManager === 'brew'
              ? 'brew install node@22'
              : 'https://nodejs.org/',
      });
    } else if (c.name === 'Local @playwright/mcp') {
      recs.push({
        severity: 'recommended',
        checkId: 'playwright-mcp',
        summary: 'Install pinned @playwright/mcp locally for faster browser startup.',
        command: 'npm install @playwright/mcp',
      });
    } else if (c.name === 'sharp screenshot optimizer') {
      recs.push({
        severity: 'recommended',
        checkId: 'sharp',
        summary: 'Rebuild sharp native binaries for optimized screenshot compression.',
        command: 'npm rebuild sharp',
      });
    } else if (c.name === 'Master Keyring') {
      recs.push({
        severity: c.status === 'fail' ? 'required' : 'recommended',
        checkId: 'master-keyring',
        summary: 'Re-initialize or repair the Local MCP master keyring.',
        command: 'local-mcp doctor --fix',
      });
    } else if (c.name === 'Tailscale Funnel') {
      recs.push({
        severity: c.status === 'fail' ? 'required' : 'info',
        checkId: 'tailscale-funnel',
        summary: 'Verify Tailscale CLI login and Funnel port assignment.',
        command: 'tailscale status',
      });
    } else if (c.name.includes('port (127.0.0.1:')) {
      recs.push({
        severity: 'recommended',
        checkId: 'port-conflict',
        summary: `Resolve loopback port conflict for ${c.name}.`,
        command: 'local-mcp status',
      });
    } else if (c.name === 'Task Agent LLM Runners') {
      recs.push({
        severity: 'info',
        checkId: 'task-agent-llm',
        summary: 'Configure a local LLM runner (Ollama/LM Studio) or cloud API key for autonomous task tools.',
        command: 'local-mcp init',
      });
    } else if (c.name === 'MeshCentral Remote Desktop') {
      recs.push({
        severity: c.status === 'fail' ? 'required' : 'recommended',
        checkId: 'meshcentral',
        summary: 'Bootstrap or repair MeshCentral remote desktop configuration.',
        command: 'npm run setup:meshcentral',
      });
    } else if (c.name === 'Local Download (MDM)') {
      recs.push({
        severity: 'info',
        checkId: 'local-download-mdm',
        summary: 'Install Mister Download Manager sidecar binaries for Local Download.',
        command: 'npm run setup:mdm',
      });
    } else if (c.name === 'Wayland Desktop Helpers') {
      recs.push({
        severity: 'recommended',
        checkId: 'wayland-helpers',
        summary: 'Install ydotool and grim (or spectacle on KDE) to enable opt-in Wayland desktop input & capture.',
        command: pkgInstall('ydotool grim'),
      });
    } else if (c.name === 'Linux AT-SPI Accessibility') {
      recs.push({
        severity: 'info',
        checkId: 'linux-atspi',
        summary: 'Install optional Linux AT-SPI bindings for semantic desktop_ui_tree / desktop_act_element.',
        command: pkgInstall(envInfo.packageManager === 'pacman' ? 'python-atspi' : 'python3-pyatspi'),
      });
    } else if (c.name === 'Automation Workflows (snake_case)') {
      recs.push({
        severity: 'recommended',
        checkId: 'workflows-snake-case',
        summary: 'Migrate legacy camelCase workflow step arguments to snake_case.',
        command: 'local-mcp doctor --json',
      });
    }
  }
  return recs;
}

const CAMEL_CASE_ARG_RE = /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/;

/**
 * Recursively collects camelCase argument keys inside parsed workflow step `args`/`arguments`/`with` objects.
 *
 * @param {unknown} node
 * @param {Set<string>} out
 */
function collectLegacyCamelCaseKeys(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectLegacyCamelCaseKeys(item, out);
    return;
  }
  const obj = /** @type {Record<string, unknown>} */ (node);
  for (const field of ['args', 'arguments', 'input']) {
    const val = obj[field];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      for (const k of Object.keys(/** @type {Record<string, unknown>} */ (val))) {
        if (CAMEL_CASE_ARG_RE.test(k)) out.add(k);
      }
    }
  }
  if (Array.isArray(obj.steps)) {
    for (const step of obj.steps) collectLegacyCamelCaseKeys(step, out);
  }
  if (obj.nodes && typeof obj.nodes === 'object') {
    for (const n of Object.values(/** @type {Record<string, unknown>} */ (obj.nodes))) {
      collectLegacyCamelCaseKeys(n, out);
    }
  }
}

/**
 * Checks whether a loopback port is currently accepting connections.
 *
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function isPortOpen(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    /** @param {boolean} val */
    const finish = (val) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(val);
    };
    sock.setTimeout(300);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

/**
 * Runs environment, dependency, Tailscale Funnel coexistence, token, and port diagnostics.
 *
 * @param {import('./config.js').AppConfig} config
 * @param {{
 *   tailscaleManager?: TailscaleManager,
 *   llmRouter?: LlmProviderRouter,
 *   isPortOpenFn?: (port: number) => Promise<boolean>,
 *   meshcentralEntry?: string,
 *   findMeshAgentBinaryFn?: (opts: { installersDir: string }) => Promise<string | null>,
 *   platform?: NodeJS.Platform,
 *   arch?: string,
 *   nodeVersion?: string,
 *   env?: NodeJS.ProcessEnv,
 *   whichFn?: (bin: string) => boolean,
 *   readOsReleaseFn?: () => Promise<string | null>,
 *   checkPyatspi?: () => boolean | Promise<boolean>,
 * }} [deps]
 * @returns {Promise<{
 *   ok: boolean,
 *   readyTier: DoctorReadyTier,
 *   environment: DoctorEnvironment,
 *   checks: DoctorCheck[],
 *   recommendations: DoctorRecommendation[],
 * }>}
 */
export async function runDoctor(config, deps = {}) {
  const environment = await detectDoctorEnvironment(deps);
  const which =
    deps.whichFn ?? ((/** @type {string} */ b) => hasBinaryOnPath(b, deps.env ?? process.env, environment.platform));
  /** @type {DoctorCheck[]} */
  const checks = [];

  // 1. Node.js runtime
  const [majorStr, minorStr] = String(environment.nodeVersion).split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr ?? 0);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  checks.push({
    name: 'Node.js runtime',
    status: nodeOk ? 'pass' : 'fail',
    detail: `v${environment.nodeVersion} (requires >=22.13.0)`,
  });

  // 2. Local pinned @playwright/mcp binary
  const localPwBin = resolveLocalPlaywrightMcpBin();
  checks.push({
    name: 'Local @playwright/mcp',
    status: localPwBin ? 'pass' : 'warn',
    detail: localPwBin
      ? `Resolved ${localPwBin}`
      : 'Not installed locally; will fall back to npx @playwright/mcp@latest',
  });

  // 3. sharp image optimizer
  try {
    const { default: sharp } = await import('sharp');
    const v = sharp.versions?.vips || 'available';
    checks.push({
      name: 'sharp screenshot optimizer',
      status: 'pass',
      detail: `libvips ${v} ready (format=${config.screenshotFormat}, maxWidth=${config.screenshotMaxWidth}px)`,
    });
  } catch (err) {
    checks.push({
      name: 'sharp screenshot optimizer',
      status: 'warn',
      detail: `Unavailable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 4. Keyring check (read-only: never overwrite a corrupt keyring during diagnostics)
  if (existsSync(config.keysFile)) {
    try {
      const raw = await readFile(config.keysFile, 'utf8');
      const parsed = JSON.parse(raw);
      const keys = Array.isArray(parsed?.keys) ? parsed.keys : [];
      const activeKey =
        keys.find((/** @type {{ id?: unknown, secret?: unknown }} */ k) => k?.id === parsed?.activeKeyId) ?? keys[0];
      if (!activeKey || typeof activeKey.secret !== 'string') {
        checks.push({
          name: 'Master Keyring',
          status: 'fail',
          detail: `Keyring at ${config.keysFile} has no active key`,
        });
      } else {
        checks.push({
          name: 'Master Keyring',
          status: isValidTokenFormat(activeKey.secret) ? 'pass' : 'warn',
          detail: isValidTokenFormat(activeKey.secret)
            ? `Valid Master Key (${keys.length} key(s)) present at ${config.keysFile}`
            : `Keyring exists at ${config.keysFile} but active key has invalid format`,
        });
      }
    } catch (err) {
      checks.push({
        name: 'Master Keyring',
        status: 'fail',
        detail: `Unreadable keyring file: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    checks.push({
      name: 'Master Keyring',
      status: 'pass',
      detail: `Not yet initialized (will auto-generate at ${config.keysFile} on first start)`,
    });
  }

  // 5. Tailscale Funnel & coexistence check
  const ts =
    deps.tailscaleManager ??
    new TailscaleManager({
      tailscaleBin: config.tailscaleBin,
      proxyPort: config.proxyPort,
    });
  const tsSnap = await ts.getStatus();
  if (!tsSnap.available) {
    const needsTailscale = config.funnelEnabled && config.tunnelProvider === 'tailscale';
    checks.push({
      name: 'Tailscale Funnel',
      status: needsTailscale ? 'fail' : 'warn',
      detail: needsTailscale
        ? `Tailscale CLI unavailable: ${tsSnap.error ?? 'unknown error'}`
        : `Tailscale CLI unavailable (active tunnelProvider: ${config.tunnelProvider || 'none'})`,
    });
  } else if (tsSnap.conflict) {
    checks.push({
      name: 'Tailscale Funnel',
      status: 'fail',
      detail: tsSnap.conflict,
    });
  } else {
    const mountsSummary = tsSnap.existingMounts.map((m) => `${m.mountPath}->${m.proxyTarget}`).join(', ');
    checks.push({
      name: 'Tailscale Funnel',
      status: 'pass',
      detail: `Host ${tsSnap.dnsName ?? 'unknown'} ready for :${tsSnap.httpsPort}${tsSnap.funnelPath || '/'} (active=${tsSnap.active}${mountsSummary ? `; existing: ${mountsSummary}` : ''})`,
    });
  }

  // 6. Loopback port availability
  const checkPort = deps.isPortOpenFn ?? isPortOpen;
  const mcSettings = mergeMeshCentralSettings(config.services?.desktop?.meshcentral, DEFAULT_MESHCENTRAL_SETTINGS);
  const desktopEnabled = config.services?.desktop?.enabled !== false;
  const mcEnabled = desktopEnabled && mcSettings.enabled;
  const ports = [
    { label: 'Playwright MCP port', port: config.playwrightPort },
    { label: 'Auth Proxy port', port: config.proxyPort },
    { label: 'Dashboard port', port: config.dashboardPort },
    ...(mcEnabled ? [{ label: 'MeshCentral port', port: mcSettings.port }] : []),
  ];
  const runningLocally = await checkPort(config.dashboardPort);
  for (const item of ports) {
    const open = await checkPort(item.port);
    checks.push({
      name: `${item.label} (127.0.0.1:${item.port})`,
      status: open ? (runningLocally ? 'pass' : 'warn') : 'pass',
      detail: open
        ? runningLocally
          ? 'In use (Local Browser MCP appears to be running)'
          : 'Port already in use by another process'
        : 'Available',
    });
  }

  // 7. Task Agent LLM Runners & Cloud Fallbacks
  try {
    let router = deps.llmRouter;
    if (!router) {
      const secretsStore = new LlmSecretsStore(config.configFile);
      await secretsStore.load();
      router = new LlmProviderRouter({
        getSettings: () => mergeUserSettings(config, DEFAULT_USER_SETTINGS),
        secretsStore,
      });
    }
    const probe = await router.probeAll({ force: true, serviceId: 'browser' });
    const serviceProbes = await Promise.all(
      ['browser', 'folder', 'terminal', 'desktop', 'download', 'connector', 'db', 'automation'].map((id) =>
        router.probeAll({ force: false, serviceId: id })
      )
    );
    const anyAvailable = serviceProbes.some((p) => p.available);
    const anyEnabled = config.agentEnabled === false ? false : serviceProbes.some((p) => p.agentEnabled);
    const onlineLocal = probe.localRunners
      .filter((r) => r.online && r.enabled)
      .map((r) => `${r.name}(${r.selectedModel || 'ready'})`);
    const readyCloud = probe.cloudProviders.filter((c) => c.configured && c.enabled).map((c) => c.name);
    checks.push({
      name: 'Task Agent LLM Runners',
      status: !anyEnabled ? 'pass' : anyAvailable ? 'pass' : 'warn',
      detail: !anyEnabled
        ? 'Disabled by configuration (--no-agent)'
        : anyAvailable
          ? `Active: ${probe.activeProvider ?? serviceProbes.find((p) => p.activeProvider)?.activeProvider} (${probe.activeModel || 'default'}); local online=[${onlineLocal.join(', ') || 'none'}]; cloud ready=[${readyCloud.join(', ') || 'none'}]`
          : 'No local runner online and no cloud fallback key configured (browser_run_task hidden until available)',
    });
  } catch (err) {
    checks.push({
      name: 'Task Agent LLM Runners',
      status: 'warn',
      detail: `Probe error: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 7b. Browser engine & CDP endpoint diagnostics
  const selectedEngine = config.browserEngine ?? 'chrome';
  if (config.browserMode === 'cdp') {
    try {
      const validCdp = validateCdpEndpoint(config.cdpEndpoint, { allowRemoteCdp: Boolean(config.allowRemoteCdp) });
      let reachable = false;
      try {
        const probeUrl = validCdp.replace(/^ws(s?):/, 'http$1:').replace(/\/+$/, '') + '/json/version';
        const res = await fetch(probeUrl, { signal: AbortSignal.timeout(2000) });
        reachable = res.ok;
      } catch {
        reachable = false;
      }
      checks.push({
        name: 'Browser CDP Endpoint',
        status: reachable ? 'pass' : 'warn',
        detail: reachable
          ? `Reachable at ${validCdp} (external browser will NOT be killed on stop)`
          : `Unreachable at ${validCdp}. Chrome 136+ blocks --remote-debugging-port on the default profile; launch with: ${getChrome136CdpLaunchHint(config.dataDir)}`,
      });
    } catch (err) {
      checks.push({
        name: 'Browser CDP Endpoint',
        status: 'fail',
        detail: `${err instanceof Error ? err.message : String(err)} (Chrome 136+ hint: ${getChrome136CdpLaunchHint(config.dataDir)})`,
      });
    }
  } else if (selectedEngine === 'firefox' || selectedEngine === 'webkit') {
    checks.push({
      name: `Browser Engine (${selectedEngine})`,
      status: 'pass',
      detail: `Selected engine "${selectedEngine}" (extension bridge & PDF export unsupported). If missing, run: npx playwright install ${selectedEngine}`,
    });
  }

  // 8. MeshCentral Remote Desktop diagnostics (read-only)
  if (!mcEnabled) {
    checks.push({
      name: 'MeshCentral Remote Desktop',
      status: 'pass',
      detail: 'Disabled by configuration',
    });
  } else {
    const mcEntry = deps.meshcentralEntry ?? resolveMeshCentralEntry();
    const mcPaths = resolveMeshCentralPaths(config.meshcentralDir);
    if (!existsSync(mcEntry)) {
      checks.push({
        name: 'MeshCentral Remote Desktop',
        status: 'fail',
        detail: `meshcentral package not found at ${mcEntry}; run npm install`,
      });
    } else if (!existsSync(mcPaths.configFile)) {
      checks.push({
        name: 'MeshCentral Remote Desktop',
        status: 'pass',
        detail: `Not yet initialized (will auto-bootstrap under ${mcPaths.baseDir} on first start; port=${mcSettings.port})`,
      });
    } else {
      try {
        const rawCfg = await readFile(mcPaths.configFile, 'utf8');
        const parsedCfg = JSON.parse(rawCfg);
        if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) {
          throw new Error('config.json is not a JSON object');
        }

        /** @type {DoctorStatus} */
        let mcStatus = 'pass';
        /** @type {string[]} */
        const issues = [];
        let keyDetail = 'missing';

        if (!existsSync(mcPaths.loginKeyFile)) {
          mcStatus = 'warn';
          issues.push('mcp-loginkey.txt missing (run npm run setup:meshcentral)');
        } else {
          const rawKey = (await readFile(mcPaths.loginKeyFile, 'utf8')).trim();
          if (!/^[0-9a-f]{160,}$/i.test(rawKey)) {
            mcStatus = 'fail';
            keyDetail = 'invalid';
            issues.push('mcp-loginkey.txt has invalid format');
          } else {
            keyDetail = 'valid';
            if (process.platform !== 'win32') {
              const st = await stat(mcPaths.loginKeyFile);
              if ((st.mode & 0o077) !== 0) {
                if (mcStatus === 'pass') mcStatus = 'warn';
                keyDetail = 'valid (permissive mode)';
                issues.push('mcp-loginkey.txt should have mode 0600');
              }
            }
          }
        }

        const findAgent = deps.findMeshAgentBinaryFn ?? findLocalMeshAgentBinary;
        const agentBinary = await findAgent({ installersDir: mcPaths.installersDir }).catch(() => null);
        let agentDetail = 'not-installed';
        if (agentBinary) {
          const lowerBin = agentBinary.toLowerCase();
          agentDetail =
            process.platform === 'win32' && !lowerBin.includes('program files') ? 'installer-cached' : 'installed';
        } else {
          if (mcStatus === 'pass') mcStatus = 'warn';
          issues.push('local MeshAgent not detected (open /desktop -> Install MeshAgent)');
        }

        const certInfo = inspectMeshCentralWebCert(mcPaths);
        let tlsDetail = 'pending';
        if (certInfo.isTailscale) {
          const exp = certInfo.validTo ? certInfo.validTo.slice(0, 10) : 'unknown';
          tlsDetail = `tailscale (${certInfo.commonName ?? 'ts.net'}, expires ${exp})`;
          if (typeof certInfo.daysRemaining === 'number' && certInfo.daysRemaining <= 14) {
            if (mcStatus === 'pass') mcStatus = 'warn';
            issues.push(`Tailscale TLS cert expires in ${certInfo.daysRemaining}d (run npm run setup:meshcentral)`);
          }
        } else if (certInfo.trusted) {
          const exp = certInfo.validTo ? certInfo.validTo.slice(0, 10) : 'unknown';
          tlsDetail = `trusted (${certInfo.commonName ?? 'custom'}, expires ${exp})`;
        } else if (certInfo.exists) {
          tlsDetail = 'self-signed';
        }

        const issueSuffix = issues.length > 0 ? `; ${issues.join('; ')}` : '';
        checks.push({
          name: 'MeshCentral Remote Desktop',
          status: mcStatus,
          detail: `port=${mcSettings.port}, lanOnly=${mcSettings.lanOnly}, loginKey=${keyDetail}, agent=${agentDetail}, tls=${tlsDetail}${issueSuffix}`,
        });
      } catch (err) {
        checks.push({
          name: 'MeshCentral Remote Desktop',
          status: 'fail',
          detail: `Unreadable MeshCentral config.json: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // 9. Local Download (Mister Download Manager sidecar) diagnostics (read-only)
  const dlSettings = config.services?.download;
  if (dlSettings?.enabled === false) {
    checks.push({
      name: 'Local Download (MDM)',
      status: 'pass',
      detail: 'Disabled by configuration',
    });
  } else {
    const bins = resolveMdmBinaries({
      binDir: config.mdmBinDir,
      binaryPath: dlSettings?.binaryPath ?? '',
    });
    if (!bins.installed || !bins.appBin) {
      checks.push({
        name: 'Local Download (MDM)',
        status: 'warn',
        detail: `Not installed under ${config.mdmBinDir} (run npm run setup:mdm or click Install MDM in /download)`,
      });
    } else {
      const selfCheck = await runMdmSelfCheck(bins.appBin).catch((err) => ({
        ok: false,
        headlessReady: false,
        code: -1,
        missing: [],
        checks: {},
        warning: null,
        error: err instanceof Error ? err.message : String(err),
        rawOutput: '',
      }));
      const ipcPath = path.join(config.downloadDir, 'data', 'ipc.json');
      const ipcExists = existsSync(ipcPath);
      const verStr = bins.versionInfo?.version ? `v${bins.versionInfo.version}` : bins.source || 'installed';
      if (!selfCheck.headlessReady) {
        checks.push({
          name: 'Local Download (MDM)',
          status: 'warn',
          detail: `${verStr} at ${bins.appBin}; self-check failed: ${selfCheck.error || `code ${selfCheck.code}`}`,
        });
      } else {
        const warnSuffix = selfCheck.warning ? `; ${selfCheck.warning}` : '';
        checks.push({
          name: 'Local Download (MDM)',
          status: 'pass',
          detail: `${verStr} ready (${bins.appBin}), cli=${bins.cliBin ? 'present' : 'missing'}, ipc=${ipcExists ? 'present' : 'inactive'}${warnSuffix}`,
        });
      }
    }
  }

  // 10. Legacy camelCase workflow arguments check (read-only)
  const workflowsDir = path.join(config.dataDir, 'automation', 'workflows');
  if (!existsSync(workflowsDir)) {
    checks.push({
      name: 'Automation Workflows (snake_case)',
      status: 'pass',
      detail: `No persisted workflows directory at ${workflowsDir}`,
    });
  } else {
    try {
      const entries = await readdir(workflowsDir, { withFileTypes: true });
      /** @type {string[]} */
      const legacyFindings = [];
      for (const entry of entries) {
        if (!entry.isFile() || !/\.(ya?ml|json)$/i.test(entry.name)) continue;
        const raw = await readFile(path.join(workflowsDir, entry.name), 'utf8');
        const parsed = /\.json$/i.test(entry.name) ? JSON.parse(raw) : YAML.parse(raw);
        /** @type {Set<string>} */
        const keys = new Set();
        collectLegacyCamelCaseKeys(parsed, keys);
        if (keys.size > 0) {
          legacyFindings.push(`${entry.name} (${[...keys].sort().join(', ')})`);
        }
      }
      checks.push(
        legacyFindings.length > 0
          ? {
              name: 'Automation Workflows (snake_case)',
              status: 'warn',
              detail: `Legacy camelCase tool args found in ${legacyFindings.length} workflow(s): ${legacyFindings.join('; ')}. Rename step args to snake_case for v4.0.0.`,
            }
          : {
              name: 'Automation Workflows (snake_case)',
              status: 'pass',
              detail: `All persisted workflows in ${workflowsDir} use snake_case tool arguments`,
            }
      );
    } catch (err) {
      checks.push({
        name: 'Automation Workflows (snake_case)',
        status: 'warn',
        detail: `Could not scan ${workflowsDir}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 11. Linux Wayland desktop helpers (optional, only on Wayland sessions when Desktop is enabled)
  if (environment.displayServer === 'wayland' && desktopEnabled) {
    const hasYdotool = which('ydotool');
    const hasWtype = which('wtype');
    const hasGrim = which('grim');
    const hasSpectacle = which('spectacle');
    const inputReady = hasYdotool || hasWtype;
    const captureReady = hasGrim || hasSpectacle;
    checks.push({
      name: 'Wayland Desktop Helpers',
      status: inputReady && captureReady ? 'pass' : 'warn',
      detail:
        inputReady && captureReady
          ? `input=${hasYdotool ? 'ydotool' : 'wtype'}, capture=${hasGrim ? 'grim' : 'spectacle'}`
          : `Missing optional Wayland helpers (input=${hasYdotool ? 'ydotool' : hasWtype ? 'wtype' : 'none'}, capture=${hasGrim ? 'grim' : hasSpectacle ? 'spectacle' : 'none'})`,
    });
  }

  // 12. Linux AT-SPI accessibility bindings (optional, only on Linux GUI sessions when Desktop is enabled)
  if (environment.platform === 'linux' && environment.displayServer !== 'headless' && desktopEnabled) {
    let hasPyatspi = false;
    const customCheck = /** @type {{ checkPyatspi?: () => boolean | Promise<boolean> }} */ (deps).checkPyatspi;
    if (typeof customCheck === 'function') {
      hasPyatspi = Boolean(await customCheck());
    } else if (which('python3')) {
      try {
        const res = spawnSync('python3', ['-c', 'import pyatspi'], { timeout: 2_000, stdio: 'ignore' });
        hasPyatspi = res.status === 0;
      } catch {
        hasPyatspi = false;
      }
    }
    checks.push({
      name: 'Linux AT-SPI Accessibility',
      status: hasPyatspi ? 'pass' : 'warn',
      detail: hasPyatspi
        ? 'python3-pyatspi available for desktop_ui_tree and desktop_act_element'
        : 'Optional python3-pyatspi not found (semantic UI tree/actions will fall back to vision mode)',
    });
  }

  const ok = checks.every((c) => c.status !== 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  /** @type {DoctorReadyTier} */
  const readyTier = !ok ? 'blocked' : hasWarn ? 'degraded' : 'full';
  const recommendations = buildDoctorRecommendations(checks, environment);
  return { ok, readyTier, environment, checks, recommendations };
}

/**
 * Formats doctor check results into a human-readable CLI report.
 *
 * @param {{ ok: boolean, checks: DoctorCheck[] }} report
 * @returns {string}
 */
export function formatDoctorReport(report) {
  const icons = { pass: '[PASS]', warn: '[WARN]', fail: '[FAIL]' };
  const lines = ['Local MCP — Doctor Diagnostics', '------------------------------'];
  for (const c of report.checks) {
    lines.push(`${icons[c.status]} ${c.name}: ${c.detail}`);
  }
  lines.push('--------------------------------------');
  lines.push(report.ok ? 'Overall: READY' : 'Overall: ISSUES FOUND (see [FAIL] items above)');
  return lines.join('\n');
}
