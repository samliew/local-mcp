// @ts-check

/** @type {Promise<typeof import('sharp')> | null} */
let _sharpModPromise = null;
async function loadSharp() {
  return (await (_sharpModPromise ??= import('sharp'))).default;
}

/**
 * @typedef {Object} CompareRgbaOptions
 * @property {number} [threshold=10] Maximum per-channel difference (0..255) ignored before counting a pixel as changed.
 * @property {number} [maxDiffRatio=0] Maximum fraction of changed pixels allowed for `matched` to remain `true`.
 * @property {boolean} [createDiffBuffer=false] When `true`, returns an RGBA diff overlay buffer highlighting changed pixels in red.
 */

/**
 * @typedef {Object} RgbaDiffResult
 * @property {number} width
 * @property {number} height
 * @property {number} totalPixels
 * @property {number} diffPixels
 * @property {number} diffRatio
 * @property {boolean} matched
 * @property {number} threshold
 * @property {number} maxDelta
 * @property {Buffer} [diffBuffer]
 */

/**
 * @typedef {Object} DiffScreenshotsOptions
 * @property {number} [threshold=10]
 * @property {number} [maxDiffRatio=0]
 * @property {boolean} [resizeToMatch=false] Resize the `after` image to `before`'s dimensions when they differ.
 * @property {boolean} [outputDiffPng=false] When `true`, encodes the visual diff overlay as a PNG buffer.
 */

/**
 * @typedef {Object} ScreenshotDiffResult
 * @property {boolean} dimensionsMatched
 * @property {number} beforeWidth
 * @property {number} beforeHeight
 * @property {number} afterWidth
 * @property {number} afterHeight
 * @property {number} totalPixels
 * @property {number} diffPixels
 * @property {number} diffRatio
 * @property {boolean} matched
 * @property {number} threshold
 * @property {number} maxDelta
 * @property {Buffer} [diffPng]
 */

/**
 * Pure-JS pixel-by-pixel comparator for two raw 8-bit RGBA buffers of identical dimensions.
 *
 * Uses zero external image-diff packages (e.g., no `pixelmatch` dependency) for offline reproducibility.
 *
 * @param {Buffer | Uint8Array} before
 * @param {Buffer | Uint8Array} after
 * @param {number} width
 * @param {number} height
 * @param {CompareRgbaOptions} [options]
 * @returns {RgbaDiffResult}
 */
export function compareRgbaBuffers(before, after, width, height, options = {}) {
  if (!Number.isInteger(width) || width < 0 || !Number.isInteger(height) || height < 0) {
    throw new RangeError(`Invalid RGBA dimensions: ${width}x${height}`);
  }
  const totalPixels = width * height;
  const expectedBytes = totalPixels * 4;
  if (before.length !== expectedBytes || after.length !== expectedBytes) {
    throw new RangeError(
      `RGBA buffer length mismatch for ${width}x${height} (expected ${expectedBytes}, got ${before.length} and ${after.length})`
    );
  }

  const threshold = Math.min(255, Math.max(0, options.threshold ?? 10));
  const maxDiffRatio = Math.min(1, Math.max(0, options.maxDiffRatio ?? 0));
  const createDiffBuffer = options.createDiffBuffer === true;
  const diffBuffer = createDiffBuffer ? Buffer.alloc(expectedBytes) : undefined;

  let diffPixels = 0;
  let maxDelta = 0;

  for (let i = 0; i < expectedBytes; i += 4) {
    const dr = Math.abs(before[i] - after[i]);
    const dg = Math.abs(before[i + 1] - after[i + 1]);
    const db = Math.abs(before[i + 2] - after[i + 2]);
    const da = Math.abs(before[i + 3] - after[i + 3]);
    const pixelDelta = Math.max(dr, dg, db, da);
    if (pixelDelta > maxDelta) {
      maxDelta = pixelDelta;
    }

    if (pixelDelta > threshold) {
      diffPixels += 1;
      if (diffBuffer) {
        diffBuffer[i] = 255;
        diffBuffer[i + 1] = 0;
        diffBuffer[i + 2] = 0;
        diffBuffer[i + 3] = 255;
      }
    } else if (diffBuffer) {
      const luma = Math.round(0.299 * before[i] + 0.587 * before[i + 1] + 0.114 * before[i + 2]);
      diffBuffer[i] = luma;
      diffBuffer[i + 1] = luma;
      diffBuffer[i + 2] = luma;
      diffBuffer[i + 3] = 128;
    }
  }

  const diffRatio = totalPixels === 0 ? 0 : diffPixels / totalPixels;
  const result = {
    width,
    height,
    totalPixels,
    diffPixels,
    diffRatio,
    matched: diffRatio <= maxDiffRatio,
    threshold,
    maxDelta,
  };
  return diffBuffer ? { ...result, diffBuffer } : result;
}

