// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildManualAgentCommand,
  buildWindowsElevatedCommand,
  findLocalMeshAgentBinary,
  installLocalMeshAgent,
  uninstallLocalMeshAgent,
} from '../../src/local-desktop/meshagent-installer.js';

/**
 * @param {{
 *   enabled?: boolean,
 *   installed?: boolean,
 *   state?: string,
 *   postCertState?: string,
 *   hasProvisionMethod?: boolean,
 *   provisionResult?: any,
 *   provisionThrows?: boolean,
 *   restartThrows?: boolean,
 * }} [opts]
 */
function makeManager(opts = {}) {
  let state = opts.state ?? 'running';
  let restarted = false;
  /** @type {any} */
  let lastLocalNodeInfo = null;
  const mgr = {
    getPaths: () => ({
      installersDir: '/tmp/mc/installers',
      loginKeyFile: '/tmp/mc/key.hex',
    }),
    getSettings: () => ({ enabled: opts.enabled ?? true }),
    getSnapshot: () => ({
      enabled: opts.enabled ?? true,
      installed: opts.installed ?? true,
      state,
    }),
    setLocalNodeInfo: (/** @type {any} */ info) => {
      lastLocalNodeInfo = info;
    },
    restart: async () => {
      restarted = true;
      if (opts.restartThrows) throw new Error('restart failed');
      if (opts.postCertState) state = opts.postCertState;
    },
    ...(opts.hasProvisionMethod
      ? {
          provisionTailscaleCert: async () => {
            if (opts.provisionThrows) throw new Error('cert failed');
            return opts.provisionResult ?? { provisioned: true, updated: true, dnsName: 'box.ts.net', reason: 'ok' };
          },
        }
      : {}),
    _getMeta: () => ({ restarted, lastLocalNodeInfo }),
  };
  return mgr;
}

/**
 * @param {{
 *   devicesSeq?: Array<Array<{ nodeId: string, isLocalHost: boolean, online: boolean }> | Error>,
 *   downloadThrows?: boolean,
 *   downloadPath?: string,
 * }} [opts]
 */
function makeClient(opts = {}) {
  let calls = 0;
  const seq = opts.devicesSeq ?? [[{ nodeId: 'node//1', isLocalHost: true, online: true }]];
  return {
    ensureLocalMcpGroup: async () => ({ groupId: 'mesh//1', name: 'Local MCP' }),
    downloadAgent: async () => {
      if (opts.downloadThrows) throw new Error('download failed with /tmp/mc/key.hex');
      return { filePath: opts.downloadPath ?? 'C:\\mc\\meshagent64.exe' };
    },
    listDevices: async () => {
      const idx = Math.min(calls, seq.length - 1);
      calls += 1;
      const item = seq[idx];
      if (item instanceof Error) throw item;
      return item;
    },
  };
}

