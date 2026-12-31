// @ts-check
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactInlineCredentials } from './audit-log.js';
import { runStreamingSubprocess } from './subprocess-runner.js';
import { buildMinimalSubprocessEnv, resolveNpmInvocation } from './update-manager.js';

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PACKAGE_ROOT = path.resolve(SHARED_DIR, '..', '..');
const DEFAULT_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_OUTPUT_LINES = 40;
const MAX_OUTPUT_BUFFER_BYTES = 4 * 1024 * 1024;

export const MAINTENANCE_TARGETS = /** @type {const} */ ([
  'mdm',
  'mdm-helpers',
  'meshagent',
  'cloudflared',
  'npm-deps',
  'playwright',
]);

/** @typedef {(typeof MAINTENANCE_TARGETS)[number]} MaintenanceTargetId */

export const VALID_MAINTENANCE_TARGETS = new Set(/** @type {readonly string[]} */ (MAINTENANCE_TARGETS));

/**
 * @typedef {Object} MaintenanceTargetStatus
 * @property {MaintenanceTargetId} id
 * @property {string} label
 * @property {'sidecar' | 'dependency'} category
 * @property {boolean} installed
 * @property {string | null} version
 * @property {string} detail
 * @property {string} actionLabel
 * @property {boolean} supported
 */

/**
 * @typedef {Object} MaintenanceStatusSnapshot
 * @property {boolean} ok
 * @property {MaintenanceTargetId | null} inFlight
 * @property {MaintenanceTargetStatus[]} targets
 */

/**
 * @typedef {Object} MaintenanceInstallResult
 * @property {boolean} ok
 * @property {number} statusCode
 * @property {MaintenanceTargetId | string} [target]
 * @property {string} [message]
 * @property {string} [output]
 * @property {string} [error]
 * @property {string} [reason]
 * @property {Record<string, unknown>} [details]
 */

/**
 * @typedef {(file: string, args: string[], options: { cwd?: string, env?: NodeJS.ProcessEnv, timeout?: number, windowsHide?: boolean, maxBuffer?: number }) => Promise<{ stdout: string, stderr: string }>} ExecFileRunner
 */

/**
 * Trims and redacts subprocess output to the last `MAX_OUTPUT_LINES` lines.
 *
 * @param {string} stdout
 * @param {string} stderr
 * @returns {string}
 */
export function formatMaintenanceOutput(stdout, stderr) {
  const combined = [stdout || '', stderr || '']
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n');
  if (!combined) return '';
  const redacted = redactInlineCredentials(combined);
  const lines = redacted.split(/\r?\n/);
  if (lines.length <= MAX_OUTPUT_LINES) {
    return lines.join('\n');
  }
  return `… (${lines.length - MAX_OUTPUT_LINES} earlier lines omitted)\n${lines.slice(-MAX_OUTPUT_LINES).join('\n')}`;
}

/**
 * Resolves the Playwright CLI script inside `node_modules` without invoking a shell.
 *
 * @param {string} packageRoot
 * @param {(p: string) => boolean} [existsFn]
 * @returns {string | null}
 */
export function resolvePlaywrightCliPath(packageRoot, existsFn = existsSync) {
  const candidates = [
    path.join(packageRoot, 'node_modules', 'playwright', 'cli.js'),
    path.join(packageRoot, 'node_modules', 'playwright-core', 'cli.js'),
  ];
  for (const candidate of candidates) {
    if (existsFn(candidate)) return candidate;
  }
  return null;
}

/**
 * Checks whether Playwright's default browser cache directory exists on disk.
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, homedirFn?: () => string, existsFn?: (p: string) => boolean }} [opts]
 * @returns {{ cacheDir: string, exists: boolean }}
 */
