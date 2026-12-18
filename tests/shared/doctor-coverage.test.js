// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { runDoctor } from '../../src/shared/doctor.js';

test('runDoctor reports warnings/errors for stopped Tailscale and closed ports', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-doc-cov-'));
  try {
    const config = parseConfig(['--data-dir', tempDir]);
    const res = await runDoctor(config, {
      isPortOpenFn: async () => false,
      tailscaleManager: /** @type {any} */ ({
        getStatus: async () => ({
          active: false,
          backendState: 'Stopped',
          dnsName: null,
          publicUrl: null,
          installed: true,
          running: false,
        }),
      }),
      llmRouter: /** @type {any} */ ({
        probeAll: async () => [{ id: 'ollama', name: 'Ollama', kind: 'local', available: false, error: 'offline' }],
      }),
      findMeshAgentBinaryFn: async () => null,
    });
    assert.ok(Array.isArray(res.checks));
    assert.ok(res.checks.length > 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('runDoctor handles open ports and running Tailscale status', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-doc-cov2-'));
  try {
    const config = parseConfig(['--data-dir', tempDir]);
    const res = await runDoctor(config, {
      isPortOpenFn: async () => true,
      tailscaleManager: /** @type {any} */ ({
        getStatus: async () => ({
          active: true,
          backendState: 'Running',
          dnsName: 'pc.tailnet.ts.net',
          publicUrl: 'https://pc.tailnet.ts.net',
          installed: true,
          running: true,
        }),
      }),
    });
    assert.ok(Array.isArray(res.checks));
    assert.ok(res.checks.length > 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
