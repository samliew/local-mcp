// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('bin/local-mcp.js');

test('local-mcp CLI --help prints usage and exits 0', async () => {
  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, '--help'], {
    windowsHide: true,
    timeout: 10_000,
  });
  assert.match(stdout, /local-mcp/i);
  assert.match(stdout, /start/i);
  assert.match(stdout, /status/i);
});

test('local-mcp CLI unknown command exits non-zero', async () => {
  await assert.rejects(
    () =>
      execFileAsync(process.execPath, [CLI_PATH, 'unknown-subcommand-xyz'], {
        windowsHide: true,
        timeout: 10_000,
      }),
    (/** @type {any} */ err) => err.code !== 0
  );
});

test('local-mcp CLI status reports RUNNING or NOT RUNNING', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-cli-status-'));
  try {
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, 'status'], {
      windowsHide: true,
      timeout: 10_000,
      env: { ...process.env, LOCAL_MCP_DATA_DIR: tempDir },
    });
    assert.match(stdout, /Local MCP:\s+(RUNNING|NOT RUNNING|STOPPED)/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
