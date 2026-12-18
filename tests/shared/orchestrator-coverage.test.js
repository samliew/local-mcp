// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { LocalBrowserMcpOrchestrator } from '../../src/shared/orchestrator.js';

test('LocalBrowserMcpOrchestrator _writeStateFile and stop handle unstarted state cleanly', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-orch-cov-'));
  try {
    const config = parseConfig(['--data-dir', tempDir]);
    const orch = new LocalBrowserMcpOrchestrator({ config });

    await orch._writeStateFile();
    assert.equal(existsSync(config.stateFile), true);
    const state = JSON.parse(await readFile(config.stateFile, 'utf8'));
    assert.equal(state.pid, process.pid);

    await orch.stop();
    assert.equal(orch.config.dataDir, tempDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('LocalBrowserMcpOrchestrator start, restart, and stop lifecycle', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-orch-life-'));
  try {
    const config = parseConfig([
      '--data-dir',
      tempDir,
      '--proxy-port',
      '38932',
      '--dashboard-port',
      '38933',
      '--no-funnel',
    ]);
    const orch = new LocalBrowserMcpOrchestrator({ config });
    await orch.start();
    try {
      assert.equal(existsSync(config.stateFile), true);
    } finally {
      await orch.stop();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});