export function detectPlaywrightBrowserCache(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homedirFn = opts.homedirFn ?? os.homedir;
  const existsFn = opts.existsFn ?? existsSync;
  let cacheDir =
    typeof env.PLAYWRIGHT_BROWSERS_PATH === 'string' && env.PLAYWRIGHT_BROWSERS_PATH.trim()
      ? env.PLAYWRIGHT_BROWSERS_PATH.trim()
      : '';
  if (!cacheDir) {
    const home = homedirFn();
    if (platform === 'win32') {
      const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      cacheDir = path.join(localAppData, 'ms-playwright');
    } else if (platform === 'darwin') {
      cacheDir = path.join(home, 'Library', 'Caches', 'ms-playwright');
    } else {
      cacheDir = path.join(home, '.cache', 'ms-playwright');
    }
  }
  return { cacheDir, exists: existsFn(cacheDir) };
}

/**
 * Coordinates status inspection and safe, shell-free installation/updating of
 * Local MCP sidecars (`mdm`, `mdm-helpers`, `meshagent`, `cloudflared`) and
 * runtime dependencies (`npm-deps`, `playwright`).
 */
export class MaintenanceManager {
  /**
   * @param {{
   *   packageRoot?: string,
   *   execFileFn?: ExecFileRunner,
   *   runSubprocessFn?: typeof runStreamingSubprocess,
   *   existsFn?: (p: string) => boolean,
   *   readFileFn?: typeof readFile,
   *   execPath?: string,
   *   platform?: NodeJS.Platform,
   *   commandTimeoutMs?: number,
   *   getMdmStatus?: () => Promise<{ installed: boolean, version: string | null, detail?: string, supported?: boolean } | null> | ({ installed: boolean, version: string | null, detail?: string, supported?: boolean } | null),
   *   installMdm?: (opts: { isLoopback: boolean, force?: boolean }) => Promise<Record<string, unknown>>,
   *   updateMdmHelpers?: (opts: { isLoopback: boolean }) => Promise<Record<string, unknown>>,
   *   getMeshAgentStatus?: () => Promise<{ installed: boolean, version: string | null, detail?: string, supported?: boolean } | null> | ({ installed: boolean, version: string | null, detail?: string, supported?: boolean } | null),
   *   installMeshAgent?: (opts: { isLoopback: boolean }) => Promise<Record<string, unknown>>,
   *   getCloudflaredStatus?: () => { installed: boolean, binaryPath: string | null, active?: boolean } | null,
   *   installCloudflared?: (opts: { force?: boolean }) => Promise<{ binaryPath: string }>,
   *   auditLog?: import('./audit-log.js').AuditLog | null,
   * }} [options]
   */
  constructor(options = {}) {
    this.packageRoot = path.resolve(options.packageRoot ?? DEFAULT_PACKAGE_ROOT);
    this._execFile = options.execFileFn ?? null;
    this._runStreamingSubprocess = options.runSubprocessFn ?? runStreamingSubprocess;
    this._exists = options.existsFn ?? existsSync;
    this._readFile = options.readFileFn ?? readFile;
    this._execPath = options.execPath ?? process.execPath;
    this._platform = options.platform ?? process.platform;
    this._commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this._getMdmStatus = options.getMdmStatus ?? null;
    this._installMdm = options.installMdm ?? null;
    this._updateMdmHelpers = options.updateMdmHelpers ?? null;
    this._getMeshAgentStatus = options.getMeshAgentStatus ?? null;
    this._installMeshAgent = options.installMeshAgent ?? null;
    this._getCloudflaredStatus = options.getCloudflaredStatus ?? null;
    this._installCloudflared = options.installCloudflared ?? null;
    this._auditLog = options.auditLog ?? null;
    /** @type {MaintenanceTargetId | null} */
    this._activeTarget = null;
    /** @type {{ version: string | null, depCount: number, playwrightVersion: string | null } | null} */
    this._packageSummaryCache = null;
  }

