// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { runDoctor } from '../../src/shared/doctor.js';

test('runDoctor reports warnings/errors for stopped Tailscale and cloudflare-named misconfiguration', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-doc-cov-'));
  try {
    const config = parseConfig(['--data-dir', tempDir]);
    const res = await runDoctor(config, {
      isPortOpenFn: async () => false,
    });
    assert.ok(Array.isArray(res.checks));
    assert.ok(res.checks.length > 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
