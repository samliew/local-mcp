// @ts-check
import { createPatch } from 'diff';
import sharp from 'sharp';

/**
 * Resizes and compresses an image buffer using `sharp` inside a worker thread.
 *
 * @param {{
 *   buffer: Uint8Array | ArrayBuffer,
 *   maxWidth?: number,
 *   quality?: number,
 *   format?: 'jpeg' | 'webp' | 'png',
 * }} payload
 * @returns {Promise<{ buffer: Uint8Array, mimeType: string, width: number, height: number }>}
 */
async function sharpOptimize(payload) {
  const input =
    payload.buffer instanceof ArrayBuffer
      ? Buffer.from(payload.buffer)
      : Buffer.from(payload.buffer.buffer, payload.buffer.byteOffset, payload.buffer.byteLength);
  const maxWidth = Number.isFinite(payload.maxWidth) && Number(payload.maxWidth) > 0 ? Number(payload.maxWidth) : 1280;
  const quality = Number.isFinite(payload.quality) ? Math.min(100, Math.max(10, Number(payload.quality))) : 80;
  const format = payload.format ?? 'webp';

  let pipeline = sharp(input, { failOn: 'none' }).resize({
    width: maxWidth,
    withoutEnlargement: true,
  });

  /** @type {string} */
  let mimeType;
  if (format === 'jpeg') {
    pipeline = pipeline.jpeg({ quality, mozjpeg: true });
    mimeType = 'image/jpeg';
  } else if (format === 'png') {
    pipeline = pipeline.png({ compressionLevel: 9 });
    mimeType = 'image/png';
  } else {
    pipeline = pipeline.webp({ quality });
    mimeType = 'image/webp';
  }

  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
  return {
    buffer: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    mimeType,
    width: info.width ?? 0,
    height: info.height ?? 0,
  };
}

/**
 * Computes a unified diff patch in a worker thread.
 *
 * @param {{ fileName: string, oldText: string, newText: string, context?: number }} payload
 * @returns {string}
 */
function computeDiff(payload) {
  return createPatch(payload.fileName, payload.oldText, payload.newText, '', '', {
    context: payload.context ?? 3,
  });
}

/**
 * Dispatches CPU-intensive tasks inside the Piscina worker thread.
 *
 * @param {{ task: 'sharpOptimize' | 'computeDiff', payload: unknown }} input
 * @returns {Promise<unknown>}
 */
export default async function runWorkerTask(input) {
  switch (input.task) {
    case 'sharpOptimize':
      return await sharpOptimize(/** @type {Parameters<typeof sharpOptimize>[0]} */ (input.payload));
    case 'computeDiff':
      return computeDiff(/** @type {Parameters<typeof computeDiff>[0]} */ (input.payload));
    default:
      throw new Error(`Unknown CPU worker task: ${String(input.task)}`);
  }
}