describe('meshagent-installer branch coverage', () => {
  it('covers buildWindowsElevatedCommand and buildManualAgentCommand validation and platforms', () => {
    assert.throws(() => buildWindowsElevatedCommand('', '-fullinstall'), /Invalid MeshAgent binary path/);
    assert.throws(() => buildWindowsElevatedCommand('C:\\bad\npath.exe', '-fullinstall'), /Invalid MeshAgent/);
    assert.throws(
      () => buildWindowsElevatedCommand('C:\\agent.exe', /** @type {any} */ ('-badflag')),
      /Unsupported MeshAgent installer flag/
    );

    const escaped = buildWindowsElevatedCommand("C:\\O'Brien\\agent.exe", '-fulluninstall');
    assert.match(escaped, /O''Brien/);
    assert.match(escaped, /-fulluninstall/);

    const winInstall = buildManualAgentCommand({
      action: 'install',
      installersDir: 'C:\\mc\\installers',
      platform: 'win32',
    });
    assert.match(winInstall, /Start-Process/);
    assert.match(winInstall, /meshagent64-LocalMCP\.exe/);

    const winUninstall = buildManualAgentCommand({
      action: 'uninstall',
      installersDir: 'C:\\mc\\installers',
      platform: 'win32',
    });
    assert.match(winUninstall, /Program Files\\Mesh Agent\\MeshAgent\.exe/);

    const linuxInstall = buildManualAgentCommand({
      action: 'install',
      filePath: "/opt/it's/meshagent",
      installersDir: '/opt/mc',
      platform: 'linux',
    });
    assert.match(linuxInstall, /chmod \+x/);
    assert.match(linuxInstall, /sudo/);

    assert.throws(
      () =>
        buildManualAgentCommand({
          action: 'install',
          filePath: '/opt/bad\nbin',
          installersDir: '/opt/mc',
          platform: 'linux',
        }),
      /Invalid MeshAgent binary path/
    );
  });

  it('covers findLocalMeshAgentBinary across win32, linux, symlink/stat errors, and readdir errors', async () => {
    // Windows default install path hit
    const winDefault = await findLocalMeshAgentBinary({
      installersDir: 'C:\\mc',
      platform: 'win32',
      existsSyncFn: (p) => p.includes('Program Files'),
    });
    assert.match(String(winDefault), /MeshAgent\.exe$/);

    // Symlink skipped, stat throws skipped, regular file matched
    const linuxFound = await findLocalMeshAgentBinary({
      installersDir: '/opt/installers',
      platform: 'linux',
      existsSyncFn: () => true,
      readdirFn: async () => ['readme.txt', 'meshagent-link', 'meshagent-err', 'meshagent-good'],
      lstatFn: async (p) => {
        if (p.endsWith('meshagent-link')) {
          return { isSymbolicLink: () => true, isFile: () => false };
        }
        if (p.endsWith('meshagent-err')) {
          throw new Error('EACCES');
        }
        return { isSymbolicLink: () => false, isFile: () => true };
      },
      realpathFn: async (p) => p,
    });
    assert.match(String(linuxFound), /meshagent-good$/);

    // Directory read failure returns null
    const errRes = await findLocalMeshAgentBinary({
      installersDir: '/opt/installers',
      platform: 'linux',
      existsSyncFn: () => true,
      readdirFn: async () => {
        throw new Error('ENOENT');
      },
    });
    assert.equal(errRes, null);
  });

  it('covers installLocalMeshAgent loopback, prerequisites, TLS cert reload, non-win32, win32 polling, and failures', async () => {
    // Non-loopback
    const nonLoop = await installLocalMeshAgent({
      manager: null,
      client: null,
      isLoopback: false,
      platform: 'linux',
    });
    assert.equal(nonLoop.statusCode, 403);
    assert.equal(nonLoop.reason, 'loopback_required');

    // Missing manager/client
    const noMgr = await installLocalMeshAgent({
      manager: null,
      client: null,
      isLoopback: true,
      platform: 'win32',
    });
    assert.equal(noMgr.statusCode, 409);
    assert.equal(noMgr.reason, 'prerequisites_missing');

    // Disabled / not installed / stopped
    const disabled = await installLocalMeshAgent({
      manager: /** @type {any} */ (makeManager({ enabled: false })),
      client: /** @type {any} */ (makeClient()),
      isLoopback: true,
      platform: 'win32',
    });
    assert.equal(disabled.statusCode, 409);

    const notInstalled = await installLocalMeshAgent({
      manager: /** @type {any} */ (makeManager({ enabled: true, installed: false, state: 'not_installed' })),
      client: /** @type {any} */ (makeClient()),
      isLoopback: true,
      platform: 'win32',
    });
    assert.equal(notInstalled.statusCode, 409);

    const stopped = await installLocalMeshAgent({
      manager: /** @type {any} */ (makeManager({ enabled: true, state: 'stopped' })),
      client: /** @type {any} */ (makeClient()),
      isLoopback: true,
      platform: 'win32',
    });
    assert.equal(stopped.statusCode, 409);

    // TLS cert reload causes non-running post-cert state -> 500
    const postCertFail = await installLocalMeshAgent({
      manager: /** @type {any} */ (makeManager({ postCertState: 'stopped' })),
      client: /** @type {any} */ (makeClient()),
      isLoopback: true,
      platform: 'win32',
      provisionTailscaleCertFn: /** @type {any} */ (
        async () => ({
          provisioned: true,
          updated: true,
          dnsName: 'host.ts.net',
          reason: 'updated',
          certPath: null,
          keyPath: null,
        })
      ),
      execFileFn: async () => ({ stdout: '', stderr: '' }),
    });
    assert.equal(postCertFail.statusCode, 500);
    assert.match(String(postCertFail.error), /did not return to running state/);

    // Non-win32 returns manual_elevation_required when sudo -n requires password and session is non-interactive
    const linuxRes = await installLocalMeshAgent({
      manager: /** @type {any} */ (makeManager()),
      client: /** @type {any} */ (makeClient({ downloadPath: '/tmp/mc/meshagent' })),
      isLoopback: true,
      platform: 'linux',
      provisionTailscaleCertFn: async () => {
        throw new Error('best-effort cert failure');
      },
      execFileFn: async (file) => {
        if (file === 'sudo') {
          const err = new Error('sudo: a password is required');
          throw Object.assign(err, { code: 1, stderr: 'sudo: a password is required' });
        }
        return { stdout: '', stderr: '' };
      },
      runElevatedFn: undefined,
    });
    assert.equal(linuxRes.statusCode, 409);
    assert.equal(linuxRes.reason, 'manual_elevation_required');

    // Win32 happy path with transient poll error + delayed online
    const mgr = makeManager();
    /** @type {(file: string, args: string[]) => Promise<{ stdout: string, stderr: string }>} */
    const winRunAsExec = async (_file, args) => {
      const idx = args.indexOf('-EncodedCommand');
      if (idx !== -1 && typeof args[idx + 1] === 'string') {
        const decoded = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
        if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
        if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const winOk = await installLocalMeshAgent({
      manager: /** @type {any} */ (mgr),
      client: /** @type {any} */ (
        makeClient({
          devicesSeq: [
            new Error('transient'),
            [{ nodeId: 'node//1', isLocalHost: true, online: false }],
            [{ nodeId: 'node//1', isLocalHost: true, online: true }],
          ],
        })
      ),
      isLoopback: true,
      platform: 'win32',
      execFileFn: winRunAsExec,
      pollAttempts: 3,
      pollIntervalMs: 1,
    });
    assert.equal(winOk.ok, true);
    assert.equal(winOk.agentOnline, true);
    assert.equal(mgr._getMeta().lastLocalNodeInfo.localNodeId, 'node//1');
  });

  it('covers uninstallLocalMeshAgent fallback download, missing binary, non-win32, still-online, and exec failure', async () => {
    // Non-loopback
    const nonLoop = await uninstallLocalMeshAgent({
      manager: null,
      client: null,
      isLoopback: false,
      platform: 'win32',
    });
    assert.equal(nonLoop.statusCode, 403);

    // Binary missing & fallback download fails -> 409
    const missing = await uninstallLocalMeshAgent({
      manager: /** @type {any} */ (makeManager()),
      client: /** @type {any} */ (makeClient({ downloadThrows: true })),
      isLoopback: true,
      platform: 'win32',
      existsSyncFn: () => false,
    });
    assert.equal(missing.statusCode, 409);
    assert.equal(missing.reason, 'prerequisites_missing');

    // Binary downloaded via fallback on linux -> manual_elevation_required when sudo -n requires password
    const linuxManual = await uninstallLocalMeshAgent({
      manager: /** @type {any} */ (makeManager()),
      client: /** @type {any} */ (makeClient({ downloadPath: '/tmp/mc/meshagent' })),
      isLoopback: true,
      platform: 'linux',
      existsSyncFn: () => false,
      execFileFn: async (file) => {
        if (file === 'sudo') {
          throw Object.assign(new Error('sudo: a password is required'), {
            code: 1,
            stderr: 'sudo: a password is required',
          });
        }
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(linuxManual.statusCode, 409);
    assert.equal(linuxManual.reason, 'manual_elevation_required');

    /** @type {(file: string, args: string[]) => Promise<{ stdout: string, stderr: string }>} */
    const winUninstallExec = async (_file, args) => {
      const idx = args.indexOf('-EncodedCommand');
      if (idx !== -1 && typeof args[idx + 1] === 'string') {
        const decoded = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
        if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
        if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    // Win32 uninstall but agent remains online -> 500
    const stillOnline = await uninstallLocalMeshAgent({
      manager: /** @type {any} */ (makeManager()),
      client: /** @type {any} */ (
        makeClient({ devicesSeq: [[{ nodeId: 'node//1', isLocalHost: true, online: true }]] })
      ),
      isLoopback: true,
      platform: 'win32',
      existsSyncFn: (p) => p.includes('Program Files'),
      execFileFn: winUninstallExec,
      pollAttempts: 1,
      pollIntervalMs: 0,
    });
    assert.equal(stillOnline.ok, false);
    assert.equal(stillOnline.statusCode, 500);
    assert.equal(stillOnline.uninstalled, false);

    // Win32 uninstall when manager stopped (skips polling) -> 200
    const stoppedOk = await uninstallLocalMeshAgent({
      manager: /** @type {any} */ (makeManager({ state: 'stopped' })),
      client: null,
      isLoopback: true,
      platform: 'win32',
      existsSyncFn: (p) => p.includes('Program Files'),
      execFileFn: winUninstallExec,
    });
    assert.equal(stoppedOk.ok, true);
    assert.equal(stoppedOk.uninstalled, true);

    // Win32 exec failure -> 500 uninstall_failed
    const execFail = await uninstallLocalMeshAgent({
      manager: /** @type {any} */ (makeManager()),
      client: null,
      isLoopback: true,
      platform: 'win32',
      existsSyncFn: (p) => p.includes('Program Files'),
      execFileFn: async (_file, args) => {
        const idx = args.indexOf('-EncodedCommand');
        if (idx !== -1 && typeof args[idx + 1] === 'string') {
          const decoded = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
        }
        throw new Error('Unexpected elevation failure');
      },
    });
    assert.equal(execFail.ok, false);
    assert.equal(execFail.statusCode, 500);
    assert.equal(execFail.reason, 'uninstall_failed');
  });
});
