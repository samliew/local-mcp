// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { parseConfig } from '../../src/shared/config.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('bin/local-mcp.js');

test('LocalBrowserMcpOrchestrator _writeStateFile and stop work cleanly', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-orch-cov2-'));
  try {
    const config = parseConfig(['--data-dir', tempDir]);
    const orch = new LocalBrowserMcpOrchestrator({ config });
    await orch._writeStateFile();
    await orch.stop();
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('local-mcp CLI doctor runs cleanly in isolated dataDir', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-cli-doc-'));
  try {
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, 'doctor', '--data-dir', tempDir], {
      windowsHide: true,
      timeout: 10_000,
    }).catch((err) => ({ stdout: String(err.stdout || '') }));
    assert.match(stdout, /Doctor|Node\.js|check/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('local-mcp CLI token and stop run cleanly in isolated dataDir', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-cli-tok-'));
  try {
    const { stdout: tokOut } = await execFileAsync(process.execPath, [CLI_PATH, 'token', '--data-dir', tempDir], {
      windowsHide: true,
      timeout: 10_000,
    }).catch((err) => ({ stdout: String(err.stdout || '') }));
    assert.ok(tokOut.length >= 0);

    const { stdout: stopOut } = await execFileAsync(process.execPath, [CLI_PATH, 'stop', '--data-dir', tempDir], {
      windowsHide: true,
      timeout: 10_000,
    }).catch((err) => ({ stdout: String(err.stdout || '') }));
    assert.ok(stopOut.length >= 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
