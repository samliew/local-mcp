// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createTempDir, getFreePort } from '../helpers/test-utils.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_SCRIPT = path.join(REPO_ROOT, 'bin', 'local-mcp.js');

describe('CLI --daemon spawn and stop lifecycle (integration)', () => {
  it('launches --daemon with 0o600 redacted daemon.log and inserts --daemon-child before -- passthrough separator', async (t) => {
    const tmpDir = await createTempDir('lbm-cli-daemon-', t);
    const pwPort = await getFreePort();
    const proxyPort = await getFreePort();
    const dashPort = await getFreePort();
    const argvOutFile = path.join(tmpDir, 'pw-argv.json');
    const mockPwScript = path.join(tmpDir, 'mock-daemon-pw.mjs');

    await writeFile(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({ services: { desktop: { meshcentral: { enabled: false } } } }, null, 2),
      'utf8'
    );

    await writeFile(
      mockPwScript,
      `import { writeFileSync } from 'node:fs';
import http from 'node:http';
writeFileSync(${JSON.stringify(argvOutFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const server = http.createServer((_req, res) => res.end('ok'));
server.listen(port, '127.0.0.1');
`,
      'utf8'
    );

    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          CLI_SCRIPT,
          'start',
          '--daemon',
          '--no-funnel',
          '--no-tray',
          '--no-notify',
          '--no-agent',
          '--playwright-port',
          String(pwPort),
          '--proxy-port',
          String(proxyPort),
          '--dashboard-port',
          String(dashPort),
          '--data-dir',
          tmpDir,
          '--tailscale-bin',
          path.join(tmpDir, 'nonexistent-tailscale-bin'),
          '--playwright-cmd',
          mockPwScript,
          '--',
          '--daemon',
          '--console-level',
          'info',
        ],
        { cwd: REPO_ROOT, windowsHide: true, timeout: 15_000 }
      );

      const keyringJson = JSON.parse(await readFile(path.join(tmpDir, 'keys.json'), 'utf8'));
      const token = String(keyringJson.keys[0].secret).trim();
      assert.ok(stdout.includes(`/mcp/${token}`), 'Interactive banner should display local MCP URL');

      const logPath = path.join(tmpDir, 'logs', 'daemon.log');
      const daemonLog = await readFile(logPath, 'utf8');
      assert.equal(daemonLog.includes(token), false, 'daemon.log must never contain raw secret token');
      assert.match(daemonLog, /\/mcp\/\[REDACTED\]/);
      if (process.platform !== 'win32') {
        const logStat = await stat(logPath);
        assert.equal(logStat.mode & 0o777, 0o600);
      }

      const pwArgv = /** @type {string[]} */ (JSON.parse(await readFile(argvOutFile, 'utf8')));
      assert.ok(pwArgv.includes('--daemon'), 'Passthrough --daemon after -- should reach Playwright');
      assert.ok(pwArgv.includes('--console-level'));
    } finally {
      await execFileAsync(
        process.execPath,
        [
          CLI_SCRIPT,
          'stop',
          '--data-dir',
          tmpDir,
          '--playwright-port',
          String(pwPort),
          '--proxy-port',
          String(proxyPort),
          '--dashboard-port',
          String(dashPort),
          '--tailscale-bin',
          path.join(tmpDir, 'nonexistent-tailscale-bin'),
        ],
        { cwd: REPO_ROOT, windowsHide: true, timeout: 15_000 }
      ).catch(() => {});
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });
});