/**
 * Decodes two encoded screenshot buffers (PNG/JPEG/WebP) into raw RGBA via `sharp`
 * and compares them using {@link compareRgbaBuffers}.
 *
 * @param {Buffer} beforeBuf
 * @param {Buffer} afterBuf
 * @param {DiffScreenshotsOptions} [options]
 * @returns {Promise<ScreenshotDiffResult>}
 */
export async function diffScreenshots(beforeBuf, afterBuf, options = {}) {
  const sharpFn = await loadSharp();
  const threshold = Math.min(255, Math.max(0, options.threshold ?? 10));
  const maxDiffRatio = Math.min(1, Math.max(0, options.maxDiffRatio ?? 0));
  const resizeToMatch = options.resizeToMatch === true;
  const outputDiffPng = options.outputDiffPng === true;

  const beforeRaw = await sharpFn(beforeBuf, { failOn: 'none' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const afterMeta = await sharpFn(afterBuf, { failOn: 'none' }).metadata();
  const beforeWidth = beforeRaw.info.width;
  const beforeHeight = beforeRaw.info.height;
  const afterWidth = afterMeta.width ?? 0;
  const afterHeight = afterMeta.height ?? 0;

  const dimensionsMatched = beforeWidth === afterWidth && beforeHeight === afterHeight;
  if (!dimensionsMatched && !resizeToMatch) {
    const totalPixels = Math.max(beforeWidth * beforeHeight, afterWidth * afterHeight);
    return {
      dimensionsMatched: false,
      beforeWidth,
      beforeHeight,
      afterWidth,
      afterHeight,
      totalPixels,
      diffPixels: totalPixels,
      diffRatio: totalPixels === 0 ? 0 : 1,
      matched: false,
      threshold,
      maxDelta: 255,
    };
  }

  let afterPipe = sharpFn(afterBuf, { failOn: 'none' });
  if (!dimensionsMatched && resizeToMatch) {
    afterPipe = afterPipe.resize({ width: beforeWidth, height: beforeHeight, fit: 'fill' });
  }
  const afterRaw = await afterPipe.ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  const cmp = compareRgbaBuffers(beforeRaw.data, afterRaw.data, beforeWidth, beforeHeight, {
    threshold,
    maxDiffRatio,
    createDiffBuffer: outputDiffPng,
  });

  /** @type {ScreenshotDiffResult} */
  const out = {
    dimensionsMatched,
    beforeWidth,
    beforeHeight,
    afterWidth,
    afterHeight,
    totalPixels: cmp.totalPixels,
    diffPixels: cmp.diffPixels,
    diffRatio: cmp.diffRatio,
    matched: cmp.matched,
    threshold: cmp.threshold,
    maxDelta: cmp.maxDelta,
  };

  if (outputDiffPng && cmp.diffBuffer) {
    out.diffPng = await sharpFn(cmp.diffBuffer, {
      raw: { width: beforeWidth, height: beforeHeight, channels: 4 },
    })
      .png()
      .toBuffer();
  }

  return out;
}
