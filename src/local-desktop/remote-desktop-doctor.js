// @ts-check
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { patchMeshCentral } from '../../scripts/patch-meshcentral.mjs';
import {
  ensureDefaultDeviceGroup,
  inspectMeshCentralWebCert,
  provisionTailscaleMeshCentralCert,
  resolveDefaultMeshCentralBaseDir,
  resolveMeshCentralPaths,
  syncMeshCentralConfigFile,
} from '../../scripts/setup-meshcentral.mjs';
import { buildManualElevationCommand, getSystemPowerShellPath, runElevated } from '../shared/elevation.js';
import { resolveOptionalPackagePath } from '../shared/optional-runtime.js';
import { buildServiceSelfRepairResult, resolvePortConflict } from '../shared/self-repair.js';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';
import { resolveNpmInvocation } from '../shared/update-manager.js';
import { buildManualAgentCommand, installLocalMeshAgent } from './meshagent-installer.js';
import { MESHCENTRAL_NOT_INSTALLED_MESSAGE, redactMeshCentralLog } from './meshcentral-manager.js';

const execFileAsync = promisify(execFile);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const defaultRequire = createRequire(import.meta.url);

const LOGIN_KEY_RE = /^[0-9a-f]{160,}$/i;
const CERT_RENEW_THRESHOLD_DAYS = 14;
const DEFAULT_MESHCENTRAL_PORT = 4430;
const WINDOWS_AGENT_SERVICE_NAME = 'Mesh Agent';
const POSIX_AGENT_SERVICE_NAME = 'meshagent';

/**
 * @typedef {import('../shared/self-repair.js').SelfRepairCheck} SelfRepairCheck
 * @typedef {import('../shared/self-repair.js').PortConflictInfo} PortConflictInfo
 * @typedef {import('../shared/self-repair.js').ServiceSelfRepairResult} ServiceSelfRepairResult
 */

/**
 * @typedef {Object} OsAgentServiceStartResult
 * @property {boolean} installed
 * @property {boolean} attempted
 * @property {boolean} started
 * @property {boolean} [alreadyRunning]
 * @property {boolean} [queryFailed]
 * @property {boolean} [cancelled]
 * @property {import('../shared/elevation.js').ElevationErrorKind} [errorKind]
 * @property {string} [error]
 * @property {string} [manualCommand]
 * @property {string[]} [steps]
 */

/**
 * @typedef {Object} RemoteDesktopDoctorOptions
 * @property {import('./meshcentral-manager.js').MeshCentralManager | null} [manager]
 * @property {import('./meshctrl-client.js').MeshCtrlClient | null} [client]
 * @property {boolean} [isLoopback]
 * @property {number} [dashboardPort]
 * @property {string} [baseDir]
 * @property {import('../../scripts/setup-meshcentral.mjs').MeshCentralPaths} [paths]
 * @property {Partial<import('../shared/settings-store.js').MeshCentralSettings>} [settings]
 * @property {boolean | (() => boolean)} [isPackageInstalled]
 * @property {boolean} [switchPort]
 * @property {boolean} [forceKillPortConflict]
 * @property {(nextPort: number) => Promise<void> | void} [onSwitchPort]
 * @property {Array<number> | Set<number>} [excludePids]
 * @property {NodeJS.Platform} [platform]
 * @property {string} [tailscaleBin]
 * @property {number} [pollAttempts]
 * @property {number} [pollIntervalMs]
 * @property {(text: string, extraSecrets?: string[]) => string} [redactFn]
 * @property {(p: string) => boolean} [existsSyncFn]
 * @property {(p: string, enc: 'utf8') => Promise<string>} [readFileFn]
 * @property {(p: string) => Promise<{ mode: number }>} [statFn]
 * @property {(p: string, mode: number) => Promise<void>} [chmodFn]
 * @property {() => Promise<unknown>} [ensureBootstrappedFn]
 * @property {(paths: import('../../scripts/setup-meshcentral.mjs').MeshCentralPaths, settings?: Partial<import('../shared/settings-store.js').MeshCentralSettings>) => Promise<{ created: boolean, updated: boolean, config: Record<string, unknown> }>} [syncConfigFn]
 * @property {(paths: import('../../scripts/setup-meshcentral.mjs').MeshCentralPaths) => import('../../scripts/setup-meshcentral.mjs').MeshCentralWebCertInfo} [inspectCertFn]
 * @property {(opts: { paths: import('../../scripts/setup-meshcentral.mjs').MeshCentralPaths, settings: Partial<import('../shared/settings-store.js').MeshCentralSettings>, force?: boolean, tailscaleBin?: string }) => Promise<import('../../scripts/setup-meshcentral.mjs').TailscaleCertProvisionResult>} [provisionCertFn]
 * @property {() => Promise<{ created?: boolean, groupName?: string, name?: string, meshId?: string | null, groupId?: string }>} [ensureDefaultGroupFn]
 * @property {(opts: { platform: NodeJS.Platform }) => Promise<OsAgentServiceStartResult>} [startOsServiceFn]
 * @property {(opts: Parameters<typeof installLocalMeshAgent>[0]) => Promise<import('./meshagent-installer.js').MeshAgentActionResult>} [installAgentFn]
 * @property {typeof runElevated} [runElevatedFn]
 * @property {(file: string, args: string[], options: { timeout?: number, windowsHide?: boolean, maxBuffer?: number, cwd?: string }) => Promise<{ stdout: string, stderr: string }>} [execFileFn]
 * @property {boolean} [checkRuntimeDeps]
 * @property {string} [repoRoot]
 * @property {(targetPath?: string) => { exists: boolean, patched: boolean, changes: string[] }} [patchMeshCentralFn]
 * @property {(moduleName: string) => boolean} [checkModuleFn]
 * @property {(file: string, args: string[], options: { timeout?: number, windowsHide?: boolean, maxBuffer?: number, cwd?: string }) => Promise<{ stdout: string, stderr: string }>} [runtimeExecFileFn]
 * @property {(port: number) => Promise<boolean>} [isPortOpenFn]
 * @property {NonNullable<Parameters<typeof resolvePortConflict>[0]['inspectListenersFn']>} [inspectListenersFn]
 * @property {(pid: number) => Promise<void>} [killTreeFn]
 * @property {(port: number) => Promise<number[] | void>} [forceKillPortFn]
 * @property {(port: number, timeoutMs?: number) => Promise<boolean>} [waitPortFreeFn]
 * @property {(startPort: number, opts?: { maxOffset?: number, host?: string, isPortOpenFn?: (port: number) => Promise<boolean> }) => Promise<number | null>} [findNextPortFn]
 * @property {Parameters<typeof resolvePortConflict>[0]['exec']} [exec]
 */

