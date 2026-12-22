// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildStartupVbsContent,
  getWindowsStartupDir,
  getWindowsStartupStatus,
  installWindowsStartup,
  buildElevatedWorkerTaskInstallScript,
  getElevatedWorkerTaskStatus,
  getWorkerPolicyPath,
  installElevatedWorkerTask,
  readWorkerPolicy,
  uninstallElevatedWorkerTask,
  uninstallWindowsStartup,
} from '../../src/shared/startup-installer.js';

describe('startup-installer branch coverage', () => {
  it('covers getWindowsStartupDir, getWindowsStartupStatus, buildStartupVbsContent, install, and uninstall', async () => {
    const dirWithEnv = getWindowsStartupDir({ APPDATA: 'C:\\Users\\Sam\\AppData\\Roaming' });
    assert.match(dirWithEnv, /Startup$/);
    const dirFallback = getWindowsStartupDir({});
    assert.match(dirFallback, /Startup$/);

    const unsupported = getWindowsStartupStatus({ platform: 'linux' });
    assert.equal(unsupported.supported, false);

    assert.throws(() => buildStartupVbsContent({ nodeBin: 'node\n.exe', cliScript: 'cli.js' }), /newline or NUL/);
    const vbs = buildStartupVbsContent({
      nodeBin: 'C:\\Program Files\\node.exe',
      cliScript: 'C:\\app\\cli.js',
      extraArgs: ['--no-funnel', '', 'arg with spaces', 'quote"arg'],
    });
    assert.match(vbs, /WshShell\.Run/);

    if (process.platform !== 'win32') {
      await assert.rejects(() => installWindowsStartup({ cliScript: 'cli.js' }), /Windows \(win32\) only/);
    }

    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-startup-')));
    try {
      const before = getWindowsStartupStatus({ startupDir: tmpDir });
      assert.equal(before.supported, true);
      assert.equal(before.enabled, false);

      const missingRemove = await uninstallWindowsStartup({ startupDir: tmpDir });
      assert.equal(missingRemove.removed, false);

      const installed = await installWindowsStartup({ cliScript: 'bin/local-mcp.js', startupDir: tmpDir });
      assert.match(installed.scriptPath, /LocalMCP\.vbs$/);
      assert.equal(getWindowsStartupStatus({ startupDir: tmpDir }).enabled, true);

      const removed = await uninstallWindowsStartup({ startupDir: tmpDir });
      assert.equal(removed.removed, true);
      assert.equal(getWindowsStartupStatus({ startupDir: tmpDir }).enabled, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers elevated worker Scheduled Task and worker-policy.json helpers', async () => {
    assert.match(getWorkerPolicyPath({ ProgramData: 'D:\\ProgramData' }), /worker-policy\.json$/);

    const nonWinStatus = await getElevatedWorkerTaskStatus({ platform: 'linux' });
    assert.equal(nonWinStatus.supported, false);
    assert.equal(nonWinStatus.installed, false);

    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-pol-')));
    try {
      const polPath = path.join(tmpDir, 'worker-policy.json');
      assert.equal(await readWorkerPolicy({ policyPath: polPath }), null);

      await writeFile(polPath, '{bad json', 'utf8');
      assert.equal(await readWorkerPolicy({ policyPath: polPath }), null);

      await writeFile(
        polPath,
        JSON.stringify({
          version: 1,
          nodePath: 'C:\\Program Files\\nodejs\\node.exe',
          workerScriptPath: 'C:\\repo\\src\\shared\\elevated-worker.js',
          maxCapabilities: ['desktop.input', 'desktop.window', 'invalid.cap'],
        }),
        'utf8'
      );
      const parsed = await readWorkerPolicy({ policyPath: polPath });
      assert.ok(parsed);
      assert.deepEqual(parsed.maxCapabilities, ['desktop.input', 'desktop.window']);

      const installedStatus = await getElevatedWorkerTaskStatus({
        platform: 'win32',
        policyPath: polPath,
        execFileFn: async () => ({ stdout: 'TaskName: LocalMCP-ElevatedWorker' }),
      });
      assert.equal(installedStatus.supported, true);
      assert.equal(installedStatus.installed, true);
      assert.equal(installedStatus.allowElevatedTerminal, false);

      const script = buildElevatedWorkerTaskInstallScript({
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        workerScriptPath: 'C:\\repo\\src\\shared\\elevated-worker.js',
        policyPath: polPath,
        maxCapabilities: ['desktop.input'],
      });
      assert.match(script, /Register-ScheduledTask/);
      assert.match(script, /icacls\.exe/);

      const installRes = await installElevatedWorkerTask({
        platform: 'win32',
        workerScriptPath: 'C:\\repo\\src\\shared\\elevated-worker.js',
        policyPath: polPath,
        allowElevatedTerminal: true,
        runElevatedFn: async () => ({
          ok: true,
          method: 'runas',
          exitCode: 0,
          stdout: '',
          stderr: '',
          manualCommand: '',
          steps: [],
        }),
      });
      assert.equal(installRes.ok, true);
      assert.ok(installRes.maxCapabilities.includes('terminal.exec'));

      const uninstRes = await uninstallElevatedWorkerTask({
        platform: 'win32',
        policyPath: polPath,
        runElevatedFn: async () => ({
          ok: true,
          method: 'runas',
          exitCode: 0,
          stdout: '',
          stderr: '',
          manualCommand: '',
          steps: [],
        }),
      });
      assert.equal(uninstRes.ok, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
