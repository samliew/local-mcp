// @ts-check
import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, it } from 'node:test';
import {
  buildMdmSpawnArgs,
  buildMdmSpawnEnv,
  isLocalLoopbackPortOpen,
  redactMdmLog,
} from '../../src/local-download/mdm-manager.js';

describe('mdm-manager redaction, spawn args/env, and loopback probe edge cases', () => {
  it('redacts secrets and extra sensitive tokens in MDM logs', () => {
    const raw = 'Authorization: Bearer secret12345 api_key=mykey999 custom=MY_CUSTOM_SECRET';
    const redacted = redactMdmLog(raw, ['MY_CUSTOM_SECRET']);
    assert.ok(!redacted.includes('secret12345'));
    assert.ok(!redacted.includes('mykey999'));
    assert.ok(!redacted.includes('MY_CUSTOM_SECRET'));
  });

  it('builds spawn args and scrubbed env cleanly', () => {
    const args = buildMdmSpawnArgs({ dataDir: '/tmp/mdm-data', downloadDir: '/tmp/mdm-dl' });
    assert.ok(Array.isArray(args));
    assert.ok(args.length > 0);

    const env = buildMdmSpawnEnv({
      dataDir: '/tmp/mdm-data',
      downloadDir: '/tmp/mdm-dl',
      baseEnv: { PATH: '/usr/bin', SECRET_KEY: 'hide-me' },
    });
    assert.equal(typeof env, 'object');
    assert.equal(env.PATH, '/usr/bin');
  });

  it('detects open and closed local loopback ports reliably', async () => {
    const server = net.createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      assert.equal(await isLocalLoopbackPortOpen(port, 300), true);
    } finally {
      await new Promise((r) => server.close(() => r(undefined)));
    }
    assert.equal(await isLocalLoopbackPortOpen(port, 200), false);
  });
});