/**
 * Default safe subprocess runner (`shell: false`, `windowsHide: true`).
 *
 * @param {string} file
 * @param {string[]} args
 * @param {{ timeout?: number, windowsHide?: boolean, maxBuffer?: number, cwd?: string }} options
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
async function defaultExecFile(file, args, options) {
  const { stdout, stderr } = await execFileAsync(file, args, {
    env: buildMinimalSubprocessEnv(),
    ...options,
    shell: false,
    encoding: 'utf8',
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

/**
 * Sleeps for `ms` milliseconds without calling `.unref()` on awaited timers.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Converts an unknown error to a concise message string.
 *
 * @param {unknown} err
 * @returns {string}
 */
function errMsg(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Attempts to detect and start an already-installed but stopped local MeshAgent OS service.
 * Uses the shared `runElevated()` helper (never triggers redundant UAC when already elevated;
 * fails fast on non-interactive/Session 0; uses `systemctl` on Linux and `launchctl` on macOS).
 *
 * @param {{
 *   platform: NodeJS.Platform,
 *   execFileFn: NonNullable<RemoteDesktopDoctorOptions['execFileFn']>,
 *   runElevatedFn?: typeof runElevated,
 * }} opts
 * @returns {Promise<OsAgentServiceStartResult>}
 */
export async function defaultStartOsService(opts) {
  const { platform, execFileFn } = opts;
  const elevate = opts.runElevatedFn ?? runElevated;

  if (platform === 'win32') {
    const psExe = getSystemPowerShellPath();
    const checkScript = `$s = Get-Service -Name '${WINDOWS_AGENT_SERVICE_NAME}' -ErrorAction SilentlyContinue; if (-not $s) { 'MISSING' } else { $s.Status.ToString() }`;
    /** @type {{ stdout: string, stderr: string }} */
    let checkRes;
    try {
      checkRes = await execFileFn(psExe, ['-NoProfile', '-NonInteractive', '-Command', checkScript], {
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
    } catch (err) {
      return {
        installed: false,
        queryFailed: true,
        attempted: false,
        started: false,
        error: `Could not query ${WINDOWS_AGENT_SERVICE_NAME} service: ${errMsg(err)}`,
      };
    }

    const status = checkRes.stdout.trim().toUpperCase();
    if (!status || status === 'MISSING') {
      return { installed: false, attempted: false, started: false };
    }
    if (status === 'RUNNING') {
      return { installed: true, attempted: false, started: false, alreadyRunning: true };
    }

    const elevRes = await elevate(
      { kind: 'start_service', serviceName: WINDOWS_AGENT_SERVICE_NAME },
      { platform, execFileFn, windowStyleHidden: true }
    );
    if (elevRes.ok) {
      return { installed: true, attempted: true, started: true };
    }
    return {
      installed: true,
      attempted: true,
      started: false,
      errorKind: elevRes.errorKind,
      cancelled: elevRes.errorKind === 'cancelled',
      error: elevRes.stderr || elevRes.errorKind || `Failed to start ${WINDOWS_AGENT_SERVICE_NAME} service.`,
      manualCommand: elevRes.manualCommand,
      steps: elevRes.steps,
    };
  }

  if (platform === 'darwin') {
    /** @type {{ stdout: string, stderr: string }} */
    let listRes;
    try {
      listRes = await execFileFn('launchctl', ['list', POSIX_AGENT_SERVICE_NAME], {
        timeout: 8_000,
        windowsHide: true,
        maxBuffer: 512 * 1024,
      });
    } catch (err) {
      const msg = errMsg(err);
      if (/could not find service|enoent|113/i.test(msg)) {
        return { installed: false, attempted: false, started: false };
      }
      return {
        installed: false,
        queryFailed: true,
        attempted: false,
        started: false,
        error: `Could not query launchd service ${POSIX_AGENT_SERVICE_NAME}: ${msg}`,
      };
    }
    const out = listRes.stdout;
    if (/"PID"\s*=\s*\d+/.test(out) || /^\d+\s+/m.test(out.trim())) {
      return { installed: true, attempted: false, started: false, alreadyRunning: true };
    }
    const elevRes = await elevate(
      { kind: 'start_service', serviceName: POSIX_AGENT_SERVICE_NAME },
      { platform, execFileFn }
    );
    if (elevRes.ok) {
      return { installed: true, attempted: true, started: true };
    }
    return {
      installed: true,
      attempted: true,
      started: false,
      errorKind: elevRes.errorKind,
      cancelled: elevRes.errorKind === 'cancelled',
      error: elevRes.stderr || `MeshAgent launchd service is stopped.`,
      manualCommand: elevRes.manualCommand,
      steps: elevRes.steps,
    };
  }

  // Linux: systemctl only (never called on darwin/win32)
  const statusRes = await execFileFn('systemctl', ['is-active', POSIX_AGENT_SERVICE_NAME], {
    timeout: 8_000,
    windowsHide: true,
    maxBuffer: 512 * 1024,
  }).catch((err) => ({
    stdout: typeof err?.stdout === 'string' && err.stdout.trim() ? err.stdout : errMsg(err),
    stderr: '',
  }));
  const activeState = statusRes.stdout.trim().toLowerCase();
  if (activeState === 'active') {
    return { installed: true, attempted: false, started: false, alreadyRunning: true };
  }
  const installed = activeState === 'inactive' || activeState === 'failed' || activeState === 'deactivating';
  if (!installed) {
    return { installed: false, attempted: false, started: false };
  }
  const elevRes = await elevate(
    { kind: 'start_service', serviceName: POSIX_AGENT_SERVICE_NAME },
    { platform, execFileFn }
  );
  if (elevRes.ok) {
    return { installed: true, attempted: true, started: true };
  }
  const manual = buildManualElevationCommand(
    { kind: 'start_service', serviceName: POSIX_AGENT_SERVICE_NAME },
    { platform }
  );
  return {
    installed: true,
    attempted: true,
    started: false,
    errorKind: elevRes.errorKind,
    cancelled: elevRes.errorKind === 'cancelled',
    error: elevRes.stderr || `MeshAgent service is ${activeState}.`,
    manualCommand: elevRes.manualCommand || manual.command,
    steps: elevRes.steps?.length ? elevRes.steps : manual.steps,
  };
}

/**
 * Probes `client.listDevices({ forceRefresh: true })` and extracts local-host enrollment info.
 *
 * @param {import('./meshctrl-client.js').MeshCtrlClient} client
 * @returns {Promise<{ localNodeId: string | null, agentEnrolled: boolean, agentOnline: boolean, deviceName: string | null }>}
 */
async function probeLocalNode(client) {
  const devices = await client.listDevices({ forceRefresh: true });
  const localDevices = devices.filter((d) => d.isLocalHost);
  const onlineLocal = localDevices.find((d) => d.online);
  const picked = onlineLocal ?? localDevices[0] ?? null;
  return {
    localNodeId: picked?.nodeId ?? null,
    agentEnrolled: localDevices.length > 0,
    agentOnline: Boolean(onlineLocal),
    deviceName: picked?.name ?? null,
  };
}

/**
 * Polls the local node state until online or attempts are exhausted.
 *
 * @param {import('./meshctrl-client.js').MeshCtrlClient} client
 * @param {number} maxAttempts
 * @param {number} intervalMs
 * @returns {Promise<{ localNodeId: string | null, agentEnrolled: boolean, agentOnline: boolean, deviceName: string | null }>}
 */
async function pollUntilOnline(client, maxAttempts, intervalMs) {
  /** @type {{ localNodeId: string | null, agentEnrolled: boolean, agentOnline: boolean, deviceName: string | null }} */
  let latest = { localNodeId: null, agentEnrolled: false, agentOnline: false, deviceName: null };
  const attempts = Math.max(1, maxAttempts);
  for (let i = 0; i < attempts; i += 1) {
    try {
      latest = await probeLocalNode(client);
      if (latest.agentOnline) return latest;
    } catch {
      // Retry transient poll failures.
    }
    if (i < attempts - 1 && intervalMs > 0) {
      await sleep(intervalMs);
    }
  }
  return latest;
}

/**
 * Reverts MeshCentral-induced `package.json`/`package-lock.json` mutations,
 * re-applies `scripts/patch-meshcentral.mjs`, reinstalls missing optional runtime
 * modules (`sharp`, and `node-windows`/`loadavg-windows` on Windows), and rebuilds
 * generated assets when needed.
 *
 * @param {{
 *   repoRoot: string,
 *   platform: NodeJS.Platform,
 *   existsSyncFn: (p: string) => boolean,
 *   patchMeshCentralFn: (targetPath?: string) => { exists: boolean, patched: boolean, changes: string[] },
 *   checkModuleFn: (moduleName: string) => boolean,
 *   execFileFn: (file: string, args: string[], options: { timeout?: number, windowsHide?: boolean, maxBuffer?: number, cwd?: string }) => Promise<{ stdout: string, stderr: string }>,
 *   cleanupSharpTempFn?: (imgDir: string) => Promise<number>,
 * }} opts
 * @returns {Promise<{ check: SelfRepairCheck, needsRestart: boolean }>}
 */
export async function checkAndRepairRuntimeDeps(opts) {
  const { repoRoot, platform, existsSyncFn, patchMeshCentralFn, checkModuleFn, execFileFn } = opts;
  const actions = /** @type {string[]} */ ([]);
  const issues = /** @type {string[]} */ ([]);
  const errors = /** @type {string[]} */ ([]);
  let revertedPackageFiles = false;
  let reinstalledDeps = false;
  let needsRestart = false;

  // 1. Revert MeshCentral-induced mutations to package.json / package-lock.json
  const hasGitDir = existsSyncFn(path.join(repoRoot, '.git'));
  const hasPackageJson = existsSyncFn(path.join(repoRoot, 'package.json'));
  if (hasGitDir && hasPackageJson) {
    try {
      const diffRes = await execFileFn('git', ['diff', '--', 'package.json'], {
        cwd: repoRoot,
        timeout: 15_000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      const diffText = String(diffRes.stdout ?? '');
      const hasMeshMutation = diffText
        .split(/\r?\n/)
        .some((line) => /^[+-](?![+-])/.test(line) && /node-windows|loadavg-windows|0\.1\.14/.test(line));
      if (hasMeshMutation) {
        issues.push('package.json had MeshCentral-induced dependency mutations');
        const filesToRestore = ['package.json'];
        if (existsSyncFn(path.join(repoRoot, 'package-lock.json'))) {
          filesToRestore.push('package-lock.json');
        }
        await execFileFn('git', ['checkout', '--', ...filesToRestore], {
          cwd: repoRoot,
          timeout: 15_000,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        });
        revertedPackageFiles = true;
        needsRestart = true;
        actions.push(`reverted ${filesToRestore.join(' and ')}`);
      }
    } catch (err) {
      errors.push(`failed to check/revert package.json: ${errMsg(err)}`);
    }
  }

  // 2. Ensure MeshCentral entrypoint patch is applied
  const meshEntry =
    (path.resolve(repoRoot) === DEFAULT_REPO_ROOT
      ? resolveOptionalPackagePath('meshcentral', 'meshcentral.js', { projectRoot: repoRoot })
      : null) ?? path.join(repoRoot, 'node_modules', 'meshcentral', 'meshcentral.js');
  if (existsSyncFn(meshEntry)) {
    try {
      const patchRes = patchMeshCentralFn(meshEntry);
      if (patchRes.patched) {
        issues.push('node_modules/meshcentral/meshcentral.js was unpatched');
        needsRestart = true;
        actions.push(`patched meshcentral.js (${patchRes.changes.join(', ')})`);
      }
    } catch (err) {
      errors.push(`failed to patch meshcentral.js: ${errMsg(err)}`);
    }
  }

  // 3. Check required runtime modules (optional native/Windows deps)
  const requiredModules = platform === 'win32' ? ['sharp', 'node-windows', 'loadavg-windows'] : ['sharp'];
  const missingModules = requiredModules.filter((mod) => !checkModuleFn(mod));
  if (missingModules.length > 0 || revertedPackageFiles) {
    if (missingModules.length > 0) {
      issues.push(`missing/unloadable modules: ${missingModules.join(', ')}`);
    }
    try {
      const imgDir = path.join(repoRoot, 'node_modules', '@img');
      const cleanupTemp =
        opts.cleanupSharpTempFn ??
        (async (dir) => {
          if (!existsSyncFn(dir)) return 0;
          let removed = 0;
          for (const entry of await readdir(dir, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name.startsWith('.sharp-')) {
              await rm(path.join(dir, entry.name), { recursive: true, force: true });
              removed += 1;
            }
          }
          return removed;
        });
      const removedTemp = await cleanupTemp(imgDir);
      if (removedTemp > 0) {
        actions.push(`removed ${removedTemp} stale sharp temp director${removedTemp === 1 ? 'y' : 'ies'}`);
      }

      const npmInstall = resolveNpmInvocation(['install', '--include=optional', '--no-audit', '--no-fund'], {
        platform,
        existsFn: existsSyncFn,
      });
      await execFileFn(npmInstall.bin, npmInstall.args, {
        cwd: repoRoot,
        timeout: 180_000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      });
      reinstalledDeps = true;
      needsRestart = true;
      actions.push('ran npm install --include=optional');

      // Re-apply patch in case npm install replaced meshcentral.js without running postinstall
      if (existsSyncFn(meshEntry)) {
        const rePatch = patchMeshCentralFn(meshEntry);
        if (rePatch.patched) {
          actions.push(`re-patched meshcentral.js (${rePatch.changes.join(', ')})`);
        }
      }

      const stillMissing = requiredModules.filter((mod) => !checkModuleFn(mod));
      if (stillMissing.length > 0) {
        errors.push(`still missing/unloadable after reinstall: ${stillMissing.join(', ')}`);
      }
    } catch (err) {
      errors.push(`npm install --include=optional failed: ${errMsg(err)}`);
    }
  }

  // 4. Rebuild generated assets if necessary (after revert/reinstall or if build:check fails)
  if (hasPackageJson) {
    let needBuild = revertedPackageFiles || reinstalledDeps;
    if (!needBuild) {
      try {
        const buildCheck = resolveNpmInvocation(['run', 'build:check'], { platform, existsFn: existsSyncFn });
        await execFileFn(buildCheck.bin, buildCheck.args, {
          cwd: repoRoot,
          timeout: 60_000,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        });
      } catch {
        needBuild = true;
        issues.push('generated assets are out of date');
      }
    }
    if (needBuild) {
      try {
        const npmBuild = resolveNpmInvocation(['run', 'build'], { platform, existsFn: existsSyncFn });
        await execFileFn(npmBuild.bin, npmBuild.args, {
          cwd: repoRoot,
          timeout: 120_000,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
        });
        actions.push('rebuilt assets (npm run build)');
      } catch (err) {
        errors.push(`npm run build failed: ${errMsg(err)}`);
      }
    }
  }

  if (errors.length > 0) {
    return {
      needsRestart,
      check: {
        id: 'runtime_deps',
        label: 'Runtime dependencies & patch',
        status: 'failed',
        detail: `${errors.join('; ')}.`,
        ...(actions.length > 0 ? { actionTaken: actions.join('; ') } : {}),
      },
    };
  }
  if (actions.length > 0) {
    return {
      needsRestart,
      check: {
        id: 'runtime_deps',
        label: 'Runtime dependencies & patch',
        status: 'fixed',
        detail: `Repaired runtime dependencies (${issues.join('; ')}).`,
        actionTaken: actions.join('; '),
      },
    };
  }
  return {
    needsRestart: false,
    check: {
      id: 'runtime_deps',
      label: 'Runtime dependencies & patch',
      status: 'ok',
      detail: `Required runtime modules (${requiredModules.join(', ')}) and MeshCentral patch are healthy.`,
    },
  };
}

/**
 * Redacts secrets, login keys, and sensitive file paths in a check object.
 *
 * @param {SelfRepairCheck} check
 * @param {(text: string) => string} redact
 * @returns {SelfRepairCheck}
 */
function redactCheck(check, redact) {
  return {
    ...check,
    detail: redact(check.detail),
    ...(check.actionTaken ? { actionTaken: redact(check.actionTaken) } : {}),
  };
}

/**
 * Runs deep ordered diagnostics and auto-repairs for Local Desktop's Remote Plugin
 * (MeshCentral sidecar, configuration/login key, Tailscale TLS certificate, port conflicts,
 * default device group, and local MeshAgent OS service / elevated installation).
 *
 * @param {RemoteDesktopDoctorOptions} [opts]
 * @returns {Promise<ServiceSelfRepairResult>}
 */
export async function diagnoseAndFixRemoteDesktop(opts = {}) {
  const SERVICE_ID = 'desktop';
  const LABEL = 'Local Desktop (Remote Plugin)';
  const platform = opts.platform ?? process.platform;
  const manager = opts.manager ?? null;
  const client = opts.client ?? null;
  const paths =
    opts.paths ?? manager?.getPaths?.() ?? resolveMeshCentralPaths(opts.baseDir ?? resolveDefaultMeshCentralBaseDir());
  const settings = /** @type {Partial<import('../shared/settings-store.js').MeshCentralSettings>} */ ({
    ...(manager?.getSettings?.() ?? {}),
    ...(opts.settings ?? {}),
  });
  const baseRedact = opts.redactFn ?? redactMeshCentralLog;
  /** @param {string} text */
  const redact = (text) => baseRedact(String(text ?? ''), [paths.loginKeyFile]);

  /** @type {SelfRepairCheck[]} */
  const checks = [];
  /** @type {(check: SelfRepairCheck) => void} */
  const pushCheck = (check) => {
    checks.push(redactCheck(check, redact));
  };

  // 1. Loopback guard (fail closed unless explicitly true)
  if (opts.isLoopback !== true) {
    pushCheck({
      id: 'loopback',
      label: 'Loopback access',
      status: 'failed',
      detail: 'Remote Desktop self-repair is restricted to loopback (127.0.0.1).',
    });
    return buildServiceSelfRepairResult(SERVICE_ID, LABEL, checks, {
      statusCode: 403,
      summary: 'Loopback access required for Remote Desktop self-repair.',
    });
  }

  const snap = manager?.getSnapshot?.() ?? null;

  // 2. MeshCentral package availability
  const installed =
    typeof opts.isPackageInstalled === 'function'
      ? Boolean(opts.isPackageInstalled())
      : typeof opts.isPackageInstalled === 'boolean'
        ? opts.isPackageInstalled
        : snap
          ? snap.installed !== false && snap.state !== 'not_installed'
          : true;

  if (!installed) {
    pushCheck({
      id: 'package',
      label: 'MeshCentral package',
      status: 'failed',
      detail: MESHCENTRAL_NOT_INSTALLED_MESSAGE,
    });
    return buildServiceSelfRepairResult(SERVICE_ID, LABEL, checks);
  }

  pushCheck({
    id: 'package',
    label: 'MeshCentral package',
    status: 'ok',
    detail: 'MeshCentral package is installed.',
  });

  // 3. Enabled check (never force-enable)
  const isEnabled = settings.enabled !== undefined ? Boolean(settings.enabled) : (snap?.enabled ?? true);
  if (!isEnabled) {
    pushCheck({
      id: 'enabled',
      label: 'Remote Plugin enabled',
      status: 'warn',
      detail: 'MeshCentral Remote Plugin is disabled in settings. Enable it to start Remote Desktop.',
    });
    return buildServiceSelfRepairResult(SERVICE_ID, LABEL, checks);
  }

  pushCheck({
    id: 'enabled',
    label: 'Remote Plugin enabled',
    status: 'ok',
    detail: 'MeshCentral Remote Plugin is enabled.',
  });

  const checkExists = opts.existsSyncFn ?? existsSync;
  const readUtf8 = opts.readFileFn ?? ((p, enc) => readFile(p, enc));
  const statFile = opts.statFn ?? stat;
  const chmodFile = opts.chmodFn ?? chmod;
  const syncConfig = opts.syncConfigFn ?? syncMeshCentralConfigFile;
  const runBootstrap =
    opts.ensureBootstrappedFn ??
    (manager && typeof manager.ensureBootstrapped === 'function' ? () => manager.ensureBootstrapped() : null);

  let needsRestart = false;

  // 4. config.json, mcp-loginkey.txt format, and POSIX 0600 permissions
  const checkConfigValid = async () => {
    if (!checkExists(paths.configFile)) return false;
    try {
      const rawConfig = await readUtf8(paths.configFile, 'utf8');
      const parsed = JSON.parse(rawConfig);
      return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
    } catch {
      return false;
    }
  };
  const checkKeyValid = async () => {
    if (!checkExists(paths.loginKeyFile)) return false;
    try {
      const rawKey = (await readUtf8(paths.loginKeyFile, 'utf8')).trim();
      return LOGIN_KEY_RE.test(rawKey);
    } catch {
      return false;
    }
  };
  /** @returns {Promise<{ ok: boolean, reason: string | null }>} */
  const checkKeyMode = async () => {
    try {
      const st = await statFile(paths.loginKeyFile);
      const mode = st.mode & 0o777;
      if (mode !== 0o600) {
        return { ok: false, reason: `login key file permissions are ${mode.toString(8).padStart(4, '0')}` };
      }
      return { ok: true, reason: null };
    } catch {
      return { ok: false, reason: 'unable to inspect login key file permissions' };
    }
  };

  try {
    /** @type {string[]} */
    const issues = [];
    /** @type {string[]} */
    const actions = [];

    const configValid = await checkConfigValid();
    if (!configValid) {
      issues.push('config.json is missing or invalid JSON');
    }

    const keyValid = await checkKeyValid();
    if (!keyValid) {
      issues.push('login key file is missing or malformed');
    }

    let keyModeOk = true;
    if (platform !== 'win32' && checkExists(paths.loginKeyFile) && keyValid) {
      const modeRes = await checkKeyMode();
      if (!modeRes.ok) {
        keyModeOk = false;
        issues.push(modeRes.reason ?? 'login key file permissions are not 0600');
      }
    }

    if (issues.length === 0) {
      pushCheck({
        id: 'config_and_key',
        label: 'Config & login key',
        status: 'ok',
        detail: 'MeshCentral config.json and login key are valid.',
      });
    } else {
      /** @type {string[]} */
      const unresolved = [];
      let bootstrappedKey = false;
      if (!keyValid) {
        if (runBootstrap) {
          await runBootstrap();
          bootstrappedKey = true;
          actions.push('re-bootstrapped MeshCentral login key');
          needsRestart = true;
        } else {
          unresolved.push('login key file is missing or malformed (bootstrap unavailable)');
        }
      }
      if (!configValid || !keyValid) {
        await syncConfig(paths, settings);
        actions.push('synced config.json');
        needsRestart = true;
      }
      if (platform !== 'win32' && (!keyModeOk || bootstrappedKey) && checkExists(paths.loginKeyFile)) {
        await chmodFile(paths.loginKeyFile, 0o600);
        actions.push('restricted login key permissions to 0600');
      }

      if (!configValid && !(await checkConfigValid())) {
        unresolved.push('config.json is still missing or invalid after sync');
      }
      const keyOkAfter = keyValid || (bootstrappedKey && (await checkKeyValid()));
      if (!keyValid && bootstrappedKey && !keyOkAfter) {
        unresolved.push('login key file is still missing or malformed after bootstrap');
      }
      if (platform !== 'win32' && !keyModeOk && keyOkAfter) {
        const afterMode = await checkKeyMode();
        if (!afterMode.ok) {
          unresolved.push(afterMode.reason ?? 'login key file permissions are still not 0600');
        }
      }

      if (unresolved.length > 0) {
        pushCheck({
          id: 'config_and_key',
          label: 'Config & login key',
          status: 'failed',
          detail: `Could not fully repair MeshCentral configuration: ${unresolved.join('; ')}.`,
          ...(actions.length > 0 ? { actionTaken: actions.join('; ') } : {}),
        });
      } else {
        pushCheck({
          id: 'config_and_key',
          label: 'Config & login key',
          status: 'fixed',
          detail: `Repaired MeshCentral configuration issues: ${issues.join('; ')}.`,
          actionTaken: actions.join('; ') || 'Repaired config/key files.',
        });
      }
    }
  } catch (err) {
    pushCheck({
      id: 'config_and_key',
      label: 'Config & login key',
      status: 'failed',
      detail: `Failed to validate or repair MeshCentral config/key: ${errMsg(err)}`,
    });
  }

  // 5. TLS web certificate (auto-renew Tailscale cert if expiring <= 14d or missing for *.ts.net)
  const inspectCert = opts.inspectCertFn ?? inspectMeshCentralWebCert;
  const provisionCert =
    opts.provisionCertFn ??
    (manager && typeof manager.provisionTailscaleCert === 'function'
      ? (p) => manager.provisionTailscaleCert({ force: Boolean(p.force) })
      : (p) =>
          provisionTailscaleMeshCentralCert({
            paths: p.paths,
            settings: p.settings,
            force: Boolean(p.force),
            tailscaleBin: p.tailscaleBin,
          }));
  const externalHost = String(settings.externalHost ?? snap?.externalHost ?? '')
    .trim()
    .toLowerCase();

  try {
    const certInfo = inspectCert(paths);
    const isTailscaleHost = externalHost.endsWith('.ts.net');
    const needsCertRenew =
      isTailscaleHost &&
      (!certInfo.exists ||
        typeof certInfo.daysRemaining !== 'number' ||
        certInfo.daysRemaining <= CERT_RENEW_THRESHOLD_DAYS);

    if (needsCertRenew) {
      const certRes = await provisionCert({
        paths,
        settings,
        force: true,
        tailscaleBin: opts.tailscaleBin,
      });
      if (certRes.provisioned && certRes.updated) {
        needsRestart = true;
        pushCheck({
          id: 'tls_cert',
          label: 'TLS certificate',
          status: 'fixed',
          detail: `Renewed Tailscale TLS certificate for ${certRes.dnsName ?? externalHost}.`,
          actionTaken: 'Provisioned updated Tailscale web certificate.',
        });
      } else if (certRes.provisioned) {
        pushCheck({
          id: 'tls_cert',
          label: 'TLS certificate',
          status: 'warn',
          detail: `Tailscale TLS certificate for ${certRes.dnsName ?? externalHost} needs renewal, but provisioning returned no update (${certRes.reason || 'unchanged'}).`,
        });
      } else {
        pushCheck({
          id: 'tls_cert',
          label: 'TLS certificate',
          status: 'warn',
          detail: `Unable to renew Tailscale TLS certificate for ${externalHost}: ${certRes.reason || 'unknown reason'}.`,
        });
      }
    } else if (certInfo.exists) {
      const daysText = typeof certInfo.daysRemaining === 'number' ? ` (${certInfo.daysRemaining}d remaining)` : '';
      pushCheck({
        id: 'tls_cert',
        label: 'TLS certificate',
        status: 'ok',
        detail: `${certInfo.isTailscale ? 'Tailscale' : 'Local'} web certificate present${daysText}.`,
      });
    } else {
      pushCheck({
        id: 'tls_cert',
        label: 'TLS certificate',
        status: 'ok',
        detail: 'No custom external TLS host configured; MeshCentral will manage its local certificate.',
      });
    }
  } catch (err) {
    pushCheck({
      id: 'tls_cert',
      label: 'TLS certificate',
      status: 'warn',
      detail: `TLS certificate check failed: ${errMsg(err)}`,
    });
  }

  // 6. Port conflict check & resolution
  const configuredPort = Number(settings.port ?? snap?.port ?? DEFAULT_MESHCENTRAL_PORT);
  const port =
    Number.isFinite(configuredPort) && configuredPort >= 1 && configuredPort <= 65535
      ? Math.floor(configuredPort)
      : DEFAULT_MESHCENTRAL_PORT;

  /** @type {Set<number>} */
  const excludePids = new Set();
  if (opts.excludePids) {
    for (const pid of opts.excludePids) {
      if (Number.isInteger(pid) && pid > 0) excludePids.add(pid);
    }
  }
  if (snap?.pid && Number.isInteger(snap.pid) && snap.pid > 0) {
    excludePids.add(snap.pid);
  }

  let effectivePort = port;
  /** @type {PortConflictInfo | undefined} */
  let portConflict;

  const portRes = await resolvePortConflict({
    serviceId: SERVICE_ID,
    port,
    label: 'MeshCentral sidecar',
    matchOrphanFn: ({ name, commandLine }) =>
      /node/i.test(name) &&
      /(?:node_modules[/\\]meshcentral\b|(?:^|[\s"'/\\])meshcentral\.js(?:\s|$|["']))/i.test(commandLine),
    excludePids,
    switchPort: Boolean(opts.switchPort),
    forceKillPortConflict: Boolean(opts.forceKillPortConflict),
    onSwitchPort: async (nextPort) => {
      if (opts.onSwitchPort) {
        await opts.onSwitchPort(nextPort);
      } else if (manager && typeof manager.updateSettings === 'function') {
        manager.updateSettings({ port: nextPort });
      }
    },
    ...(opts.isPortOpenFn ? { isPortOpenFn: opts.isPortOpenFn } : {}),
    ...(opts.inspectListenersFn ? { inspectListenersFn: opts.inspectListenersFn } : {}),
    ...(opts.killTreeFn ? { killTreeFn: opts.killTreeFn } : {}),
    ...(opts.forceKillPortFn ? { forceKillPortFn: opts.forceKillPortFn } : {}),
    ...(opts.waitPortFreeFn ? { waitPortFreeFn: opts.waitPortFreeFn } : {}),
    ...(opts.findNextPortFn ? { findNextPortFn: opts.findNextPortFn } : {}),
    ...(opts.exec ? { exec: opts.exec } : {}),
    ...(opts.platform ? { platform: opts.platform } : {}),
  });

  pushCheck(portRes.check);
  if (typeof portRes.switchedPort === 'number') {
    effectivePort = portRes.switchedPort;
    needsRestart = true;
  }
  if (!portRes.resolved) {
    portConflict = portRes.portConflict;
  }

  // 6b. Runtime dependencies, MeshCentral patch, package.json revert & rebuild
  if (opts.checkRuntimeDeps !== false) {
    const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;
    const defaultCheckModule = (/** @type {string} */ mod) => {
      try {
        defaultRequire(mod);
        return true;
      } catch {
        return false;
      }
    };
    const runtimeRes = await checkAndRepairRuntimeDeps({
      repoRoot,
      platform,
      existsSyncFn: checkExists,
      patchMeshCentralFn: opts.patchMeshCentralFn ?? patchMeshCentral,
      checkModuleFn: opts.checkModuleFn ?? defaultCheckModule,
      execFileFn: opts.runtimeExecFileFn ?? defaultExecFile,
    });
    pushCheck(runtimeRes.check);
    if (runtimeRes.needsRestart) {
      needsRestart = true;
    }
  }

  // 7. Sidecar process state / restart
  let sidecarRunning = false;
  if (!portRes.resolved) {
    pushCheck({
      id: 'sidecar_process',
      label: 'MeshCentral sidecar',
      status: 'warn',
      detail: `Skipped MeshCentral restart while port 127.0.0.1:${port} has an unresolved conflict.`,
    });
  } else if (!manager || typeof manager.restart !== 'function') {
    pushCheck({
      id: 'sidecar_process',
      label: 'MeshCentral sidecar',
      status: 'failed',
      detail: 'MeshCentral manager is unavailable.',
    });
  } else {
    const currentState = manager.getSnapshot?.()?.state ?? 'stopped';
    if (currentState !== 'running' || needsRestart) {
      const reason =
        currentState !== 'running' ? `state was ${currentState}` : 'configuration, certificate, or port changed';
      try {
        await manager.restart();
        const afterSnap = manager.getSnapshot?.();
        const portOk = afterSnap?.port === undefined || afterSnap?.port === null || afterSnap.port === effectivePort;
        if (afterSnap?.state === 'running' && portOk) {
          sidecarRunning = true;
          pushCheck({
            id: 'sidecar_process',
            label: 'MeshCentral sidecar',
            status: 'fixed',
            detail: `MeshCentral sidecar is running on 127.0.0.1:${effectivePort}.`,
            actionTaken: `Restarted MeshCentral sidecar (${reason}).`,
          });
        } else if (afterSnap?.state === 'running' && !portOk) {
          pushCheck({
            id: 'sidecar_process',
            label: 'MeshCentral sidecar',
            status: 'failed',
            detail: `MeshCentral sidecar started on unexpected port ${afterSnap.port} instead of ${effectivePort}.`,
          });
        } else {
          pushCheck({
            id: 'sidecar_process',
            label: 'MeshCentral sidecar',
            status: 'failed',
            detail: `MeshCentral sidecar did not reach running state (state: ${afterSnap?.state ?? 'unknown'}${afterSnap?.lastError ? `, error: ${afterSnap.lastError}` : ''}).`,
          });
        }
      } catch (err) {
        pushCheck({
          id: 'sidecar_process',
          label: 'MeshCentral sidecar',
          status: 'failed',
          detail: `Failed to restart MeshCentral sidecar: ${errMsg(err)}`,
        });
      }
    } else {
      sidecarRunning = true;
      pushCheck({
        id: 'sidecar_process',
        label: 'MeshCentral sidecar',
        status: 'ok',
        detail: `MeshCentral sidecar is running on 127.0.0.1:${effectivePort}.`,
      });
    }
  }

  /** @type {string | undefined} */
  let manualCommand;
  /** @type {string[] | undefined} */
  let steps;

  // 8. Default device group
  if (sidecarRunning) {
    const ensureGroup =
      opts.ensureDefaultGroupFn ??
      (client && typeof client.ensureLocalMcpGroup === 'function'
        ? () => client.ensureLocalMcpGroup()
        : () =>
            ensureDefaultDeviceGroup({
              baseDir: paths.baseDir,
              settings: { ...settings, port: effectivePort },
            }));
    try {
      const groupRes = await ensureGroup();
      const created = Boolean(groupRes && groupRes.created);
      const groupName =
        (groupRes && 'groupName' in groupRes && groupRes.groupName) ||
        (groupRes && 'name' in groupRes && groupRes.name) ||
        'Local MCP';
      pushCheck({
        id: 'default_group',
        label: 'Default device group',
        status: created ? 'fixed' : 'ok',
        detail: created
          ? `Created default device group "${groupName}".`
          : `Default device group "${groupName}" exists.`,
        ...(created ? { actionTaken: `Created "${groupName}" group.` } : {}),
      });
    } catch (err) {
      pushCheck({
        id: 'default_group',
        label: 'Default device group',
        status: 'warn',
        detail: `Could not verify default device group: ${errMsg(err)}`,
      });
    }
  }

  // 9. Remote agent (probe -> start OS service -> install/elevate -> poll)
  if (sidecarRunning) {
    if (!client || typeof client.listDevices !== 'function') {
      pushCheck({
        id: 'remote_agent',
        label: 'Local MeshAgent',
        status: 'warn',
        detail: 'MeshCtrl client is unavailable; cannot probe local MeshAgent status.',
      });
    } else {
      const execRunner = opts.execFileFn ?? defaultExecFile;
      const startOsService =
        opts.startOsServiceFn ??
        ((p) =>
          defaultStartOsService({ platform: p.platform, execFileFn: execRunner, runElevatedFn: opts.runElevatedFn }));
      const installAgent = opts.installAgentFn ?? installLocalMeshAgent;
      const pollAttempts = opts.pollAttempts ?? 6;
      const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
      const fallbackManualCmd = redact(
        buildManualAgentCommand({ action: 'install', installersDir: paths.installersDir, platform })
      );

      let probe = {
        localNodeId: /** @type {string | null} */ (null),
        agentEnrolled: false,
        agentOnline: false,
        deviceName: /** @type {string | null} */ (null),
      };
      try {
        probe = await probeLocalNode(client);
      } catch {
        // Proceed to OS service check and install attempt.
      }

      if (probe.agentOnline) {
        manager?.setLocalNodeInfo?.({
          localNodeId: probe.localNodeId,
          agentEnrolled: true,
          agentOnline: true,
        });
        pushCheck({
          id: 'remote_agent',
          label: 'Local MeshAgent',
          status: 'ok',
          detail: `Local MeshAgent is enrolled and online (${probe.deviceName ?? probe.localNodeId ?? 'this host'}).`,
        });
      } else {
        let recoveredByService = false;
        let osStartNote = '';
        /** @type {OsAgentServiceStartResult} */
        let svcRes = { installed: false, attempted: false, started: false };
        try {
          svcRes = await startOsService({ platform });
          if (svcRes.started) {
            const afterStart = await pollUntilOnline(client, pollAttempts, pollIntervalMs);
            probe = afterStart;
            if (afterStart.agentOnline) {
              recoveredByService = true;
              manager?.setLocalNodeInfo?.({
                localNodeId: afterStart.localNodeId,
                agentEnrolled: true,
                agentOnline: true,
              });
              pushCheck({
                id: 'remote_agent',
                label: 'Local MeshAgent',
                status: 'fixed',
                detail: `Local MeshAgent came online (${afterStart.deviceName ?? afterStart.localNodeId ?? 'this host'}).`,
                actionTaken: 'Started stopped local MeshAgent OS service with elevation.',
              });
            } else {
              osStartNote = 'OS service started but agent is still offline; ';
            }
          } else if (svcRes.error) {
            osStartNote = `${svcRes.error} `;
          }
        } catch (err) {
          osStartNote = `OS service start attempt failed (${errMsg(err)}); `;
        }

        if (!recoveredByService) {
          const svcNeedsManualAction =
            svcRes.cancelled ||
            svcRes.errorKind === 'policy_blocked' ||
            svcRes.errorKind === 'non_interactive' ||
            svcRes.errorKind === 'password_required' ||
            svcRes.errorKind === 'access_denied';

          if (svcRes.queryFailed) {
            const queryFallback = buildManualElevationCommand(
              {
                kind: 'start_service',
                serviceName: platform === 'win32' ? WINDOWS_AGENT_SERVICE_NAME : POSIX_AGENT_SERVICE_NAME,
              },
              { platform }
            );
            manualCommand = redact(svcRes.manualCommand || queryFallback.command);
            steps = (svcRes.steps?.length ? svcRes.steps : queryFallback.steps).map(redact);
            pushCheck({
              id: 'remote_agent',
              label: 'Local MeshAgent',
              status: 'warn',
              detail: `${svcRes.error || 'Could not query local MeshAgent service status.'} Skipped automatic re-installation to avoid overwriting an existing agent.`,
            });
          } else if (svcNeedsManualAction) {
            const svcFallback = buildManualElevationCommand(
              {
                kind: 'start_service',
                serviceName: platform === 'win32' ? WINDOWS_AGENT_SERVICE_NAME : POSIX_AGENT_SERVICE_NAME,
              },
              { platform }
            );
            manualCommand = redact(svcRes.manualCommand || svcFallback.command || fallbackManualCmd);
            steps = (
              svcRes.steps?.length
                ? svcRes.steps
                : svcRes.cancelled
                  ? [
                      '1. Accept the OS elevation prompt to start or repair the MeshAgent service.',
                      '2. Or run the manual command below in an elevated terminal on this host:',
                    ]
                  : svcFallback.steps
            ).map(redact);
            const reasonDetail = svcRes.cancelled
              ? 'OS elevation was cancelled while attempting to start the MeshAgent service.'
              : svcRes.errorKind === 'policy_blocked'
                ? 'OS elevation was blocked by system policy while starting the MeshAgent service.'
                : svcRes.errorKind === 'non_interactive'
                  ? 'Automatic elevation is unavailable in a non-interactive session.'
                  : svcRes.errorKind === 'password_required'
                    ? 'Manual elevation is required to start the stopped MeshAgent service.'
                    : `Access denied while starting the MeshAgent service: ${svcRes.error || 'permission denied'}`;
            pushCheck({
              id: 'remote_agent',
              label: 'Local MeshAgent',
              status: 'action_required',
              detail: reasonDetail,
            });
          } else {
            const installRes = await installAgent({
              manager,
              client,
              isLoopback: true,
              dashboardPort: opts.dashboardPort,
              platform,
              tailscaleBin: opts.tailscaleBin,
              pollAttempts,
              pollIntervalMs,
              skipCertProvision: true,
              ...(opts.execFileFn ? { execFileFn: opts.execFileFn } : {}),
              ...(opts.runElevatedFn ? { runElevatedFn: opts.runElevatedFn } : {}),
            });

            if (installRes?.ok && installRes.agentOnline) {
              manager?.setLocalNodeInfo?.({
                localNodeId: installRes.localNodeId ?? null,
                agentEnrolled: Boolean(installRes.agentEnrolled ?? true),
                agentOnline: true,
              });
              pushCheck({
                id: 'remote_agent',
                label: 'Local MeshAgent',
                status: 'fixed',
                detail: 'Installed local MeshAgent and verified it is online.',
                actionTaken: `${osStartNote}Ran elevated MeshAgent installation and confirmed online status.`,
              });
            } else if (installRes?.ok) {
              manager?.setLocalNodeInfo?.({
                localNodeId: installRes.localNodeId ?? null,
                agentEnrolled: Boolean(installRes.agentEnrolled),
                agentOnline: Boolean(installRes.agentOnline),
              });
              pushCheck({
                id: 'remote_agent',
                label: 'Local MeshAgent',
                status: 'warn',
                detail: 'MeshAgent installation completed, but the local host has not reported online yet.',
                actionTaken: 'Ran elevated MeshAgent installation.',
              });
            } else {
              manualCommand = redact(installRes?.manualCommand || fallbackManualCmd);
              steps = (
                Array.isArray(installRes?.steps) && installRes.steps.length > 0
                  ? installRes.steps
                  : [
                      '1. Confirm you accepted the OS elevation (UAC) prompt.',
                      '2. Or run the manual command below in an elevated terminal on this host:',
                    ]
              ).map(redact);
              pushCheck({
                id: 'remote_agent',
                label: 'Local MeshAgent',
                status: 'action_required',
                detail: `${osStartNote}${installRes?.error || 'Local MeshAgent is not online and automatic installation could not complete.'}`,
              });
            }
          }
        }
      }
    }
  }

  return buildServiceSelfRepairResult(SERVICE_ID, LABEL, checks, {
    ...(portConflict ? { portConflict } : {}),
    ...(manualCommand ? { manualCommand } : {}),
    ...(steps ? { steps } : {}),
  });
}
