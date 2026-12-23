// @ts-check
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { provisionTailscaleMeshCentralCert } from '../../scripts/setup-meshcentral.mjs';
import {
  buildManualElevationCommand,
  classifyElevationError,
  escapePosixSingleQuoted,
  escapePowerShellSingleQuoted,
  runElevated,
} from '../shared/elevation.js';
import { redactMeshCentralLog } from './meshcentral-manager.js';

const execFileAsync = promisify(execFile);

const WINDOWS_DEFAULT_AGENT_EXE = 'C:\\Program Files\\Mesh Agent\\MeshAgent.exe';

/**
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: { timeout?: number, windowsHide?: boolean, maxBuffer?: number }
 * ) => Promise<{ stdout: string, stderr: string }>} InstallerExecRunner
 */

/**
 * @typedef {Object} MeshAgentActionResult
 * @property {boolean} ok
 * @property {number} statusCode
 * @property {string} [reason]
 * @property {string} [error]
 * @property {boolean} [installed]
 * @property {boolean} [uninstalled]
 * @property {string} [filePath]
 * @property {string | null} [localNodeId]
 * @property {boolean} [agentEnrolled]
 * @property {boolean} [agentOnline]
 * @property {string[]} [prerequisites]
 * @property {string[]} [steps]
 * @property {string} [manualCommand]
 * @property {{ provisioned: boolean, updated: boolean, dnsName: string | null, reason: string } | null} [tlsCert]
 */

/**
 * Safely quotes a file path for PowerShell single-quoted string literals and builds
 * an elevated `Start-Process -Verb RunAs -Wait` command for `-fullinstall` or `-fulluninstall`.
 *
 * @param {string} exePath
 * @param {'-fullinstall' | '-fulluninstall'} flag
 * @returns {string}
 */
export function buildWindowsElevatedCommand(exePath, flag) {
  const cleaned = String(exePath ?? '').trim();
  if (!cleaned || /[\r\n\0]/.test(cleaned)) {
    throw new Error('Invalid MeshAgent binary path.');
  }
  if (flag !== '-fullinstall' && flag !== '-fulluninstall') {
    throw new Error(`Unsupported MeshAgent installer flag "${flag}".`);
  }
  const escaped = escapePowerShellSingleQuoted(cleaned);
  return `Start-Process -FilePath ${escaped} -ArgumentList '${flag}' -Verb RunAs -Wait`;
}

/**
 * Builds a copyable manual install/uninstall command for operator guidance modals.
 *
 * @param {{ action: 'install' | 'uninstall', filePath?: string | null, installersDir: string, platform?: NodeJS.Platform }} opts
 * @returns {string}
 */
export function buildManualAgentCommand(opts) {
  const platform = opts.platform ?? process.platform;
  const flag = opts.action === 'install' ? '-fullinstall' : '-fulluninstall';
  const defaultBin =
    platform === 'win32'
      ? opts.action === 'uninstall'
        ? WINDOWS_DEFAULT_AGENT_EXE
        : path.join(opts.installersDir, 'meshagent64-LocalMCP.exe')
      : path.join(opts.installersDir, 'meshagent');
  const filePath = opts.filePath || defaultBin;
  if (/[\r\n\0]/.test(filePath)) {
    throw new Error('Invalid MeshAgent binary path.');
  }
  const manual = buildManualElevationCommand({ kind: 'exec_binary', filePath, args: [flag] }, { platform });
  if (platform === 'win32') {
    return manual.command;
  }
  const quoted = escapePosixSingleQuoted(filePath);
  return `chmod +x ${quoted} && ${manual.command}`;
}

/**
 * Verifies that `candidatePath` is contained within `allowedDir` after canonical `realpath` resolution.
 *
 * @param {string} candidatePath
 * @param {string} allowedDir
 * @param {(p: string) => Promise<string>} realpathFn
 * @returns {Promise<boolean>}
 */
