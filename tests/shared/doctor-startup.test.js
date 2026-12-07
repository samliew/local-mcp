// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { formatDoctorReport, runDoctor } from '../../src/shared/doctor.js';
import {
  buildStartupVbsContent,
  getWindowsStartupStatus,
  installWindowsStartup,
  uninstallWindowsStartup,
} from '../../src/shared/startup-installer.js';
import { TailscaleManager } from '../../src/shared/tailscale-manager.js';

describe('Doctor diagnostics and Windows startup installer', () => {
  it('runs doctor diagnostics cleanly with mocked Tailscale status', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-doc-'));
    try {
      const config = parseConfig(
        [
          'doctor',
          '--playwright-port',
          '28931',
          '--proxy-port',
          '28932',
          '--dashboard-port',
          '28933',
          '--data-dir',
          tmpDir,
        ],
        {}
      );
      const tsMgr = new TailscaleManager({
        httpsPort: 443,
        funnelPath: '/browser',
        proxyPort: 28932,
        execFileFn: async (_f, args) => {
          if (args[0] === 'funnel') {
            return {
              stdout: JSON.stringify({
                Web: { 'sam-pc.pigeon-adelie.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9494' } } } },
                AllowFunnel: { 'sam-pc.pigeon-adelie.ts.net:443': true },
              }),
              stderr: '',
            };
          }
          return { stdout: JSON.stringify({ Self: { DNSName: 'sam-pc.pigeon-adelie.ts.net.' } }), stderr: '' };
        },
      });

      const report = await runDoctor(config, { tailscaleManager: tsMgr });
      assert.equal(report.ok, true);
      const formatted = formatDoctorReport(report);
      assert.match(formatted, /\[PASS\] Node\.js runtime/);
      assert.match(formatted, /\[PASS\] sharp screenshot optimizer/);
      assert.match(formatted, /Overall: READY/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('installs and uninstalls hidden-window Windows Startup VBS launcher', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-startup-'));
    try {
      const vbs = buildStartupVbsContent({
        nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
        cliScript: 'C:\\Projects\\local-browser-mcp\\bin\\local-browser-mcp.js',
      });
      assert.match(vbs, /start --daemon/);
      assert.match(vbs, /, 0, False/);

      const beforeStatus = getWindowsStartupStatus({ startupDir: tmpDir });
      assert.equal(beforeStatus.supported, true);
      assert.equal(beforeStatus.enabled, false);

      const installed = await installWindowsStartup({
        cliScript: 'C:\\Projects\\local-browser-mcp\\bin\\local-browser-mcp.js',
        startupDir: tmpDir,
      });
      assert.equal(existsSync(installed.scriptPath), true);
      assert.equal(getWindowsStartupStatus({ startupDir: tmpDir }).enabled, true);
      const content = await readFile(installed.scriptPath, 'utf8');
      assert.match(content, /LocalMCP|local-mcp/);

      const removed = await uninstallWindowsStartup({ startupDir: tmpDir });
      assert.equal(removed.removed, true);
      assert.equal(existsSync(installed.scriptPath), false);
      assert.equal(getWindowsStartupStatus({ startupDir: tmpDir }).enabled, false);

      assert.deepEqual(getWindowsStartupStatus({ platform: 'linux' }), {
        supported: false,
        enabled: false,
        scriptPath: '',
      });

      assert.throws(
        () =>
          buildStartupVbsContent({
            nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
            cliScript: 'C:\\Projects\\local-browser-mcp\\bin\\local-browser-mcp.js',
            extraArgs: ['--no-funnel\r\nMsgBox("pwn")'],
          }),
        /newline or NUL/i
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
