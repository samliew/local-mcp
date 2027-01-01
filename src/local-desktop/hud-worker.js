// @ts-check
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

export const HUD_BANNER_TEXT = 'LOCAL MCP ACTIVE - PRESS ESC TO STOP';

/** @typedef {'active' | 'paused' | 'aborted' | 'done'} HudVisualState */

/** @type {Record<HudVisualState, { outer: [number, number, number], inner: [number, number, number], banner: string }>} */
export const HUD_STATE_STYLES = Object.freeze({
  active: { outer: [56, 189, 248], inner: [59, 130, 246], banner: HUD_BANNER_TEXT },
  paused: { outer: [251, 191, 36], inner: [245, 158, 11], banner: 'PAUSED - HUMAN CONTROL' },
  aborted: { outer: [248, 113, 113], inner: [239, 68, 68], banner: 'STOPPED BY USER - CONTROL RETURNED' },
  done: { outer: [52, 211, 153], inner: [16, 185, 129], banner: 'LOCAL MCP DONE' },
});

/**
 * Resolves the colour palette and default banner text for a HUD visual state.
 *
 * @param {string | undefined} hudState
 */
export function getHudStateStyle(hudState) {
  if (hudState === 'paused' || hudState === 'aborted' || hudState === 'done') {
    return HUD_STATE_STYLES[hudState];
  }
  return HUD_STATE_STYLES.active;
}

/**
 * Compact 5x7 uppercase bitmap font (each entry is 7 rows of 5-bit masks).
 * Covers A-Z, 0-9, space, and hyphen so the HUD needs zero external TTF assets.
 *
 * @type {Record<string, number[]>}
 */
