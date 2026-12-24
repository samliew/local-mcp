// @ts-check
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { PtyManager } from '../../src/local-terminal/pty-manager.js';

describe('PtyManager edge cases, elevated guards, and cancellation', () => {
  it('rejects getRawBuffer on unknown session', () => {
    const mgr = new PtyManager();
    assert.throws(() => mgr.getRawBuffer('missing-id'), /not found/);
  });

  it('rejects elevated exec when ElevatedHelper is absent, capability is missing, or cwd is a file', async (t) => {
    const dir = await createTempDir('lmcp-pty-elev-', t);
    const filePath = path.join(dir, 'not-a-dir.txt');
    await writeFile(filePath, 'hi', 'utf8');

    const noHelper = new PtyManager();
    await assert.rejects(
      () => noHelper.execOneShot('echo hi', { cwd: dir, elevated: true }),
      /ElevatedHelper, which is not configured/
    );

    const noCap = new PtyManager({
      elevatedHelper: /** @type {any} */ ({
        hasCapability: () => false,
        onEvent: () => () => {},
      }),
    });
    await assert.rejects(() => noCap.execOneShot('echo hi', { cwd: dir, elevated: true }), /capability is not active/);

    const withCap = new PtyManager({
      elevatedHelper: /** @type {any} */ ({
        hasCapability: () => true,
        onEvent: () => () => {},
        request: async () => ({ exitCode: 0, stdout: '\x1b[32mok\x1b[0m', stderr: '' }),
      }),
    });
    await assert.rejects(() => withCap.execOneShot('echo hi', { cwd: filePath, elevated: true }), /not a directory/);

    const stripped = await withCap.execOneShot('echo ok', { cwd: dir, elevated: true, strip: true });
    assert.equal(stripped.exitCode, 0);
    assert.equal(stripped.elevated, true);
    assert.equal(stripped.output, 'ok');

    const raw = await withCap.execOneShot('echo ok', { cwd: dir, elevated: true, strip: false });
    assert.equal(raw.output, '\x1b[32mok\x1b[0m');
  });

  it('handles one-shot exec timeout, AbortSignal cancellation, and stopAll cleanly', async (t) => {
    const dir = await createTempDir('lmcp-pty-exec-', t);
    const mgr = new PtyManager();

    const ac = new AbortController();
    const abortPromise = mgr.execOneShot(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, {
      cwd: dir,
      timeoutMs: 10_000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(() => abortPromise, /cancelled/i);

    const timedOut = await mgr.execOneShot(`"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, {
      cwd: dir,
      timeoutMs: 500,
    });
    assert.equal(timedOut.timedOut, true);
    await mgr.stopAll();
  });

  it('startReaper and stopAll are idempotent', async () => {
    const mgr = new PtyManager({ idleTimeoutMs: 5_000 });
    mgr.startReaper();
    mgr.startReaper();
    await mgr.stopAll();
    await mgr.stopAll();
  });
});
