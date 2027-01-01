// @ts-check

/**
 * @typedef {Object} CaptureRegion
 * @property {number} left
 * @property {number} top
 * @property {number} width
 * @property {number} height
 */

/**
 * @typedef {Object} CaptureViewport
 * @property {number} physicalLeft
 * @property {number} physicalTop
 * @property {number} physicalWidth
 * @property {number} physicalHeight
 * @property {number} imageWidth
 * @property {number} imageHeight
 * @property {number} scaleX
 * @property {number} scaleY
 */

import crypto from 'node:crypto';
import xxhash from 'xxhash-wasm';

/** @type {((input: Uint8Array, seed?: bigint) => bigint) | null} */
let _xxh64Raw = null;
/** @type {Promise<void> | null} */
let _xxhInitPromise = null;

/**
 * Lazily initialises the `xxhash-wasm` 64-bit hasher. Safe to call multiple times.
 *
 * @returns {Promise<void>}
 */
export function initFrameHasher() {
  if (_xxh64Raw) return Promise.resolve();
  if (!_xxhInitPromise) {
    _xxhInitPromise = xxhash()
      .then((api) => {
        _xxh64Raw = api.h64Raw;
      })
      .catch(() => {
        // Fall back permanently to native OpenSSL SHA-1 if WASM cannot load.
      });
  }
  return _xxhInitPromise;
}

// Kick off background WASM initialisation at module load without blocking startup.
void initFrameHasher();

/**
 * Computes a fast 64-bit hex fingerprint over an image buffer for frame deduplication
 * using `xxhash-wasm` (`h64Raw`) once initialised, with a native `node:crypto` SHA-1
 * fallback before WASM init completes.
 *
 * @param {Uint8Array | Buffer} buf
 * @returns {string} 16-character lowercase hex digest
 */
export function computeFrameHash(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (_xxh64Raw) {
    return _xxh64Raw(bytes).toString(16).padStart(16, '0');
  }
  return crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16);
}

/**
 * Clamps a requested crop region to valid image dimensions `[0..imgWidth, 0..imgHeight]`.
 * Throws if the requested region has non-positive dimensions or lies completely outside the image.
 *
 * @param {CaptureRegion} region
 * @param {number} imgWidth
 * @param {number} imgHeight
 * @returns {CaptureRegion}
 */
export function clampRegion(region, imgWidth, imgHeight) {
  const maxW = Math.max(1, Math.floor(imgWidth));
  const maxH = Math.max(1, Math.floor(imgHeight));
  const rawLeft = Math.round(Number(region.left));
  const rawTop = Math.round(Number(region.top));
  const rawWidth = Math.round(Number(region.width));
  const rawHeight = Math.round(Number(region.height));

  if (
    !Number.isFinite(rawLeft) ||
    !Number.isFinite(rawTop) ||
    !Number.isFinite(rawWidth) ||
    !Number.isFinite(rawHeight)
  ) {
    throw new Error('Capture region coordinates must be finite numbers.');
  }
  if (rawWidth <= 0 || rawHeight <= 0) {
    throw new Error('Capture region width and height must be positive.');
  }

  const left = Math.max(0, Math.min(maxW - 1, rawLeft));
  const top = Math.max(0, Math.min(maxH - 1, rawTop));
  const right = Math.max(left, Math.min(maxW, rawLeft + rawWidth));
  const bottom = Math.max(top, Math.min(maxH, rawTop + rawHeight));
  const width = right - left;
  const height = bottom - top;

  if (width <= 0 || height <= 0) {
    throw new Error('Capture region lies outside the target display bounds.');
  }

  return { left, top, width, height };
}

/**
 * Computes bidirectional physical <-> image viewport metadata for a captured screenshot.
 *
 * @param {{
 *   displayBounds?: CaptureRegion | null,
 *   cropRegion?: CaptureRegion | null,
 *   rawWidth: number,
 *   rawHeight: number,
 *   imageWidth: number,
 *   imageHeight: number,
 * }} opts
 * @returns {CaptureViewport}
 */
export function computeCaptureViewport(opts) {
  const baseLeft = opts.displayBounds ? Math.round(opts.displayBounds.left) : 0;
  const baseTop = opts.displayBounds ? Math.round(opts.displayBounds.top) : 0;
  const baseW = opts.displayBounds
    ? Math.max(1, Math.round(opts.displayBounds.width))
    : Math.max(1, Math.round(opts.rawWidth));
  const baseH = opts.displayBounds
    ? Math.max(1, Math.round(opts.displayBounds.height))
    : Math.max(1, Math.round(opts.rawHeight));

  const rawToPhysX = baseW / Math.max(1, opts.rawWidth);
  const rawToPhysY = baseH / Math.max(1, opts.rawHeight);

  const physicalLeft = opts.cropRegion ? Math.round(baseLeft + opts.cropRegion.left * rawToPhysX) : baseLeft;
  const physicalTop = opts.cropRegion ? Math.round(baseTop + opts.cropRegion.top * rawToPhysY) : baseTop;
  const physicalWidth = opts.cropRegion ? Math.max(1, Math.round(opts.cropRegion.width * rawToPhysX)) : baseW;
  const physicalHeight = opts.cropRegion ? Math.max(1, Math.round(opts.cropRegion.height * rawToPhysY)) : baseH;

  const imgW = Math.max(1, Math.round(opts.imageWidth));
  const imgH = Math.max(1, Math.round(opts.imageHeight));

  return {
    physicalLeft,
    physicalTop,
    physicalWidth,
    physicalHeight,
    imageWidth: imgW,
    imageHeight: imgH,
    scaleX: Number((physicalWidth / imgW).toFixed(4)),
    scaleY: Number((physicalHeight / imgH).toFixed(4)),
  };
}