async function isPathWithinDir(candidatePath, allowedDir, realpathFn) {
  try {
    const [realCandidate, realBase] = await Promise.all([realpathFn(candidatePath), realpathFn(allowedDir)]);
    const rel = path.relative(realBase, realCandidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

/**
 * Searches `<meshcentralDir>/installers/` (and on Windows, the default Mesh Agent install path)
 * for an existing MeshAgent executable to invoke for `-fulluninstall`.
 *
 * @param {{
 *   installersDir: string,
 *   platform?: NodeJS.Platform,
 *   existsSyncFn?: (p: string) => boolean,
 *   readdirFn?: (p: string) => Promise<string[]>,
 *   lstatFn?: (p: string) => Promise<{ isSymbolicLink: () => boolean, isFile: () => boolean }>,
 *   realpathFn?: (p: string) => Promise<string>,
 * }} opts
 * @returns {Promise<string | null>}
 */
export async function findLocalMeshAgentBinary(opts) {
  const platform = opts.platform ?? process.platform;
  const checkExists = opts.existsSyncFn ?? existsSync;
  const readDir = opts.readdirFn ?? readdir;
  const shouldStat = Boolean(opts.lstatFn || opts.realpathFn) || (!opts.existsSyncFn && !opts.readdirFn);
  const statFile = opts.lstatFn ?? lstat;
  const resolveReal = opts.realpathFn ?? realpath;

  if (platform === 'win32' && checkExists(WINDOWS_DEFAULT_AGENT_EXE)) {
    if (!shouldStat) {
      return WINDOWS_DEFAULT_AGENT_EXE;
    }
    try {
      const st = await statFile(WINDOWS_DEFAULT_AGENT_EXE);
      if (
        !st.isSymbolicLink() &&
        st.isFile() &&
        (await isPathWithinDir(WINDOWS_DEFAULT_AGENT_EXE, path.dirname(WINDOWS_DEFAULT_AGENT_EXE), resolveReal))
      ) {
        return WINDOWS_DEFAULT_AGENT_EXE;
      }
    } catch {
      // Skip inaccessible or invalid default binary path.
    }
  }

  if (checkExists(opts.installersDir)) {
    try {
      const files = [...(await readDir(opts.installersDir))].sort();
      for (const name of files) {
        const matches = platform === 'win32' ? /^meshagent.*\.exe$/i.test(name) : /^meshagent/i.test(name);
        if (!matches) continue;
        const candidate = path.join(opts.installersDir, name);
        if (shouldStat) {
          try {
            const st = await statFile(candidate);
            if (st.isSymbolicLink() || !st.isFile()) continue;
            if (!(await isPathWithinDir(candidate, opts.installersDir, resolveReal))) continue;
          } catch {
            continue;
          }
        }
        return candidate;
      }
    } catch {
      // Ignore directory read failure.
    }
  }
  return null;
}

/**
 * Maps a failed `runElevated()` result into a structured `MeshAgentActionResult`.
 *
 * @param {'install' | 'uninstall'} action
 * @param {import('../shared/elevation.js').ElevationResult} elevRes
 * @param {string | undefined} keyFile
 * @param {string} fallbackManualCmd
 * @param {{ provisioned: boolean, updated: boolean, dnsName: string | null, reason: string } | null} [tlsCert]
 * @returns {MeshAgentActionResult}
 */
function mapElevationFailure(action, elevRes, keyFile, fallbackManualCmd, tlsCert = null) {
  const rawErr = elevRes.stderr || `Elevation failed (exit code ${elevRes.exitCode ?? 'unknown'}).`;
  const msg = redactMeshCentralLog(rawErr, keyFile ? [keyFile] : []);
  const manualCommand = elevRes.manualCommand || fallbackManualCmd;
  const label = action === 'install' ? 'installation' : 'uninstallation';
  const kind = elevRes.errorKind;

  if (kind === 'cancelled') {
    return {
      ok: false,
      statusCode: 409,
      reason: 'elevation_cancelled',
      error: `MeshAgent ${label} cancelled: OS elevation prompt was dismissed.`,
      steps: elevRes.steps?.length
        ? elevRes.steps
        : [
            '1. Accept the OS elevation prompt when retrying.',
            '2. Or run the manual command below in an elevated terminal on this host:',
          ],
      manualCommand,
      ...(tlsCert ? { tlsCert } : {}),
    };
  }
  if (kind === 'policy_blocked') {
    return {
      ok: false,
      statusCode: 403,
      reason: 'policy_blocked',
      error: `MeshAgent ${label} blocked by OS elevation policy: ${msg}`,
      steps: elevRes.steps?.length
        ? elevRes.steps
        : [
            '1. Contact your administrator if OS elevation is restricted by policy.',
            '2. Or run the manual command below in an elevated terminal:',
          ],
      manualCommand,
      ...(tlsCert ? { tlsCert } : {}),
    };
  }
  if (kind === 'password_required' || kind === 'non_interactive') {
    return {
      ok: false,
      statusCode: 409,
      reason: 'manual_elevation_required',
      error: `MeshAgent ${label} requires manual elevation on this host (${kind}).`,
      steps: elevRes.steps?.length ? elevRes.steps : ['1. Run the command below in an elevated terminal on this host:'],
      manualCommand,
      ...(tlsCert ? { tlsCert } : {}),
    };
  }
  if (kind === 'access_denied') {
    return {
      ok: false,
      statusCode: 403,
      reason: 'access_denied',
      error: `MeshAgent ${label} denied: ${msg}`,
      steps: elevRes.steps?.length
        ? elevRes.steps
        : ['1. Run the command below in an Administrator/root terminal on this host:'],
      manualCommand,
      ...(tlsCert ? { tlsCert } : {}),
    };
  }
  return {
    ok: false,
    statusCode: 500,
    reason: action === 'install' ? 'install_failed' : 'uninstall_failed',
    error: `MeshAgent ${label} failed: ${msg}`,
    steps: elevRes.steps?.length
      ? elevRes.steps
      : [
          '1. Confirm you accepted the OS elevation (UAC) prompt.',
          '2. Verify MeshCentral is RUNNING and retry, or run the manual command below in an elevated terminal:',
        ],
    manualCommand,
    ...(tlsCert ? { tlsCert } : {}),
  };
}

/**
 * Default safe subprocess runner (`shell: false`).
 *
 * @type {InstallerExecRunner}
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
 * Polls `client.listDevices()` briefly until `predicate` matches or attempts are exhausted.
 *
 * @param {import('./meshctrl-client.js').MeshCtrlClient} client
 * @param {(info: { localNodeId: string | null, agentEnrolled: boolean, agentOnline: boolean }) => boolean} predicate
 * @param {number} maxAttempts
 * @param {number} intervalMs
 * @returns {Promise<{ localNodeId: string | null, agentEnrolled: boolean, agentOnline: boolean }>}
 */
async function pollLocalAgentState(client, predicate, maxAttempts, intervalMs) {
  /** @type {{ localNodeId: string | null, agentEnrolled: boolean, agentOnline: boolean }} */
  let latest = { localNodeId: null, agentEnrolled: false, agentOnline: false };
  const attempts = Math.max(1, maxAttempts);
  for (let i = 0; i < attempts; i++) {
    try {
      const devices = await client.listDevices({ forceRefresh: true });
      const localDevices = devices.filter((d) => d.isLocalHost);
      const onlineLocal = localDevices.find((d) => d.online);
      latest = {
        localNodeId: (onlineLocal ?? localDevices[0])?.nodeId ?? null,
        agentEnrolled: localDevices.length > 0,
        agentOnline: Boolean(onlineLocal),
      };
      if (predicate(latest)) return latest;
    } catch {
      // Retry on transient MeshCtrl poll failure.
    }
    if (i < attempts - 1 && intervalMs > 0) {
      await new Promise((resolve) => {
        setTimeout(resolve, intervalMs);
      });
    }
  }
  return latest;
}

/**
 * Performs loopback-only automated one-click MeshAgent enrollment:
 * ensures `"Local MCP"` group, downloads OS binary via `AgentDownload`, triggers
 * native Windows UAC `-fullinstall` (or returns manual elevation command on macOS/Linux),
 * and polls until the local agent connects.
 *
 * @param {{
 *   manager: import('./meshcentral-manager.js').MeshCentralManager | null,
 *   client: import('./meshctrl-client.js').MeshCtrlClient | null,
 *   isLoopback: boolean,
 *   dashboardPort?: number,
 *   platform?: NodeJS.Platform,
 *   tailscaleBin?: string,
 *   provisionTailscaleCertFn?: () => Promise<import('../../scripts/setup-meshcentral.mjs').TailscaleCertProvisionResult>,
 *   execFileFn?: InstallerExecRunner,
 *   runElevatedFn?: typeof runElevated,
 *   elevatedHelper?: import('../shared/elevated-helper.js').ElevatedHelper | null,
 *   pollAttempts?: number,
 *   pollIntervalMs?: number,
 *   skipCertProvision?: boolean,
 * }} opts
 * @returns {Promise<MeshAgentActionResult>}
 */
export async function installLocalMeshAgent(opts) {
  const platform = opts.platform ?? process.platform;
  const dashPort = opts.dashboardPort ?? 8933;
  const installersDir = opts.manager?.getPaths().installersDir ?? path.join(process.cwd(), 'installers');
  const defaultManualCmd = buildManualAgentCommand({ action: 'install', installersDir, platform });

  if (!opts.isLoopback) {
    return {
      ok: false,
      statusCode: 403,
      reason: 'loopback_required',
      error: 'One-click MeshAgent installation is restricted to loopback (127.0.0.1) for security.',
      steps: [
        `1. Open the Local Desktop dashboard directly on this computer at http://127.0.0.1:${dashPort}/desktop.`,
        '2. Click "Install MeshAgent" and accept the OS elevation (UAC) prompt.',
        '3. Or run the manual command below in an elevated terminal on this host:',
      ],
      manualCommand: defaultManualCmd,
    };
  }

  /** @type {string[]} */
  const missing = [];
  const snap = opts.manager?.getSnapshot() ?? null;
  if (!opts.manager || !opts.client) {
    missing.push('MeshCentral service is not initialized on Local Desktop.');
  } else {
    if (!snap?.enabled) {
      missing.push('MeshCentral Service is disabled — enable it in MeshCentral Server Settings first.');
    } else if (snap.state === 'not_installed' || snap.installed === false) {
      missing.push('MeshCentral package is not installed — run npm install first.');
    } else if (snap.state !== 'running') {
      missing.push(
        `MeshCentral Service is currently ${snap.state.toUpperCase()} — wait for RUNNING or click Restart MeshCentral.`
      );
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'prerequisites_missing',
      error: missing[0],
      prerequisites: missing,
      steps: [
        ...missing.map((m, i) => `${i + 1}. ${m}`),
        `${missing.length + 1}. Once MeshCentral is RUNNING, click "Install MeshAgent" again.`,
      ],
      manualCommand: defaultManualCmd,
    };
  }

  const client = /** @type {import('./meshctrl-client.js').MeshCtrlClient} */ (opts.client);
  const manager = /** @type {import('./meshcentral-manager.js').MeshCentralManager} */ (opts.manager);
  const runExec = opts.execFileFn ?? defaultExecFile;
  let manualCmd = defaultManualCmd;

  /** @type {{ provisioned: boolean, updated: boolean, dnsName: string | null, reason: string } | null} */
  let tlsCert = null;
  const shouldProvisionCert = !opts.skipCertProvision && (Boolean(opts.provisionTailscaleCertFn) || !opts.execFileFn);
  if (shouldProvisionCert) {
    try {
      const certRes = opts.provisionTailscaleCertFn
        ? await opts.provisionTailscaleCertFn()
        : typeof manager.provisionTailscaleCert === 'function'
          ? await manager.provisionTailscaleCert({ force: true })
          : await provisionTailscaleMeshCentralCert({
              paths: manager.getPaths(),
              settings: manager.getSettings(),
              tailscaleBin: opts.tailscaleBin,
              force: true,
            });
      tlsCert = {
        provisioned: Boolean(certRes.provisioned),
        updated: Boolean(certRes.updated),
        dnsName: certRes.dnsName ?? null,
        reason: String(certRes.reason || ''),
      };
      if (certRes.provisioned && certRes.updated && typeof manager.restart === 'function') {
        await manager.restart();
      }
    } catch {
      // Best-effort TLS provisioning: never block MeshAgent installation.
    }
  }

  try {
    const postCertSnap = manager.getSnapshot();
    if (postCertSnap.state !== 'running') {
      throw new Error(
        `MeshCentral did not return to running state after TLS certificate reload (state: ${postCertSnap.state}).`
      );
    }
    const group = await client.ensureLocalMcpGroup();
    const downloaded = await client.downloadAgent({ groupId: group.groupId });
    manualCmd = buildManualAgentCommand({
      action: 'install',
      filePath: downloaded.filePath,
      installersDir,
      platform,
    });

    const useElevatedWorker =
      platform === 'win32' &&
      !opts.runElevatedFn &&
      Boolean(opts.elevatedHelper?.hasCapability('desktop.meshagent')) &&
      opts.elevatedHelper?.getStatus().method !== 'direct';
    const elevRes = useElevatedWorker
      ? await (async () => {
          const workerRes = await opts.elevatedHelper?.request(
            'desktop.meshagent.exec',
            { action: 'install', filePath: downloaded.filePath, timeoutMs: 120_000 },
            { timeoutMs: 125_000 }
          );
          return {
            ok: Boolean(workerRes?.ok),
            method: /** @type {'direct'} */ ('direct'),
            exitCode: typeof workerRes?.exitCode === 'number' ? workerRes.exitCode : workerRes?.ok ? 0 : 1,
            stdout: String(workerRes?.stdout ?? ''),
            stderr: String(workerRes?.stderr ?? ''),
            manualCommand: manualCmd,
            steps: [],
            ...(workerRes?.ok ? {} : { errorKind: /** @type {'failed'} */ ('failed') }),
          };
        })()
      : await (opts.runElevatedFn ?? runElevated)(
          {
            kind: 'exec_binary',
            filePath: downloaded.filePath,
            args: ['-fullinstall'],
            ...(opts.execFileFn ? {} : { allowedDirs: [installersDir] }),
          },
          {
            platform,
            execFileFn: runExec,
            timeoutMs: 120_000,
          }
        );

    if (!elevRes.ok) {
      return {
        ...mapElevationFailure('install', elevRes, manager.getPaths().loginKeyFile, manualCmd, tlsCert),
        filePath: downloaded.filePath,
      };
    }

    const polled = await pollLocalAgentState(
      client,
      (info) => info.agentOnline,
      opts.pollAttempts ?? 10,
      opts.pollIntervalMs ?? 1_000
    );
    manager.setLocalNodeInfo(polled);

    return {
      ok: true,
      statusCode: 200,
      installed: true,
      filePath: downloaded.filePath,
      localNodeId: polled.localNodeId,
      agentEnrolled: polled.agentEnrolled,
      agentOnline: polled.agentOnline,
      ...(tlsCert ? { tlsCert } : {}),
    };
  } catch (err) {
    const errorKind = classifyElevationError(err);
    const msg = redactMeshCentralLog(err instanceof Error ? err.message : String(err), [
      manager.getPaths().loginKeyFile,
    ]);
    if (errorKind === 'cancelled') {
      return {
        ok: false,
        statusCode: 409,
        reason: 'elevation_cancelled',
        error: `MeshAgent installation cancelled: ${msg}`,
        steps: [
          '1. Confirm you accepted the OS elevation (UAC) prompt.',
          '2. Or run the manual command below in an elevated terminal:',
        ],
        manualCommand: manualCmd,
      };
    }
    return {
      ok: false,
      statusCode: 500,
      reason: 'install_failed',
      error: `MeshAgent installation failed: ${msg}`,
      steps: [
        '1. Confirm you accepted the OS elevation (UAC) prompt.',
        '2. Verify MeshCentral is RUNNING and retry, or run the manual command below in an Administrator terminal:',
      ],
      manualCommand: manualCmd,
    };
  }
}

/**
 * Performs loopback-only automated one-click MeshAgent uninstallation (`-fulluninstall`).
 *
 * @param {{
 *   manager: import('./meshcentral-manager.js').MeshCentralManager | null,
 *   client: import('./meshctrl-client.js').MeshCtrlClient | null,
 *   isLoopback: boolean,
 *   dashboardPort?: number,
 *   platform?: NodeJS.Platform,
 *   execFileFn?: InstallerExecRunner,
 *   runElevatedFn?: typeof runElevated,
 *   elevatedHelper?: import('../shared/elevated-helper.js').ElevatedHelper | null,
 *   existsSyncFn?: (p: string) => boolean,
 *   readdirFn?: (p: string) => Promise<string[]>,
 *   lstatFn?: (p: string) => Promise<{ isSymbolicLink: () => boolean, isFile: () => boolean }>,
 *   realpathFn?: (p: string) => Promise<string>,
 *   pollAttempts?: number,
 *   pollIntervalMs?: number,
 * }} opts
 * @returns {Promise<MeshAgentActionResult>}
 */
export async function uninstallLocalMeshAgent(opts) {
  const platform = opts.platform ?? process.platform;
  const dashPort = opts.dashboardPort ?? 8933;
  const installersDir = opts.manager?.getPaths().installersDir ?? path.join(process.cwd(), 'installers');
  const defaultManualCmd = buildManualAgentCommand({ action: 'uninstall', installersDir, platform });

  if (!opts.isLoopback) {
    return {
      ok: false,
      statusCode: 403,
      reason: 'loopback_required',
      error: 'One-click MeshAgent uninstallation is restricted to loopback (127.0.0.1) for security.',
      steps: [
        `1. Open the Local Desktop dashboard directly on this computer at http://127.0.0.1:${dashPort}/desktop.`,
        '2. Click "Uninstall MeshAgent" and accept the OS elevation (UAC) prompt.',
        '3. Or run the manual command below in an elevated terminal on this host:',
      ],
      manualCommand: defaultManualCmd,
    };
  }

  let binaryPath = await findLocalMeshAgentBinary({
    installersDir,
    platform,
    existsSyncFn: opts.existsSyncFn,
    readdirFn: opts.readdirFn,
    lstatFn: opts.lstatFn,
    realpathFn: opts.realpathFn,
  });

  if (!binaryPath && opts.client && opts.manager?.getSnapshot().state === 'running') {
    try {
      const dl = await opts.client.downloadAgent();
      binaryPath = dl.filePath;
    } catch {
      // Fall through to missing prerequisite error below.
    }
  }

  if (!binaryPath) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'prerequisites_missing',
      error: 'Could not locate the local MeshAgent binary to run -fulluninstall.',
      prerequisites: ['MeshAgent binary was not found in the default install folder or installers directory.'],
      steps: ['1. Start MeshCentral so Local MCP can download the uninstaller, or run the manual command below:'],
      manualCommand: defaultManualCmd,
    };
  }

  const manualCmd = buildManualAgentCommand({
    action: 'uninstall',
    filePath: binaryPath,
    installersDir,
    platform,
  });

  const runExec = opts.execFileFn ?? defaultExecFile;
  try {
    const allowedDirs =
      platform === 'win32' ? [installersDir, path.dirname(WINDOWS_DEFAULT_AGENT_EXE)] : [installersDir];
    const useElevatedWorker =
      platform === 'win32' &&
      !opts.runElevatedFn &&
      Boolean(opts.elevatedHelper?.hasCapability('desktop.meshagent')) &&
      opts.elevatedHelper?.getStatus().method !== 'direct';
    const elevRes = useElevatedWorker
      ? await (async () => {
          const workerRes = await opts.elevatedHelper?.request(
            'desktop.meshagent.exec',
            { action: 'uninstall', filePath: binaryPath, timeoutMs: 120_000 },
            { timeoutMs: 125_000 }
          );
          return {
            ok: Boolean(workerRes?.ok),
            method: /** @type {'direct'} */ ('direct'),
            exitCode: typeof workerRes?.exitCode === 'number' ? workerRes.exitCode : workerRes?.ok ? 0 : 1,
            stdout: String(workerRes?.stdout ?? ''),
            stderr: String(workerRes?.stderr ?? ''),
            manualCommand: manualCmd,
            steps: [],
            ...(workerRes?.ok ? {} : { errorKind: /** @type {'failed'} */ ('failed') }),
          };
        })()
      : await (opts.runElevatedFn ?? runElevated)(
          {
            kind: 'exec_binary',
            filePath: binaryPath,
            args: ['-fulluninstall'],
            ...(opts.execFileFn ? {} : { allowedDirs }),
          },
          {
            platform,
            execFileFn: runExec,
            timeoutMs: 120_000,
          }
        );

    if (!elevRes.ok) {
      return {
        ...mapElevationFailure('uninstall', elevRes, opts.manager?.getPaths().loginKeyFile, manualCmd),
        filePath: binaryPath,
      };
    }

    let polled = { localNodeId: /** @type {string | null} */ (null), agentEnrolled: false, agentOnline: false };
    if (opts.client && opts.manager?.getSnapshot().state === 'running') {
      polled = await pollLocalAgentState(
        opts.client,
        (info) => !info.agentOnline,
        opts.pollAttempts ?? 5,
        opts.pollIntervalMs ?? 600
      );
      opts.manager.setLocalNodeInfo(polled);
    } else {
      opts.manager?.setLocalNodeInfo(polled);
    }

    if (polled.agentOnline) {
      return {
        ok: false,
        statusCode: 500,
        uninstalled: false,
        error: 'MeshAgent appears to still be online after uninstall.',
        filePath: binaryPath,
        localNodeId: polled.localNodeId,
        agentEnrolled: polled.agentEnrolled,
        agentOnline: polled.agentOnline,
      };
    }

    return {
      ok: true,
      statusCode: 200,
      uninstalled: true,
      filePath: binaryPath,
      localNodeId: polled.localNodeId,
      agentEnrolled: polled.agentEnrolled,
      agentOnline: polled.agentOnline,
    };
  } catch (err) {
    const errorKind = classifyElevationError(err);
    const keyFile = opts.manager?.getPaths().loginKeyFile;
    const msg = redactMeshCentralLog(err instanceof Error ? err.message : String(err), keyFile ? [keyFile] : []);
    if (errorKind === 'cancelled') {
      return {
        ok: false,
        statusCode: 409,
        reason: 'elevation_cancelled',
        error: `MeshAgent uninstallation cancelled: ${msg}`,
        steps: [
          '1. Confirm you accepted the OS elevation (UAC) prompt.',
          '2. Or run the manual command below in an elevated terminal:',
        ],
        manualCommand: manualCmd,
      };
    }
    return {
      ok: false,
      statusCode: 500,
      reason: 'uninstall_failed',
      error: `MeshAgent uninstallation failed: ${msg}`,
      steps: [
        '1. Confirm you accepted the OS elevation (UAC) prompt.',
        '2. Or run the manual command below in an Administrator terminal:',
      ],
      manualCommand: manualCmd,
    };
  }
}
