// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildStartupVbsContent,
  getWindowsStartupDir,
  getWindowsStartupStatus,
  installWindowsStartup,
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
});
