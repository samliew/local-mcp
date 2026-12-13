// @ts-check
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import sharp from 'sharp';
import { destroyWorkerPool, runCpuTask } from '../../src/shared/worker-pool.js';

describe('Wave 1: Piscina CPU Worker Pool', () => {
  after(async () => {
    await destroyWorkerPool();
  });

  it('computes unified diff patches inside worker thread', async () => {
    const patch = await runCpuTask('computeDiff', {
      fileName: 'demo.js',
      oldText: 'const a = 1;\nconst b = 2;\n',
      newText: 'const a = 1;\nconst b = 3;\n',
    });
    assert.equal(typeof patch, 'string');
    assert.ok(String(patch).includes('-const b = 2;'));
    assert.ok(String(patch).includes('+const b = 3;'));
  });

  it('optimizes images via sharp inside worker thread', async () => {
    const rawPng = await sharp({
      create: { width: 40, height: 20, channels: 3, background: { r: 10, g: 120, b: 240 } },
    })
      .png()
      .toBuffer();

    const out = await runCpuTask('sharpOptimize', {
      buffer: rawPng,
      maxWidth: 20,
      quality: 80,
      format: 'webp',
    });
    assert.equal(out.mimeType, 'image/webp');
    assert.equal(out.width, 20);
    assert.equal(out.height, 10);
    assert.ok(out.buffer.byteLength > 0);
  });

  it('respects already-aborted AbortSignal', async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() =>
      runCpuTask('computeDiff', { fileName: 'a.js', oldText: 'a', newText: 'b' }, { signal: ac.signal })
    );
  });
});
