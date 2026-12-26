// @ts-check
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

export const HUD_BANNER_TEXT = 'LOCAL MCP ACTIVE - PRESS ESC TO STOP';

/**
 * Compact 5x7 uppercase bitmap font (each entry is 7 rows of 5-bit masks).
 * Covers A-Z, 0-9, space, and hyphen so the HUD needs zero external TTF assets.
 *
 * @type {Record<string, number[]>}
 */
const FONT_5X7 = Object.freeze({
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '-': [0, 0, 0, 0b11111, 0, 0, 0],
  A: [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  C: [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
  E: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
  I: [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b11111],
  L: [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
  M: [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
  O: [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  P: [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
  R: [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
  S: [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
  T: [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
  V: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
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
 * Renders a click-through HUD frame into a premultiplied 32-bit BGRA pixel buffer:
 * - Feathered electric-blue glowing border around all 4 edges
 * - Top-centre translucent dark pill with `"LOCAL MCP ACTIVE - PRESS ESC TO STOP"`
 * - Optional live blue cursor ring + pulse ring
 *
 * @param {Uint8Array} buf
 * @param {number} width
 * @param {number} height
 * @param {{
 *   cursorX?: number | null,
 *   cursorY?: number | null,
 *   pulseActive?: boolean,
 *   bannerText?: string,
 * }} [state]
 */
export function renderHudFrameBgra(buf, width, height, state = {}) {
  buf.fill(0);
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const borderThickness = Math.min(10, Math.max(4, Math.floor(Math.min(w, h) / 80)));
  const glowBoost = state.pulseActive ? 1.15 : 1.0;

  // 1. Feathered electric-blue border (#38BDF8 -> #3B82F6)
  for (let d = 0; d < borderThickness; d += 1) {
    const falloff = 1 - d / borderThickness;
    const alpha = Math.min(245, Math.round((d < 2 ? 230 : 185 * falloff * falloff) * glowBoost));
    const r = d < 2 ? 56 : 59;
    const g = d < 2 ? 189 : 130;
    const b = d < 2 ? 248 : 246;
    // Top & bottom edges
    for (let x = d; x < w - d; x += 1) {
      blendPixelBgra(buf, w, h, x, d, r, g, b, alpha);
      blendPixelBgra(buf, w, h, x, h - 1 - d, r, g, b, alpha);
    }
    // Left & right edges
    for (let y = d + 1; y < h - 1 - d; y += 1) {
      blendPixelBgra(buf, w, h, d, y, r, g, b, alpha);
      blendPixelBgra(buf, w, h, w - 1 - d, y, r, g, b, alpha);
    }
  }

  // 2. Top-centre translucent pill with bitmap text
  const text = String(state.bannerText ?? HUD_BANNER_TEXT).toUpperCase();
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

  if (pillW > 12 && pillH > 8) {
    for (let py = 0; py < pillH; py += 1) {
      for (let px = 0; px < pillW; px += 1) {
        let dx = 0;
        if (px < radius) dx = radius - px;
        else if (px >= pillW - radius) dx = px - (pillW - radius - 1);
        const dy = py - radius;
        const dist = Math.hypot(dx, dy);
        if (dx > 0 && dist > radius) continue;
        const isEdge = py === 0 || py === pillH - 1 || (dx > 0 && dist >= radius - 1.5);
        if (isEdge) {
          blendPixelBgra(buf, w, h, pillX + px, pillY + py, 56, 189, 248, 220);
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
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col += 1) {
          if ((bits & (1 << (4 - col))) !== 0) {
            for (let sy = 0; sy < scale; sy += 1) {
              for (let sx = 0; sx < scale; sx += 1) {
                blendPixelBgra(buf, w, h, gx + col * scale + sx, startY + row * scale + sy, 241, 245, 249, 250);
              }
            }
          }
        }
      }
    }
  }

  // 3. Optional live cursor ring + activity pulse ring
  if (typeof state.cursorX === 'number' && typeof state.cursorY === 'number') {
    const cx = Math.round(state.cursorX);
    const cy = Math.round(state.cursorY);
    const outerR = state.pulseActive ? 22 : 16;
    for (let dy = -outerR - 2; dy <= outerR + 2; dy += 1) {
      for (let dx = -outerR - 2; dx <= outerR + 2; dx += 1) {
        const dist = Math.hypot(dx, dy);
        if (Math.abs(dist - 14) <= 1.6) {
          blendPixelBgra(buf, w, h, cx + dx, cy + dy, 56, 189, 248, 225);
        } else if (state.pulseActive && Math.abs(dist - outerR) <= 1.4) {
          blendPixelBgra(buf, w, h, cx + dx, cy + dy, 59, 130, 246, 165);
        }
      }
    }
  }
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
  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'stop') {
      running = false;
    } else if (msg.type === 'activity') {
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

    const left = Number(workerData?.left ?? 0) || 0;
    const top = Number(workerData?.top ?? 0) || 0;
    const width = Math.max(320, Number(workerData?.width) || Number(GetSystemMetrics(0)) || 1920);
    const height = Math.max(200, Number(workerData?.height) || Number(GetSystemMetrics(1)) || 1080);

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

    const screenDc = GetDC(0);
    const memDc = CreateCompatibleDC(screenDc);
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
    const hBitmap = CreateDIBSection(memDc, bmih, 0, bitsPtrOut, 0, 0);
    const prevObj = hBitmap ? SelectObject(memDc, hBitmap) : 0;
    const frameBuf = new Uint8Array(width * height * 4);
    const dstPt = { x: left, y: top };
    const dstSize = { cx: width, cy: height };
    const srcPt = { x: 0, y: 0 };
    const blend = { BlendOp: 0, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: 1 };
    const msg = { hwnd: 0, message: 0, wParam: 0, lParam: 0, time: 0, pt: { x: 0, y: 0 } };

    ShowWindow(hwnd, 4); // SW_SHOWNOACTIVATE
    parentPort.postMessage({ type: 'started', width, height });

    try {
      let lastDraw = 0;
      let lastCursorX = Number.NaN;
      let lastCursorY = Number.NaN;
      let lastPulse = false;
      let drawnOnce = false;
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
          if (!drawnOnce || cursorX !== lastCursorX || cursorY !== lastCursorY || pulseActive !== lastPulse) {
            drawnOnce = true;
            lastCursorX = cursorX;
            lastCursorY = cursorY;
            lastPulse = pulseActive;
            renderHudFrameBgra(frameBuf, width, height, {
              cursorX,
              cursorY,
              pulseActive,
            });
            koffi.encode(bitsPtrOut[0], 'uint8', frameBuf, frameBuf.length);
            UpdateLayeredWindow(hwnd, screenDc, dstPt, dstSize, memDc, srcPt, 0, blend, 2);
          }
        }
        await new Promise((r) => setTimeout(r, 16));
      }
    } finally {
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