/**
 * Projects a physical OS cursor position into image pixel coordinates for a given viewport.
 *
 * @param {{ x: number, y: number }} cursorPhysical
 * @param {CaptureViewport} viewport
 * @returns {{ x: number, y: number, inBounds: boolean }}
 */
export function physicalToImagePoint(cursorPhysical, viewport) {
  const relX = (cursorPhysical.x - viewport.physicalLeft) / Math.max(1e-6, viewport.scaleX);
  const relY = (cursorPhysical.y - viewport.physicalTop) / Math.max(1e-6, viewport.scaleY);
  const x = Math.round(relX);
  const y = Math.round(relY);
  const inBounds = x >= 0 && x < viewport.imageWidth && y >= 0 && y < viewport.imageHeight;
  return { x, y, inBounds };
}

/**
 * Builds an SVG overlay buffer for `sharp.composite()` with an optional 10x10 `0..1000`
 * coordinate grid and/or an electric-blue cursor ring + crosshair marker.
 *
 * @param {{
 *   width: number,
 *   height: number,
 *   showGrid?: boolean,
 *   cursor?: { x: number, y: number, inBounds?: boolean } | null,
 * }} opts
 * @returns {Buffer | null}
 */
export function buildCaptureOverlaySvg(opts) {
  const w = Math.max(1, Math.round(opts.width));
  const h = Math.max(1, Math.round(opts.height));
  const showGrid = Boolean(opts.showGrid);
  const cursor = opts.cursor && opts.cursor.inBounds !== false ? opts.cursor : null;

  if (!showGrid && !cursor) return null;

  /** @type {string[]} */
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`];

  if (showGrid) {
    parts.push('<g stroke="rgba(56,189,248,0.42)" stroke-width="1">');
    for (let i = 1; i < 10; i += 1) {
      const gx = Math.round((w * i) / 10);
      const gy = Math.round((h * i) / 10);
      parts.push(`<line x1="${gx}" y1="0" x2="${gx}" y2="${h}"/>`);
      parts.push(`<line x1="0" y1="${gy}" x2="${w}" y2="${gy}"/>`);
    }
    parts.push('</g>');
    parts.push(
      '<g font-family="sans-serif" font-size="11" fill="#38BDF8" stroke="#0B1220" stroke-width="2" paint-order="stroke">'
    );
    for (let i = 1; i < 10; i += 1) {
      const label = String(i * 100);
      const gx = Math.round((w * i) / 10);
      const gy = Math.round((h * i) / 10);
      parts.push(`<text x="${gx + 3}" y="13">${label}</text>`);
      parts.push(`<text x="4" y="${gy - 3}">${label}</text>`);
    }
    parts.push('</g>');
  }

  if (cursor) {
    const cx = Math.max(0, Math.min(w, Math.round(cursor.x)));
    const cy = Math.max(0, Math.min(h, Math.round(cursor.y)));
    parts.push(
      `<g>`,
      `<circle cx="${cx}" cy="${cy}" r="14" fill="rgba(59,130,246,0.18)" stroke="#38BDF8" stroke-width="2.5"/>`,
      `<circle cx="${cx}" cy="${cy}" r="5" fill="#3B82F6" stroke="#FFFFFF" stroke-width="1.5"/>`,
      `<line x1="${cx - 19}" y1="${cy}" x2="${cx - 9}" y2="${cy}" stroke="#FFFFFF" stroke-width="1.5"/>`,
      `<line x1="${cx + 9}" y1="${cy}" x2="${cx + 19}" y2="${cy}" stroke="#FFFFFF" stroke-width="1.5"/>`,
      `<line x1="${cx}" y1="${cy - 19}" x2="${cx}" y2="${cy - 9}" stroke="#FFFFFF" stroke-width="1.5"/>`,
      `<line x1="${cx}" y1="${cy + 9}" x2="${cx}" y2="${cy + 19}" stroke="#FFFFFF" stroke-width="1.5"/>`,
      `</g>`
    );
  }

  parts.push('</svg>');
  return Buffer.from(parts.join(''), 'utf8');
}

const INTERNAL_DISPLAY_RE = /\b(edp|lvds|built-?in|internal|laptop|retina|lcd)\b/i;
const EXTERNAL_DISPLAY_RE = /\b(hdmi|dp|displayport|usb-?c|dvi|vga|thunderbolt|external)\b/i;

/**
 * Resolves a semantic monitor selector (`'auto'`, `'primary'`, `'external'`, `'internal'`, `'cursor'`,
 * or an exact/substring display name/id) or numeric `displayIndex` against a display list.
 *
 * @param {Array<Record<string, unknown>>} displays
 * @param {string | undefined} selector
 * @param {{ x: number, y: number } | null} [cursorPos]
 * @param {{ displayIndex?: number, activeWindowBounds?: CaptureRegion | null }} [opts]
 * @returns {{
 *   displayIndex: number,
 *   displayId: string | undefined,
 *   displayName: string,
 *   bounds: CaptureRegion | undefined,
 *   scaleFactor: number | undefined,
 * } | null}
 */
export function resolveDisplayTarget(displays, selector, cursorPos = null, opts = {}) {
  if (!Array.isArray(displays) || displays.length === 0) return null;

  const toMeta = (/** @type {number} */ idx) => {
    const d = /** @type {Record<string, unknown>} */ (displays[idx] || {});
    const w = Number(d.width ?? 0);
    const h = Number(d.height ?? 0);
    const bounds =
      w > 0 && h > 0
        ? {
            left: Number(d.left ?? d.x ?? 0) || 0,
            top: Number(d.top ?? d.y ?? 0) || 0,
            width: w,
            height: h,
          }
        : undefined;
    const sf = Number(d.dpiScale ?? d.scaleFactor ?? 1);
    return {
      displayIndex: idx,
      displayId: d.id !== undefined ? String(d.id) : undefined,
      displayName: String(d.name ?? d.label ?? d.id ?? `display-${idx}`),
      bounds,
      scaleFactor: Number.isFinite(sf) && sf > 0 ? sf : undefined,
    };
  };

  const findContainingPoint = (/** @type {number} */ px, /** @type {number} */ py) => {
    for (let i = 0; i < displays.length; i += 1) {
      const m = toMeta(i);
      if (
        m.bounds &&
        px >= m.bounds.left &&
        px < m.bounds.left + m.bounds.width &&
        py >= m.bounds.top &&
        py < m.bounds.top + m.bounds.height
      ) {
        return i;
      }
    }
    return -1;
  };

  const findPrimaryIdx = () => {
    const idx = displays.findIndex((d) => d?.primary === true || d?.isPrimary === true);
    return idx >= 0 ? idx : 0;
  };

  if (typeof opts.displayIndex === 'number' && Number.isInteger(opts.displayIndex)) {
    const clamped = Math.max(0, Math.min(displays.length - 1, opts.displayIndex));
    return toMeta(clamped);
  }

  const raw = typeof selector === 'string' ? selector.trim() : '';
  const lower = raw.toLowerCase();
  if (!lower || lower === 'primary') {
    return toMeta(findPrimaryIdx());
  }

  if (lower === 'cursor') {
    if (cursorPos && Number.isFinite(cursorPos.x) && Number.isFinite(cursorPos.y)) {
      const hit = findContainingPoint(cursorPos.x, cursorPos.y);
      if (hit >= 0) return toMeta(hit);
    }
    return toMeta(findPrimaryIdx());
  }

  if (lower === 'auto') {
    const aw = opts.activeWindowBounds;
    if (aw && aw.width > 0 && aw.height > 0) {
      const hit = findContainingPoint(aw.left + aw.width / 2, aw.top + aw.height / 2);
      if (hit >= 0) return toMeta(hit);
    }
    if (cursorPos && Number.isFinite(cursorPos.x) && Number.isFinite(cursorPos.y)) {
      const hit = findContainingPoint(cursorPos.x, cursorPos.y);
      if (hit >= 0) return toMeta(hit);
    }
    return toMeta(findPrimaryIdx());
  }

  if (lower === 'internal') {
    const byName = displays.findIndex((d) => INTERNAL_DISPLAY_RE.test(String(d?.name ?? d?.label ?? d?.id ?? '')));
    if (byName >= 0) return toMeta(byName);
    return toMeta(findPrimaryIdx());
  }

  if (lower === 'external') {
    const byName = displays.findIndex((d) => EXTERNAL_DISPLAY_RE.test(String(d?.name ?? d?.label ?? d?.id ?? '')));
    if (byName >= 0) return toMeta(byName);
    const primaryIdx = findPrimaryIdx();
    const nonPrimary = displays.findIndex((_d, i) => i !== primaryIdx);
    if (nonPrimary >= 0) return toMeta(nonPrimary);
    return toMeta(primaryIdx);
  }

  const exactIdx = displays.findIndex((d) => {
    const n = String(d?.name ?? '').toLowerCase();
    const id = String(d?.id ?? '').toLowerCase();
    return n === lower || id === lower;
  });
  if (exactIdx >= 0) return toMeta(exactIdx);

  const subIdx = displays.findIndex((d) => {
    const n = String(d?.name ?? d?.label ?? '').toLowerCase();
    const id = String(d?.id ?? '').toLowerCase();
    return n.includes(lower) || id.includes(lower);
  });
  if (subIdx >= 0) return toMeta(subIdx);

  return toMeta(findPrimaryIdx());
}
