// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  generateToken,
  isValidTokenFormat,
  redactToken,
  TokenStore,
  verifyToken,
} from '../../src/shared/token-store.js';

describe('TokenStore and token utilities', () => {
  it('generates URL-safe 256-bit tokens and validates constant-time comparison', () => {
    const t1 = generateToken();
    const t2 = generateToken();
    assert.equal(t1.length, 43);
    assert.notEqual(t1, t2);
    assert.equal(isValidTokenFormat(t1), true);
    assert.equal(isValidTokenFormat('short'), false);

    assert.equal(verifyToken(t1, t1), true);
    assert.equal(verifyToken(t1, t2), false);
    assert.equal(verifyToken('', t1), false);
    assert.equal(verifyToken(`${t1}extra`, t1), false);
  });

  it('persists, reloads, and rotates tokens atomically', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-token-'));
    try {
      const tokenFile = path.join(tmpDir, 'token');
      const store1 = new TokenStore(tokenFile);
      const first = await store1.ensure();
      assert.equal(first.created, true);
      assert.equal(store1.verify(first.token), true);

      const diskValue = (await readFile(tokenFile, 'utf8')).trim();
      assert.equal(diskValue, first.token);

      const store2 = new TokenStore(tokenFile);
      const second = await store2.ensure();
      assert.equal(second.created, false);
      assert.equal(second.token, first.token);

      const rotated = await store2.rotate();
      assert.notEqual(rotated, first.token);
      assert.equal(store2.verify(first.token), false);
      assert.equal(store2.verify(rotated), true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('redacts active tokens and path-token segments from strings', () => {
    const secret = generateToken();
    const line = `POST /browser/mcp/${secret} failed for token=${secret}`;
    const clean = redactToken(line, secret);
    assert.equal(clean.includes(secret), false);
    assert.match(clean, /\/mcp\/\[REDACTED\]/);

    const unknownTokenPath = redactToken('GET /sse/abcdefghijklmnopqrstuvwxyz123456');
    assert.equal(unknownTokenPath, 'GET /sse/[REDACTED]');
  });
});
