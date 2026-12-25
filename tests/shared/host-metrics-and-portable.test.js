// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { resolveDataDir } from '../../src/shared/config.js';
import { collectHostMetrics, resetHostMetricsCache } from '../../src/shared/host-metrics.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('Phase 7 — Host Metrics & Portable Data Mode', () => {
  it('returns strictly numeric host metrics and handles fs.statfs failure gracefully', async () => {
    resetHostMetricsCache();
    const snap = await collectHostMetrics({ cacheMs: 0 });
    assert.equal(typeof snap.cpuPct, 'number');
    assert.ok(snap.cpuPct >= 0 && snap.cpuPct <= 100);
    assert.equal(typeof snap.memUsedBytes, 'number');
    assert.equal(typeof snap.memTotalBytes, 'number');
    assert.ok(snap.memTotalBytes > 0);
    assert.equal(Array.isArray(snap.loadAvg), true);
    assert.equal(snap.loadAvg.length, 3);
    assert.equal(typeof snap.uptimeSec, 'number');
    assert.ok(snap.diskUsedPct === null || (typeof snap.diskUsedPct === 'number' && snap.diskUsedPct >= 0));

    resetHostMetricsCache();
    const fallbackSnap = await collectHostMetrics({
      cacheMs: 0,
      statfsFn: async () => {
        throw new Error('ENOSYS');
      },
    });
    assert.equal(fallbackSnap.diskUsedPct, null);
  });

  it('detects portable ./data directory unless overridden by LOCAL_MCP_DATA_DIR or --data-dir', async (t) => {
    const tmpRoot = await createTempDir('lmcp-portable-', t);
    // Without ./data, defaults to ~/.local-mcp (portableMode: false)
    const defRes = resolveDataDir({ mainArgs: [], env: {}, installRoot: tmpRoot });
    assert.equal(defRes.portableMode, false);

    // Create <installRoot>/data -> portableMode: true
    const portableDir = path.join(tmpRoot, 'data');
    await mkdir(portableDir, { recursive: true });
    const portRes = resolveDataDir({ mainArgs: [], env: {}, installRoot: tmpRoot });
    assert.equal(portRes.portableMode, true);
    assert.equal(portRes.dataDir, portableDir);

    // Explicit env overrides portable mode
    const envDir = path.join(tmpRoot, 'custom-env');
    const envRes = resolveDataDir({ mainArgs: [], env: { LOCAL_MCP_DATA_DIR: envDir }, installRoot: tmpRoot });
    assert.equal(envRes.portableMode, false);
    assert.equal(envRes.dataDir, envDir);

    // Explicit --data-dir overrides both
    const cliDir = path.join(tmpRoot, 'custom-cli');
    const cliRes = resolveDataDir({
      mainArgs: ['--data-dir', cliDir],
      env: { LOCAL_MCP_DATA_DIR: envDir },
      installRoot: tmpRoot,
    });
    assert.equal(cliRes.portableMode, false);
    assert.equal(cliRes.dataDir, cliDir);
  });
});