  /**
   * Returns current status for all managed sidecars and runtime dependencies.
   *
   * @returns {Promise<MaintenanceStatusSnapshot>}
   */
  async getStatus() {
    const [mdmInfo, meshInfo, pkgInfo] = await Promise.all([
      this._getMdmStatus ? Promise.resolve(this._getMdmStatus()).catch(() => null) : Promise.resolve(null),
      this._getMeshAgentStatus ? Promise.resolve(this._getMeshAgentStatus()).catch(() => null) : Promise.resolve(null),
      this._readPackageSummary(),
    ]);
    const cfInfo = this._getCloudflaredStatus ? this._getCloudflaredStatus() : null;
    const nodeModulesPresent = this._exists(path.join(this.packageRoot, 'node_modules'));
    const pwCliPath = resolvePlaywrightCliPath(this.packageRoot, this._exists);
    const pwCache = detectPlaywrightBrowserCache({ platform: this._platform, existsFn: this._exists });

    const mdmInstalled = Boolean(mdmInfo?.installed);
    const mdmSupported = mdmInfo ? mdmInfo.supported !== false : Boolean(this._installMdm);
    const meshInstalled = Boolean(meshInfo?.installed);
    const meshSupported = meshInfo ? meshInfo.supported !== false : Boolean(this._installMeshAgent);
    const cfInstalled = Boolean(cfInfo?.installed);
    const cfSupported = Boolean(this._installCloudflared);

    /** @type {MaintenanceTargetStatus[]} */
    const targets = [
      {
        id: 'mdm',
        label: 'MDM Download Sidecar',
        category: 'sidecar',
        installed: mdmInstalled,
        version: mdmInfo?.version ?? null,
        detail:
          mdmInfo?.detail ||
          (mdmInstalled ? `Installed${mdmInfo?.version ? ` (v${mdmInfo.version})` : ''}` : 'Not installed'),
        actionLabel: mdmInstalled ? 'Reinstall / Update' : 'Install MDM',
        supported: mdmSupported,
      },
      {
        id: 'mdm-helpers',
        label: 'MDM Media Helpers (yt-dlp / ffmpeg)',
        category: 'sidecar',
        installed: mdmInstalled,
        version: null,
        detail: mdmInstalled ? 'Managed by MDM CLI (update yt-dlp and ffmpeg helpers)' : 'Install MDM sidecar first',
        actionLabel: 'Update Helpers',
        supported: mdmSupported && Boolean(this._updateMdmHelpers),
      },
      {
        id: 'meshagent',
        label: 'MeshCentral Remote Desktop Agent',
        category: 'sidecar',
        installed: meshInstalled,
        version: meshInfo?.version ?? null,
        detail: meshInfo?.detail || (meshInstalled ? 'Installed on this machine' : 'Not installed'),
        actionLabel: meshInstalled ? 'Reinstall Agent' : 'Install Agent',
        supported: meshSupported,
      },
      {
        id: 'cloudflared',
        label: 'Cloudflare Tunnel (cloudflared)',
        category: 'sidecar',
        installed: cfInstalled,
        version: null,
        detail: cfInstalled
          ? cfInfo?.binaryPath
            ? `Available (${cfInfo.binaryPath})`
            : 'Installed'
          : 'Not downloaded yet',
        actionLabel: cfInstalled ? 'Update Binary' : 'Install cloudflared',
        supported: cfSupported,
      },
      {
        id: 'npm-deps',
        label: 'Node.js Dependencies (npm)',
        category: 'dependency',
        installed: nodeModulesPresent,
        version: pkgInfo.version,
        detail: nodeModulesPresent
          ? `node_modules present (${pkgInfo.depCount} runtime dependencies declared)`
          : 'node_modules missing — run repair',
        actionLabel: nodeModulesPresent ? 'Repair / Update' : 'Install Dependencies',
        supported: true,
      },
      {
        id: 'playwright',
        label: 'Playwright Chromium Browser',
        category: 'dependency',
        installed: Boolean(pwCliPath && pwCache.exists),
        version: pkgInfo.playwrightVersion,
        detail: !pwCliPath
          ? 'Playwright package not found in node_modules (install npm dependencies first)'
          : pwCache.exists
            ? `Browser cache present (${pwCache.cacheDir})`
            : 'Chromium browser not installed yet',
        actionLabel: pwCache.exists ? 'Update Chromium' : 'Install Chromium',
        supported: Boolean(pwCliPath),
      },
    ];

    return {
      ok: true,
      inFlight: this._activeTarget,
      targets,
    };
  }

