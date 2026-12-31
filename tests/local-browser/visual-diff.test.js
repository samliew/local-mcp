// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { compareRgbaBuffers, diffScreenshots } from '../../src/local-browser/visual-diff.js';

/**
 * Creates a solid RGBA buffer of `width x height`.
 *
 * @param {number} width
 * @param {number} height
 * @param {[number, number, number, number]} rgba
 * @returns {Buffer}
 */
function solidRgba(width, height, [r, g, b, a]) {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = a;
  }
  return buf;
}

describe('local-browser visual-diff', () => {
  it('reports zero diff for identical RGBA buffers', () => {
    const a = solidRgba(4, 4, [20, 40, 60, 255]);
    const b = Buffer.from(a);
    const res = compareRgbaBuffers(a, b, 4, 4);
    assert.equal(res.totalPixels, 16);
    assert.equal(res.diffPixels, 0);
    assert.equal(res.diffRatio, 0);
    assert.equal(res.maxDelta, 0);
    assert.equal(res.matched, true);
    assert.equal(res.diffBuffer, undefined);
  });

  it('respects threshold, maxDiffRatio, and createDiffBuffer', () => {
    const a = solidRgba(2, 2, [100, 100, 100, 255]);
    const b = Buffer.from(a);
    // Small delta within default threshold (10)
    b[0] = 105;
    // Large delta on pixel 1 (index 4)
    b[4] = 200;

    const strict = compareRgbaBuffers(a, b, 2, 2, { threshold: 10, createDiffBuffer: true });
    assert.equal(strict.diffPixels, 1);
    assert.equal(strict.diffRatio, 0.25);
    assert.equal(strict.maxDelta, 100);
    assert.equal(strict.matched, false);
    assert.ok(strict.diffBuffer);
    // Changed pixel (pixel 1) highlighted pure red
    assert.deepEqual([...strict.diffBuffer.subarray(4, 8)], [255, 0, 0, 255]);

    const tolerant = compareRgbaBuffers(a, b, 2, 2, { threshold: 10, maxDiffRatio: 0.25 });
    assert.equal(tolerant.matched, true);

    const exact = compareRgbaBuffers(a, b, 2, 2, { threshold: 0 });
    assert.equal(exact.diffPixels, 2);
  });

  it('throws on invalid dimensions or mismatched buffer sizes', () => {
    assert.throws(() => compareRgbaBuffers(Buffer.alloc(16), Buffer.alloc(16), -1, 4), RangeError);
    assert.throws(() => compareRgbaBuffers(Buffer.alloc(12), Buffer.alloc(16), 2, 2), RangeError);
  });

  it('diffs encoded PNG screenshots via sharp and optionally emits a diff PNG', async () => {
    const basePng = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const same = await diffScreenshots(basePng, basePng);
    assert.equal(same.dimensionsMatched, true);
    assert.equal(same.diffPixels, 0);
    assert.equal(same.matched, true);

    const overlay = await sharp({
      create: { width: 2, height: 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const changedPng = await sharp(basePng)
      .composite([{ input: overlay, left: 0, top: 0 }])
      .png()
      .toBuffer();

    const diff = await diffScreenshots(basePng, changedPng, { outputDiffPng: true });
    assert.equal(diff.dimensionsMatched, true);
    assert.equal(diff.diffPixels, 4);
    assert.equal(diff.totalPixels, 64);
    assert.equal(diff.matched, false);
    assert.ok(diff.diffPng && diff.diffPng.length > 0);
    const meta = await sharp(diff.diffPng).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, 8);
    assert.equal(meta.height, 8);
  });

  it('handles dimension mismatch with and without resizeToMatch', async () => {
    const small = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const large = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const noResize = await diffScreenshots(small, large);
    assert.equal(noResize.dimensionsMatched, false);
    assert.equal(noResize.matched, false);
    assert.equal(noResize.diffRatio, 1);

    const resized = await diffScreenshots(small, large, { resizeToMatch: true });
    assert.equal(resized.dimensionsMatched, false);
    assert.equal(resized.diffPixels, 0);
    assert.equal(resized.matched, true);
  });
});
