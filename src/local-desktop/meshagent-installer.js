// @ts-check
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { provisionTailscaleMeshCentralCert } from '../../scripts/setup-meshcentral.mjs';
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
  const escaped = cleaned.replace(/'/g, "''");
  return `Start-Process -FilePath '${escaped}' -ArgumentList '${flag}' -Verb RunAs -Wait`;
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
  if (platform === 'win32') {
    const exe =
      opts.filePath ||
      (opts.action === 'uninstall'
        ? WINDOWS_DEFAULT_AGENT_EXE
        : path.join(opts.installersDir, 'meshagent64-LocalMCP.exe'));
    return `powershell -NoProfile -Command "${buildWindowsElevatedCommand(exe, flag)}"`;
  }
  const bin = opts.filePath || path.join(opts.installersDir, 'meshagent');
  if (/[\r\n\0]/.test(bin)) {
    throw new Error('Invalid MeshAgent binary path.');
  }
  const quoted = `'${bin.replace(/'/g, "'\\''")}'`;
  return `chmod +x ${quoted} && sudo ${quoted} ${flag}`;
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
 * }} opts
 * @returns {Promise<string | null>}
 */
export async function findLocalMeshAgentBinary(opts) {
  const platform = opts.platform ?? process.platform;
  const checkExists = opts.existsSyncFn ?? existsSync;
  const readDir = opts.readdirFn ?? readdir;
  const shouldStat = Boolean(opts.lstatFn) || (!opts.existsSyncFn && !opts.readdirFn);
  const statFile = opts.lstatFn ?? lstat;

  if (platform === 'win32' && checkExists(WINDOWS_DEFAULT_AGENT_EXE)) {
    return WINDOWS_DEFAULT_AGENT_EXE;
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
        const t = setTimeout(resolve, intervalMs);
        t.unref?.();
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
 *   pollAttempts?: number,
 *   pollIntervalMs?: number,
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
  const shouldProvisionCert = Boolean(opts.provisionTailscaleCertFn) || !opts.execFileFn;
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

    if (platform !== 'win32') {
      return {
        ok: false,
        statusCode: 409,
        reason: 'manual_elevation_required',
        error: `MeshAgent binary downloaded to ${downloaded.filePath}. Run the command below with sudo to complete installation.`,
        filePath: downloaded.filePath,
        steps: [
          `1. Binary downloaded to ${downloaded.filePath}.`,
          '2. Run the command below in a terminal on this host to install the MeshAgent service:',
        ],
        manualCommand: manualCmd,
        ...(tlsCert ? { tlsCert } : {}),
      };
    }

    const psCmd = `$p = ${buildWindowsElevatedCommand(downloaded.filePath, '-fullinstall')} -PassThru; if ($p.ExitCode -ne 0) { exit $p.ExitCode }`;
    await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      timeout: 120_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });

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
    const msg = redactMeshCentralLog(err instanceof Error ? err.message : String(err), [
      manager.getPaths().loginKeyFile,
    ]);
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
 *   existsSyncFn?: (p: string) => boolean,
 *   readdirFn?: (p: string) => Promise<string[]>,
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

  if (platform !== 'win32') {
    return {
      ok: false,
      statusCode: 409,
      reason: 'manual_elevation_required',
      error: 'Run the command below with sudo on this host to uninstall MeshAgent.',
      filePath: binaryPath,
      steps: ['1. Run the command below in a terminal on this host to remove the MeshAgent service:'],
      manualCommand: manualCmd,
    };
  }

  const runExec = opts.execFileFn ?? defaultExecFile;
  try {
    const psCmd = `$p = ${buildWindowsElevatedCommand(binaryPath, '-fulluninstall')} -PassThru; if ($p.ExitCode -ne 0) { exit $p.ExitCode }`;
    await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      timeout: 120_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });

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
    const keyFile = opts.manager?.getPaths().loginKeyFile;
    const msg = redactMeshCentralLog(err instanceof Error ? err.message : String(err), keyFile ? [keyFile] : []);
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