  /**
   * Executes an install/update/repair operation for a single allowlisted target.
   *
   * @param {string} target
   * @param {{ authorized?: boolean, force?: boolean, clientIp?: string }} [opts]
   * @returns {Promise<MaintenanceInstallResult>}
   */
  async runInstall(target, opts = {}) {
    if (opts.authorized !== true) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'authorization_required',
        error: 'Forbidden: maintenance operations require loopback or enabled LAN access.',
      };
    }
    if (!VALID_MAINTENANCE_TARGETS.has(target)) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'invalid_target',
        error: `Unknown maintenance target "${target}". Allowed targets: ${MAINTENANCE_TARGETS.join(', ')}.`,
      };
    }
    const targetId = /** @type {MaintenanceTargetId} */ (target);
    if (this._activeTarget) {
      return {
        ok: false,
        statusCode: 409,
        reason: 'busy',
        error: `Another maintenance operation ("${this._activeTarget}") is already in progress.`,
      };
    }

    this._activeTarget = targetId;
    const startedAt = Date.now();
    try {
      /** @type {MaintenanceInstallResult} */
      let result;
      if (targetId === 'mdm') {
        result = await this._runMdmInstall(Boolean(opts.force));
      } else if (targetId === 'mdm-helpers') {
        result = await this._runMdmHelpersUpdate();
      } else if (targetId === 'meshagent') {
        result = await this._runMeshAgentInstall();
      } else if (targetId === 'cloudflared') {
        result = await this._runCloudflaredInstall(Boolean(opts.force));
      } else if (targetId === 'npm-deps') {
        result = await this._runNpmDepsInstall();
      } else {
        result = await this._runPlaywrightInstall();
      }

      this._recordAudit(
        targetId,
        opts.clientIp || 'unknown',
        result.ok,
        result.statusCode,
        Date.now() - startedAt,
        result.error
      );
      return { ...result, target: targetId };
    } catch (err) {
      const msg = err instanceof Error ? redactInlineCredentials(err.message) : String(err);
      this._recordAudit(targetId, opts.clientIp || 'unknown', false, 500, Date.now() - startedAt, msg);
      return {
        ok: false,
        statusCode: 500,
        target: targetId,
        error: msg || `Maintenance operation failed for "${targetId}".`,
      };
    } finally {
      this._activeTarget = null;
      this._packageSummaryCache = null;
    }
  }

  /**
   * @param {boolean} force
   * @returns {Promise<MaintenanceInstallResult>}
   */
  async _runMdmInstall(force) {
    if (!this._installMdm) {
      return { ok: false, statusCode: 501, error: 'Local Download (MDM) service is not enabled.' };
    }
    const res = await this._installMdm({ isLoopback: true, force });
    const statusCode = typeof res.statusCode === 'number' ? res.statusCode : res.ok === false ? 400 : 200;
    return {
      ok: res.ok !== false,
      statusCode,
      message: res.ok !== false ? 'MDM sidecar installed/updated successfully.' : undefined,
      error: typeof res.error === 'string' ? res.error : undefined,
      details: res,
    };
  }

  /**
   * @returns {Promise<MaintenanceInstallResult>}
   */
  async _runMdmHelpersUpdate() {
    if (!this._updateMdmHelpers) {
      return { ok: false, statusCode: 501, error: 'Local Download (MDM) service is not enabled.' };
    }
    const res = await this._updateMdmHelpers({ isLoopback: true });
    const statusCode = typeof res.statusCode === 'number' ? res.statusCode : res.ok === false ? 400 : 200;
    return {
      ok: res.ok !== false,
      statusCode,
      message: res.ok !== false ? 'MDM media helpers (yt-dlp / ffmpeg) updated.' : undefined,
      output: typeof res.output === 'string' ? formatMaintenanceOutput(res.output, '') : undefined,
      error: typeof res.error === 'string' ? res.error : undefined,
      details: res,
    };
  }

  /**
   * @returns {Promise<MaintenanceInstallResult>}
   */
  async _runMeshAgentInstall() {
    if (!this._installMeshAgent) {
      return { ok: false, statusCode: 501, error: 'Remote Desktop (MeshCentral) service is not enabled.' };
    }
    const res = await this._installMeshAgent({ isLoopback: true });
    const statusCode = typeof res.statusCode === 'number' ? res.statusCode : res.ok === false ? 400 : 200;
    return {
      ok: res.ok !== false,
      statusCode,
      message: res.ok !== false ? 'MeshCentral Remote Desktop agent installed.' : undefined,
      error: typeof res.error === 'string' ? res.error : undefined,
      details: res,
    };
  }

  /**
   * @param {boolean} force
   * @returns {Promise<MaintenanceInstallResult>}
   */
  async _runCloudflaredInstall(force) {
    if (!this._installCloudflared) {
      return { ok: false, statusCode: 501, error: 'Cloudflare Tunnel manager is not available.' };
    }
    const res = await this._installCloudflared({ force });
    return {
      ok: true,
      statusCode: 200,
      message: `cloudflared binary ready at ${res.binaryPath}.`,
      details: res,
    };
  }

  /**
   * Executes a shell-free subprocess via `runStreamingSubprocess` (streaming + tree-kill + bounded tail),
   * or falls back to the injected `execFileFn` test hook when provided.
   *
   * @param {string} bin
   * @param {string[]} args
   * @param {NodeJS.ProcessEnv} env
   * @param {string} defaultErrMsg
   * @returns {Promise<{ ok: true, stdout: string, stderr: string } | { ok: false, error: string, stdout: string, stderr: string }>}
   */
  async _runSubprocess(bin, args, env, defaultErrMsg) {
    if (this._execFile) {
      try {
        const { stdout, stderr } = await this._execFile(bin, args, {
          cwd: this.packageRoot,
          env,
          timeout: this._commandTimeoutMs,
          windowsHide: true,
          maxBuffer: MAX_OUTPUT_BUFFER_BYTES,
        });
        return { ok: true, stdout, stderr };
      } catch (err) {
        const e = /** @type {Error & { stdout?: string, stderr?: string }} */ (err);
        return {
          ok: false,
          error: redactInlineCredentials(e.message || defaultErrMsg),
          stdout: e.stdout || '',
          stderr: e.stderr || '',
        };
      }
    }
    try {
      const res = await this._runStreamingSubprocess(bin, args, {
        cwd: this.packageRoot,
        env,
        timeoutMs: this._commandTimeoutMs,
        windowsHide: true,
        maxOutputBytes: MAX_OUTPUT_BUFFER_BYTES,
      });
      if (res.exitCode !== 0) {
        const signalNote = res.signal ? ` (signal ${res.signal})` : ` (exit code ${res.exitCode ?? 'unknown'})`;
        return {
          ok: false,
          error: redactInlineCredentials(`${defaultErrMsg}${signalNote}`),
          stdout: res.stdoutTail,
          stderr: res.stderrTail,
        };
      }
      return { ok: true, stdout: res.stdoutTail, stderr: res.stderrTail };
    } catch (err) {
      const e = /** @type {Error & { stdout?: string, stderr?: string }} */ (err);
      return {
        ok: false,
        error: redactInlineCredentials(e.message || defaultErrMsg),
        stdout: e.stdout || '',
        stderr: e.stderr || '',
      };
    }
  }

  /**
   * @returns {Promise<MaintenanceInstallResult>}
   */
  async _runNpmDepsInstall() {
    const invocation = resolveNpmInvocation(['install', '--no-audit', '--no-fund'], {
      platform: this._platform,
      execPath: this._execPath,
      existsFn: this._exists,
    });
    const env = buildMinimalSubprocessEnv(process.env);
    const res = await this._runSubprocess(invocation.bin, invocation.args, env, 'npm install failed.');
    if (res.ok) {
      return {
        ok: true,
        statusCode: 200,
        message: 'Node.js dependencies installed/repaired successfully.',
        output: formatMaintenanceOutput(res.stdout, res.stderr),
      };
    }
    return {
      ok: false,
      statusCode: 500,
      error: res.error,
      output: formatMaintenanceOutput(res.stdout, res.stderr),
    };
  }

  /**
   * @returns {Promise<MaintenanceInstallResult>}
   */
  async _runPlaywrightInstall() {
    const cliPath = resolvePlaywrightCliPath(this.packageRoot, this._exists);
    if (!cliPath) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'playwright_missing',
        error: 'Playwright package not found in node_modules. Run Node.js Dependencies repair first.',
      };
    }
    const env = buildMinimalSubprocessEnv(process.env);
    if (typeof process.env.PLAYWRIGHT_BROWSERS_PATH === 'string' && process.env.PLAYWRIGHT_BROWSERS_PATH.trim()) {
      env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH.trim();
    }
    const res = await this._runSubprocess(
      this._execPath,
      [cliPath, 'install', 'chromium'],
      env,
      'Playwright browser install failed.'
    );
    if (res.ok) {
      return {
        ok: true,
        statusCode: 200,
        message: 'Playwright Chromium browser installed/updated successfully.',
        output: formatMaintenanceOutput(res.stdout, res.stderr),
      };
    }
    return {
      ok: false,
      statusCode: 500,
      error: res.error,
      output: formatMaintenanceOutput(res.stdout, res.stderr),
    };
  }

  /**
   * @returns {Promise<{ version: string | null, depCount: number, playwrightVersion: string | null }>}
   */
  async _readPackageSummary() {
    if (this._packageSummaryCache) return this._packageSummaryCache;
    try {
      const raw = await this._readFile(path.join(this.packageRoot, 'package.json'), 'utf8');
      const parsed = /** @type {{ version?: string, dependencies?: Record<string, string> }} */ (JSON.parse(raw));
      const deps = parsed.dependencies && typeof parsed.dependencies === 'object' ? parsed.dependencies : {};
      this._packageSummaryCache = {
        version: typeof parsed.version === 'string' ? parsed.version : null,
        depCount: Object.keys(deps).length,
        playwrightVersion:
          typeof deps.playwright === 'string'
            ? deps.playwright
            : typeof deps['playwright-core'] === 'string'
              ? deps['playwright-core']
              : null,
      };
      return this._packageSummaryCache;
    } catch {
      return { version: null, depCount: 0, playwrightVersion: null };
    }
  }

  /**
   * @param {MaintenanceTargetId} target
   * @param {string} clientIp
   * @param {boolean} ok
   * @param {number} statusCode
   * @param {number} durationMs
   * @param {string} [error]
   */
  _recordAudit(target, clientIp, ok, statusCode, durationMs, error) {
    if (!this._auditLog || typeof this._auditLog.record !== 'function') return;
    try {
      this._auditLog.record({
        clientIp,
        httpMethod: 'POST',
        transport: 'dashboard',
        path: '/api/maintenance/install',
        rpcMethod: null,
        toolName: 'maintenance:install',
        argsSummary: `target=${target}`,
        statusCode,
        durationMs,
        outcome: ok ? 'allowed' : 'error',
        note: error || null,
      });
    } catch {
      // Best-effort audit logging
    }
  }
}