const FONT_5X7 = Object.freeze({
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '-': [0, 0, 0, 0b11111, 0, 0, 0],
  0: [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  1: [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  2: [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  3: [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  4: [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  5: [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  6: [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
  7: [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  8: [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  9: [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110],
  A: [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  B: [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
  C: [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
  D: [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
  E: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
  F: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
  G: [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
  H: [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  I: [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b11111],
  K: [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
  L: [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
  M: [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
  N: [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
  O: [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  P: [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
  R: [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
  S: [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
  T: [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
  U: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  V: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
  W: [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001],
  X: [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
  Y: [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
  Z: [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
});

/**
 * Alpha-blends a straight-alpha RGBA pixel onto a premultiplied BGRA buffer.
 *
 * @param {Uint8Array} buf
 * @param {number} width
 * @param {number} height
 * @param {number} x
 * @param {number} y
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {number} a 0..255
 */
function blendPixelBgra(buf, width, height, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= width || y >= height || a <= 0) return;
  const idx = (y * width + x) * 4;
  const sa = a / 255;
  const inv = 1 - sa;
  const pr = r * sa;
  const pg = g * sa;
  const pb = b * sa;
  buf[idx] = Math.min(255, Math.round(pb + buf[idx] * inv));
  buf[idx + 1] = Math.min(255, Math.round(pg + buf[idx + 1] * inv));
  buf[idx + 2] = Math.min(255, Math.round(pr + buf[idx + 2] * inv));
  buf[idx + 3] = Math.min(255, Math.round(a + buf[idx + 3] * inv));
}

/**
 * @typedef {{ left: number, top: number, right: number, bottom: number }} HudDirtyRect
 */

/**
 * @typedef {{
 *   cursorX?: number | null,
 *   cursorY?: number | null,
 *   pulseActive?: boolean,
 *   rippleActive?: boolean,
 *   hudState?: HudVisualState,
 *   bannerText?: string,
 * }} HudFrameState
 */

/**
 * @typedef {{
 *   w: number,
 *   h: number,
 *   borderThickness: number,
 *   text: string,
 *   scale: number,
 *   charAdvance: number,
 *   textW: number,
 *   textH: number,
 *   pillX: number,
 *   pillY: number,
 *   pillW: number,
 *   pillH: number,
 *   radius: number,
 * }} HudLayout
 */

/**
 * Clips a half-open rect `[left, right) x [top, bottom)` to `[0, w) x [0, h)`.
 *
 * @param {HudDirtyRect} rect
 * @param {number} w
 * @param {number} h
 * @returns {HudDirtyRect | null}
 */
function clipToFrame(rect, w, h) {
  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(w, Math.ceil(rect.right));
  const bottom = Math.min(h, Math.ceil(rect.bottom));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

/**
 * Returns whether two half-open rects overlap or touch.
 *
 * @param {HudDirtyRect} a
 * @param {HudDirtyRect} b
 * @returns {boolean}
 */
function rectsOverlap(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Merges overlapping half-open dirty rects while keeping disjoint rects separate.
 *
 * @param {Array<HudDirtyRect | null>} rects
 * @returns {HudDirtyRect[]}
 */
function mergeOverlappingRects(rects) {
  /** @type {HudDirtyRect[]} */
  const out = [];
  for (const r of rects) {
    if (!r || r.right <= r.left || r.bottom <= r.top) continue;
    let cur = { ...r };
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = out.length - 1; i >= 0; i -= 1) {
        if (rectsOverlap(cur, out[i])) {
          const other = out[i];
          cur = {
            left: Math.min(cur.left, other.left),
            top: Math.min(cur.top, other.top),
            right: Math.max(cur.right, other.right),
            bottom: Math.max(cur.bottom, other.bottom),
          };
          out.splice(i, 1);
          merged = true;
        }
      }
    }
    out.push(cur);
  }
  return out;
}

/**
 * Zeroes only the pixels inside a half-open rect `[left, right) x [top, bottom)`.
 *
 * @param {Uint8Array} buf
 * @param {number} width
 * @param {HudDirtyRect} rect
 */
function clearBufRect(buf, width, rect) {
  for (let y = rect.top; y < rect.bottom; y += 1) {
    const start = (y * width + rect.left) * 4;
    const end = (y * width + rect.right) * 4;
    buf.fill(0, start, end);
  }
}

/**
 * Computes static layout geometry for the HUD border and top-centre banner pill.
 *
 * @param {number} width
 * @param {number} height
 * @param {string} [bannerText]
 * @returns {HudLayout}
 */
function computeHudLayout(width, height, bannerText) {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const borderThickness = Math.min(10, Math.max(4, Math.floor(Math.min(w, h) / 80)));
  const text = String(bannerText ?? HUD_BANNER_TEXT).toUpperCase();
  const scale = w >= 900 ? 2 : 1;
  const charAdvance = 6 * scale;
  const textW = Math.max(1, text.length * charAdvance - scale);
  const textH = 7 * scale;
  const padX = 14 * scale;
  const padY = 6 * scale;
  const pillW = Math.min(w - 16, textW + padX * 2);
  const pillH = Math.min(h - 16, textH + padY * 2);
  const pillX = Math.max(4, Math.floor((w - pillW) / 2));
  const pillY = Math.min(h - pillH - 4, borderThickness + 8);
  const radius = Math.floor(pillH / 2);
  return { w, h, borderThickness, text, scale, charAdvance, textW, textH, pillX, pillY, pillW, pillH, radius };
}

/**
 * Computes the clipped bounding rect of the cursor ring + pulse ring for a state.
 *
 * @param {number} width
 * @param {number} height
 * @param {number | null | undefined} cursorX
 * @param {number | null | undefined} cursorY
 * @param {boolean | undefined} pulseActive
 * @returns {HudDirtyRect | null}
 */
export function getHudCursorRect(width, height, cursorX, cursorY, pulseActive, rippleActive = false) {
  if (
    typeof cursorX !== 'number' ||
    typeof cursorY !== 'number' ||
    !Number.isFinite(cursorX) ||
    !Number.isFinite(cursorY)
  ) {
    return null;
  }
  const cx = Math.round(cursorX);
  const cy = Math.round(cursorY);
  const outerR = rippleActive ? 30 : pulseActive ? 22 : 16;
  const pad = outerR + 2;
  return clipToFrame({ left: cx - pad, top: cy - pad, right: cx + pad + 1, bottom: cy + pad + 1 }, width, height);
}

/**
 * Draws the feathered electric-blue border clipped to `clipRect` (or full frame if omitted).
 *
 * @param {Uint8Array} buf
 * @param {number} w
 * @param {number} h
 * @param {number} borderThickness
 * @param {boolean} pulseActive
 * @param {HudDirtyRect | null} [clipRect]
 */
function drawHudBorder(buf, w, h, borderThickness, pulseActive, clipRect = null, hudState = 'active') {
  const glowBoost = pulseActive ? 1.15 : 1.0;
  const style = getHudStateStyle(hudState);
  const minX = clipRect ? clipRect.left : 0;
  const maxX = clipRect ? clipRect.right : w;
  const minY = clipRect ? clipRect.top : 0;
  const maxY = clipRect ? clipRect.bottom : h;

  for (let d = 0; d < borderThickness; d += 1) {
    const falloff = 1 - d / borderThickness;
    const alpha = Math.min(245, Math.round((d < 2 ? 230 : 185 * falloff * falloff) * glowBoost));
    const [r, g, b] = d < 2 ? style.outer : style.inner;
    const drawTop = d >= minY && d < maxY;
    const botY = h - 1 - d;
    const drawBot = botY >= minY && botY < maxY;
    if (drawTop || drawBot) {
      const xs = Math.max(d, minX);
      const xe = Math.min(w - d, maxX);
      for (let x = xs; x < xe; x += 1) {
        if (drawTop) blendPixelBgra(buf, w, h, x, d, r, g, b, alpha);
        if (drawBot) blendPixelBgra(buf, w, h, x, botY, r, g, b, alpha);
      }
    }
    const drawLeft = d >= minX && d < maxX;
    const rightX = w - 1 - d;
    const drawRight = rightX >= minX && rightX < maxX;
    if (drawLeft || drawRight) {
      const ys = Math.max(d + 1, minY);
      const ye = Math.min(h - 1 - d, maxY);
      for (let y = ys; y < ye; y += 1) {
        if (drawLeft) blendPixelBgra(buf, w, h, d, y, r, g, b, alpha);
        if (drawRight) blendPixelBgra(buf, w, h, rightX, y, r, g, b, alpha);
      }
    }
  }
}

/**
 * Draws the top-centre translucent pill and bitmap text clipped to `clipRect`.
 *
 * @param {Uint8Array} buf
 * @param {HudLayout} layout
 * @param {HudDirtyRect | null} [clipRect]
 */
function drawHudPill(buf, layout, clipRect = null, hudState = 'active') {
  const style = getHudStateStyle(hudState);
  const { w, h, text, scale, charAdvance, textW, textH, pillX, pillY, pillW, pillH, radius } = layout;
  if (pillW <= 12 || pillH <= 8) return;
  const pillRect = { left: pillX, top: pillY, right: pillX + pillW, bottom: pillY + pillH };
  if (clipRect && !rectsOverlap(clipRect, pillRect)) return;

  const pxStart = clipRect ? Math.max(0, clipRect.left - pillX) : 0;
  const pxEnd = clipRect ? Math.min(pillW, clipRect.right - pillX) : pillW;
  const pyStart = clipRect ? Math.max(0, clipRect.top - pillY) : 0;
  const pyEnd = clipRect ? Math.min(pillH, clipRect.bottom - pillY) : pillH;

  for (let py = pyStart; py < pyEnd; py += 1) {
    for (let px = pxStart; px < pxEnd; px += 1) {
      let dx = 0;
      if (px < radius) dx = radius - px;
      else if (px >= pillW - radius) dx = px - (pillW - radius - 1);
      const dy = py - radius;
      const dist = Math.hypot(dx, dy);
      if (dx > 0 && dist > radius) continue;
      const isEdge = py === 0 || py === pillH - 1 || (dx > 0 && dist >= radius - 1.5);
      if (isEdge) {
        const [er, eg, eb] = style.outer;
        blendPixelBgra(buf, w, h, pillX + px, pillY + py, er, eg, eb, 220);
      } else {
        blendPixelBgra(buf, w, h, pillX + px, pillY + py, 15, 23, 42, 215);
      }
    }
  }

  const startX = pillX + Math.floor((pillW - textW) / 2);
  const startY = pillY + Math.floor((pillH - textH) / 2);
  for (let ci = 0; ci < text.length; ci += 1) {
    const glyph = FONT_5X7[text[ci]] ?? FONT_5X7[' '];
    const gx = startX + ci * charAdvance;
    if (clipRect && (gx + 5 * scale <= clipRect.left || gx >= clipRect.right)) continue;
    for (let row = 0; row < 7; row += 1) {
      const yBase = startY + row * scale;
      if (clipRect && (yBase + scale <= clipRect.top || yBase >= clipRect.bottom)) continue;
      const bits = glyph[row];
      for (let col = 0; col < 5; col += 1) {
        if ((bits & (1 << (4 - col))) !== 0) {
          for (let sy = 0; sy < scale; sy += 1) {
            const yy = yBase + sy;
            if (clipRect && (yy < clipRect.top || yy >= clipRect.bottom)) continue;
            for (let sx = 0; sx < scale; sx += 1) {
              const xx = gx + col * scale + sx;
              if (clipRect && (xx < clipRect.left || xx >= clipRect.right)) continue;
              blendPixelBgra(buf, w, h, xx, yy, 241, 245, 249, 250);
            }
          }
        }
      }
    }
  }
}

/**
 * Draws the live blue cursor ring and optional activity pulse ring.
 *
 * @param {Uint8Array} buf
 * @param {number} w
 * @param {number} h
 * @param {HudFrameState} state
 */
function drawHudCursor(buf, w, h, state) {
  if (
    typeof state.cursorX !== 'number' ||
    typeof state.cursorY !== 'number' ||
    !Number.isFinite(state.cursorX) ||
    !Number.isFinite(state.cursorY)
  ) {
    return;
  }
  const cx = Math.round(state.cursorX);
  const cy = Math.round(state.cursorY);
  const style = getHudStateStyle(state.hudState);
  const [or, og, ob] = style.outer;
  const [ir, ig, ib] = style.inner;
  const outerR = state.rippleActive ? 30 : state.pulseActive ? 22 : 16;
  for (let dy = -outerR - 2; dy <= outerR + 2; dy += 1) {
    for (let dx = -outerR - 2; dx <= outerR + 2; dx += 1) {
      const dist = Math.hypot(dx, dy);
      if (Math.abs(dist - 14) <= 1.6) {
        blendPixelBgra(buf, w, h, cx + dx, cy + dy, or, og, ob, 225);
      } else if (state.pulseActive && Math.abs(dist - 22) <= 1.4) {
        blendPixelBgra(buf, w, h, cx + dx, cy + dy, ir, ig, ib, 165);
      } else if (state.rippleActive && Math.abs(dist - 30) <= 1.4) {
        blendPixelBgra(buf, w, h, cx + dx, cy + dy, or, og, ob, 135);
      }
    }
  }
}

/**
 * Renders a click-through HUD frame into a premultiplied 32-bit BGRA pixel buffer:
 * - Feathered electric-blue glowing border around all 4 edges
 * - Top-centre translucent dark pill with `"LOCAL MCP ACTIVE - PRESS ESC TO STOP"`
 * - Optional live blue cursor ring + pulse ring
 *
 * @param {Uint8Array} buf
 * @param {number} width
 * @param {number} height
 * @param {HudFrameState} [state]
 */
export function renderHudFrameBgra(buf, width, height, state = {}) {
  buf.fill(0);
  const hudState = state.hudState ?? 'active';
  const banner = state.bannerText ?? getHudStateStyle(hudState).banner;
  const layout = computeHudLayout(width, height, banner);
  drawHudBorder(buf, layout.w, layout.h, layout.borderThickness, Boolean(state.pulseActive), null, hudState);
  drawHudPill(buf, layout, null, hudState);
  drawHudCursor(buf, layout.w, layout.h, state);
}

/**
 * Incrementally updates a premultiplied 32-bit BGRA HUD buffer by clearing and redrawing
 * only the dirty bounding rectangles (previous cursor, new cursor, and border/pill when
 * pulse state changes) instead of zeroing the entire 4K framebuffer on every tick.
 * Returns the list of modified half-open dirty rects.
 *
 * @param {Uint8Array} buf
 * @param {number} width
 * @param {number} height
 * @param {HudFrameState | null} prevState
 * @param {HudFrameState} nextState
 * @returns {HudDirtyRect[]}
 */
export function renderHudFrameDirtyRects(buf, width, height, prevState, nextState) {
  const nextHudState = nextState.hudState ?? 'active';
  const prevHudState = prevState ? (prevState.hudState ?? 'active') : null;
  const nextBanner = nextState.bannerText ?? getHudStateStyle(nextHudState).banner;
  const prevBanner = prevState ? (prevState.bannerText ?? getHudStateStyle(prevHudState ?? 'active').banner) : null;
  const layout = computeHudLayout(width, height, nextBanner);
  const { w, h, borderThickness, pillX, pillY, pillW, pillH } = layout;
  const nextText = String(nextBanner).toUpperCase();
  const prevText = prevBanner !== null ? String(prevBanner).toUpperCase() : null;

  if (!prevState || prevText !== nextText || prevHudState !== nextHudState) {
    renderHudFrameBgra(buf, w, h, nextState);
    return [{ left: 0, top: 0, right: w, bottom: h }];
  }

  const prevCursorRect = getHudCursorRect(
    w,
    h,
    prevState.cursorX,
    prevState.cursorY,
    prevState.pulseActive,
    Boolean(prevState.rippleActive)
  );
  const nextCursorRect = getHudCursorRect(
    w,
    h,
    nextState.cursorX,
    nextState.cursorY,
    nextState.pulseActive,
    Boolean(nextState.rippleActive)
  );
  const pulseChanged = Boolean(prevState.pulseActive) !== Boolean(nextState.pulseActive);

  /** @type {Array<HudDirtyRect | null>} */
  const rawDirty = [prevCursorRect, nextCursorRect];
  if (pulseChanged) {
    rawDirty.push(
      clipToFrame({ left: 0, top: 0, right: w, bottom: borderThickness }, w, h),
      clipToFrame({ left: 0, top: h - borderThickness, right: w, bottom: h }, w, h),
      clipToFrame({ left: 0, top: borderThickness, right: borderThickness, bottom: h - borderThickness }, w, h),
      clipToFrame({ left: w - borderThickness, top: borderThickness, right: w, bottom: h - borderThickness }, w, h)
    );
    if (pillW > 12 && pillH > 8) {
      rawDirty.push(clipToFrame({ left: pillX, top: pillY, right: pillX + pillW, bottom: pillY + pillH }, w, h));
    }
  }

  const dirtyRects = mergeOverlappingRects(rawDirty);
  for (const rect of dirtyRects) {
    clearBufRect(buf, w, rect);
    drawHudBorder(buf, w, h, borderThickness, Boolean(nextState.pulseActive), rect, nextHudState);
    drawHudPill(buf, layout, rect, nextHudState);
  }
  drawHudCursor(buf, w, h, nextState);
  return dirtyRects;
}

/**
 * Win32 layered click-through HUD loop (runs only inside `worker_threads` on Windows).
 */
async function runWin32HudWorker() {
  if (process.platform !== 'win32' || !parentPort) {
    parentPort?.postMessage({ type: 'stopped', reason: 'unsupported_platform' });
    return;
  }

  let running = true;
  let pulseUntil = 0;
  let rippleUntil = 0;
  /** @type {HudVisualState} */
  let currentHudState = 'active';
  /** @type {string | undefined} */
  let currentBannerText = undefined;
  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'stop') {
      running = false;
    } else if (msg.type === 'activity') {
      pulseUntil = Date.now() + 450;
      if (msg.ripple) rippleUntil = Date.now() + 350;
      if (
        msg.hudState === 'active' ||
        msg.hudState === 'paused' ||
        msg.hudState === 'aborted' ||
        msg.hudState === 'done'
      ) {
        currentHudState = msg.hudState;
      }
      if (typeof msg.bannerText === 'string') {
        currentBannerText = msg.bannerText;
      }
    } else if (msg.type === 'state') {
      if (
        msg.hudState === 'active' ||
        msg.hudState === 'paused' ||
        msg.hudState === 'aborted' ||
        msg.hudState === 'done'
      ) {
        currentHudState = msg.hudState;
      }
      currentBannerText = typeof msg.bannerText === 'string' ? msg.bannerText : undefined;
      pulseUntil = Date.now() + 450;
    }
  });

  try {
    const mod = await import('koffi');
    const koffi = mod?.default ?? mod;
    const user32 = koffi.load('user32.dll');
    const gdi32 = koffi.load('gdi32.dll');
    const kernel32 = koffi.load('kernel32.dll');

    const POINT = koffi.struct('LMCP_HUD_POINT', { x: 'long', y: 'long' });
    koffi.struct('LMCP_HUD_SIZE', { cx: 'long', cy: 'long' });
    koffi.struct('LMCP_HUD_BLEND', {
      BlendOp: 'uint8',
      BlendFlags: 'uint8',
      SourceConstantAlpha: 'uint8',
      AlphaFormat: 'uint8',
    });
    koffi.struct('LMCP_HUD_BMIH', {
      biSize: 'uint32',
      biWidth: 'long',
      biHeight: 'long',
      biPlanes: 'uint16',
      biBitCount: 'uint16',
      biCompression: 'uint32',
      biSizeImage: 'uint32',
      biXPelsPerMeter: 'long',
      biYPelsPerMeter: 'long',
      biClrUsed: 'uint32',
      biClrImportant: 'uint32',
    });
    koffi.struct('LMCP_HUD_MSG', {
      hwnd: 'uintptr',
      message: 'uint32',
      wParam: 'uintptr',
      lParam: 'intptr',
      time: 'uint32',
      pt: POINT,
    });

    const GetModuleHandleW = kernel32.func('uintptr __stdcall GetModuleHandleW(str16)');
    const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int)');
    const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ LMCP_HUD_POINT*)');
    const GetAsyncKeyState = user32.func('short __stdcall GetAsyncKeyState(int)');
    const SetProcessDpiAwarenessContext = user32.func('bool __stdcall SetProcessDpiAwarenessContext(intptr)');
    const CreateWindowExW = user32.func(
      'uintptr __stdcall CreateWindowExW(uint32, str16, str16, uint32, int, int, int, int, uintptr, uintptr, uintptr, uintptr)'
    );
    const ShowWindow = user32.func('bool __stdcall ShowWindow(uintptr, int)');
    const DestroyWindow = user32.func('bool __stdcall DestroyWindow(uintptr)');
    const PeekMessageW = user32.func(
      'bool __stdcall PeekMessageW(_Out_ LMCP_HUD_MSG*, uintptr, uint32, uint32, uint32)'
    );
    const TranslateMessage = user32.func('bool __stdcall TranslateMessage(LMCP_HUD_MSG*)');
    const DispatchMessageW = user32.func('intptr __stdcall DispatchMessageW(LMCP_HUD_MSG*)');
    const GetDC = user32.func('uintptr __stdcall GetDC(uintptr)');
    const ReleaseDC = user32.func('int __stdcall ReleaseDC(uintptr, uintptr)');
    const UpdateLayeredWindow = user32.func(
      'bool __stdcall UpdateLayeredWindow(uintptr, uintptr, LMCP_HUD_POINT*, LMCP_HUD_SIZE*, uintptr, LMCP_HUD_POINT*, uint32, LMCP_HUD_BLEND*, uint32)'
    );
    const CreateCompatibleDC = gdi32.func('uintptr __stdcall CreateCompatibleDC(uintptr)');
    const DeleteDC = gdi32.func('bool __stdcall DeleteDC(uintptr)');
    const SelectObject = gdi32.func('uintptr __stdcall SelectObject(uintptr, uintptr)');
    const DeleteObject = gdi32.func('bool __stdcall DeleteObject(uintptr)');
    const CreateDIBSection = gdi32.func(
      'uintptr __stdcall CreateDIBSection(uintptr, LMCP_HUD_BMIH*, uint32, _Out_ uintptr*, uintptr, uint32)'
    );

    try {
      SetProcessDpiAwarenessContext(-4);
    } catch {
      // Ignore if host already set DPI awareness.
    }

    // Prefer explicit workerData bounds, then virtual desktop (SM_*VIRTUALSCREEN), then primary monitor.
    const explicitW = Number(workerData?.width);
    const explicitH = Number(workerData?.height);
    const hasExplicitSize = Number.isFinite(explicitW) && Number.isFinite(explicitH) && explicitW > 0 && explicitH > 0;
    const virtLeft = Number(GetSystemMetrics(76)) || 0;
    const virtTop = Number(GetSystemMetrics(77)) || 0;
    const virtWidth = Number(GetSystemMetrics(78)) || 0;
    const virtHeight = Number(GetSystemMetrics(79)) || 0;
    const primWidth = Number(GetSystemMetrics(0)) || 1920;
    const primHeight = Number(GetSystemMetrics(1)) || 1080;

    const left = hasExplicitSize
      ? Number.isFinite(Number(workerData?.left))
        ? Math.round(Number(workerData.left))
        : 0
      : virtWidth > 0 && virtHeight > 0
        ? virtLeft
        : 0;
    const top = hasExplicitSize
      ? Number.isFinite(Number(workerData?.top))
        ? Math.round(Number(workerData.top))
        : 0
      : virtWidth > 0 && virtHeight > 0
        ? virtTop
        : 0;
    const width = Math.max(320, hasExplicitSize ? Math.round(explicitW) : virtWidth > 0 ? virtWidth : primWidth);
    const height = Math.max(200, hasExplicitSize ? Math.round(explicitH) : virtHeight > 0 ? virtHeight : primHeight);

    // WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
    const exStyle = 0x00080000 | 0x00000020 | 0x00000008 | 0x08000000 | 0x00000080;
    const style = 0x80000000; // WS_POPUP
    const hInstance = GetModuleHandleW(null);
    // Built-in "STATIC" class avoids registering a custom WNDPROC callback over FFI.
    const hwnd = CreateWindowExW(
      exStyle,
      'STATIC',
      'LocalMCP HUD',
      style,
      left,
      top,
      width,
      height,
      0,
      0,
      hInstance,
      0
    );
    if (!hwnd) {
      parentPort.postMessage({ type: 'error', message: 'CreateWindowExW failed for HUD overlay.' });
      return;
    }

    /** @type {number | bigint} */
    let screenDc = 0;
    /** @type {number | bigint} */
    let memDc = 0;
    /** @type {number | bigint} */
    let hBitmap = 0;
    /** @type {number | bigint} */
    let prevObj = 0;
    /** @type {Uint8Array | null} */
    let frameBuf = null;

    try {
      screenDc = GetDC(0);
      if (!screenDc) {
        parentPort.postMessage({ type: 'error', message: 'GetDC failed for HUD overlay.' });
        return;
      }
      memDc = CreateCompatibleDC(screenDc);
      if (!memDc) {
        parentPort.postMessage({ type: 'error', message: 'CreateCompatibleDC failed for HUD overlay.' });
        return;
      }
      const bmih = {
        biSize: 40,
        biWidth: width,
        biHeight: -height, // top-down DIB
        biPlanes: 1,
        biBitCount: 32,
        biCompression: 0, // BI_RGB
        biSizeImage: width * height * 4,
        biXPelsPerMeter: 0,
        biYPelsPerMeter: 0,
        biClrUsed: 0,
        biClrImportant: 0,
      };
      const bitsPtrOut = [0];
      hBitmap = CreateDIBSection(memDc, bmih, 0, bitsPtrOut, 0, 0);
      if (!hBitmap || !bitsPtrOut[0]) {
        parentPort.postMessage({ type: 'error', message: 'CreateDIBSection failed for HUD overlay.' });
        return;
      }
      prevObj = SelectObject(memDc, hBitmap);
      const byteLength = width * height * 4;
      let directView = false;
      try {
        if (typeof koffi.view === 'function') {
          const ab = koffi.view(bitsPtrOut[0], byteLength);
          frameBuf = new Uint8Array(ab);
          directView = true;
        }
      } catch {
        directView = false;
      }
      if (!frameBuf) {
        frameBuf = new Uint8Array(byteLength);
      }

      const dstPt = { x: left, y: top };
      const dstSize = { cx: width, cy: height };
      const srcPt = { x: 0, y: 0 };
      const blend = { BlendOp: 0, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: 1 };
      const msg = { hwnd: 0, message: 0, wParam: 0, lParam: 0, time: 0, pt: { x: 0, y: 0 } };

      ShowWindow(hwnd, 4); // SW_SHOWNOACTIVATE
      parentPort.postMessage({ type: 'started', width, height });

      let lastDraw = 0;
      /** @type {HudFrameState | null} */
      let prevState = null;
      const pt = { x: 0, y: 0 };
      while (running) {
        if ((Number(GetAsyncKeyState(0x1b)) & 0x8000) !== 0) {
          parentPort.postMessage({ type: 'escaped' });
          break;
        }
        while (PeekMessageW(msg, hwnd, 0, 0, 1)) {
          TranslateMessage(msg);
          DispatchMessageW(msg);
        }
        const now = Date.now();
        if (now - lastDraw >= 66 && bitsPtrOut[0]) {
          lastDraw = now;
          GetCursorPos(pt);
          const cursorX = Number(pt.x) - left;
          const cursorY = Number(pt.y) - top;
          const pulseActive = now < pulseUntil;
          const rippleActive = now < rippleUntil;
          if (
            !prevState ||
            cursorX !== prevState.cursorX ||
            cursorY !== prevState.cursorY ||
            pulseActive !== prevState.pulseActive ||
            rippleActive !== prevState.rippleActive ||
            currentHudState !== prevState.hudState ||
            currentBannerText !== prevState.bannerText
          ) {
            /** @type {HudFrameState} */
            const nextState = {
              cursorX,
              cursorY,
              pulseActive,
              rippleActive,
              hudState: currentHudState,
              bannerText: currentBannerText,
            };
            const dirtyRects = renderHudFrameDirtyRects(frameBuf, width, height, prevState, nextState);
            prevState = nextState;
            if (!directView) {
              const rawPtr = bitsPtrOut[0];
              if (typeof rawPtr === 'number' || typeof rawPtr === 'bigint') {
                const basePtr = BigInt(rawPtr);
                for (const rect of dirtyRects) {
                  for (let y = rect.top; y < rect.bottom; y += 1) {
                    const rowStart = (y * width + rect.left) * 4;
                    const rowEnd = (y * width + rect.right) * 4;
                    const slice = frameBuf.subarray(rowStart, rowEnd);
                    koffi.encode(basePtr + BigInt(rowStart), 'uint8', slice, slice.length);
                  }
                }
              } else {
                koffi.encode(rawPtr, 'uint8', frameBuf, frameBuf.length);
              }
            }
            UpdateLayeredWindow(hwnd, screenDc, dstPt, dstSize, memDc, srcPt, 0, blend, 2);
          }
        }
        await new Promise((r) => setTimeout(r, 16));
      }
    } finally {
      frameBuf = null;
      if (prevObj) SelectObject(memDc, prevObj);
      if (hBitmap) DeleteObject(hBitmap);
      if (memDc) DeleteDC(memDc);
      if (screenDc) ReleaseDC(0, screenDc);
      DestroyWindow(hwnd);
      parentPort.postMessage({ type: 'stopped' });
    }
  } catch (err) {
    parentPort.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

if (!isMainThread && parentPort) {
  void runWin32HudWorker();
}
