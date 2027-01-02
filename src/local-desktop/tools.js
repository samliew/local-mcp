// @ts-check
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import clipboard from 'clipboardy';
/** @type {Promise<typeof import('sharp')> | null} */
let _sharpModPromise = null;
async function loadSharp() {
  return (await (_sharpModPromise ??= import('sharp'))).default;
}
import { z } from 'zod';
import { requireApprovalAndRevalidate } from '../shared/approval-guard.js';
import { redactInlineCredentials } from '../shared/audit-log.js';
import { createTtlCache } from '../shared/cache.js';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { loadOptionalPackage } from '../shared/optional-runtime.js';
import { buildScrubbedEnv } from '../shared/preset-runner.js';
import {
  buildCaptureOverlaySvg,
  clampRegion,
  computeCaptureViewport,
  computeFrameHash,
  physicalToImagePoint,
  resolveDisplayTarget,
} from './capture-helpers.js';
import { findMatchingUiNodes, invalidateUiTreeCache, queryOsUiTree } from './ui-tree.js';
import {
  focusWindowWin32,
  listWindowsWin32,
  queryActiveWindowWin32,
  resizeWindowWin32,
  setWindowStateWin32,
} from './win32-window.js';

const execFileAsync = promisify(execFile);

const CAPTURE_TIMEOUT_MS = 10_000;
const OCR_WORKER_INIT_TIMEOUT_MS = 20_000;
const OCR_RECOGNIZE_TIMEOUT_MS = 30_000;

/**
 * Races a promise against a bounded timeout, clearing the timer in `finally`
 * without calling `.unref()` so the awaited promise settles reliably.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} label
 * @returns {Promise<T>}
 */
async function withTimeout(promise, timeoutMs, label) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Default OS active-window query (returns `{ supported: false }` if unavailable).
 *
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ supported: boolean, title?: string, processName?: string }>}
 */
export async function queryActiveWindow(signal) {
  try {
    if (signal?.aborted) return { supported: false };
    if (process.platform === 'win32') {
      const fastWin32 = await queryActiveWindowWin32();
      if (fastWin32) return fastWin32;
      const ps = [
        'Add-Type -TypeDefinition @"',
        'using System; using System.Runtime.InteropServices; using System.Text;',
        '[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
        'public class Win32Fg {',
        '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
        '  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
        '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
        '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);',
        '}',
        '"@',
        '$h=[Win32Fg]::GetForegroundWindow();',
        '$sb=New-Object System.Text.StringBuilder 512;',
        '[void][Win32Fg]::GetWindowText($h,$sb,512);',
        '$p=0; [void][Win32Fg]::GetWindowThreadProcessId($h,[ref]$p);',
        '$proc=Get-Process -Id $p -ErrorAction SilentlyContinue;',
        '$r=New-Object RECT; $hasR=[Win32Fg]::GetWindowRect($h,[ref]$r);',
        '$b=if($hasR -and ($r.Right-$r.Left) -gt 0 -and ($r.Bottom-$r.Top) -gt 0){@{left=$r.Left;top=$r.Top;width=($r.Right-$r.Left);height=($r.Bottom-$r.Top)}}else{$null};',
        '@{title=$sb.ToString();processName=if($proc){$proc.ProcessName}else{""};bounds=$b}|ConvertTo-Json -Compress',
      ].join(' ');
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        timeout: 4_000,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
      const parsed = JSON.parse(stdout.trim() || '{}');
      const b = parsed.bounds && typeof parsed.bounds === 'object' ? parsed.bounds : null;
      return {
        supported: true,
        title: String(parsed.title ?? ''),
        processName: String(parsed.processName ?? ''),
        ...(b && Number(b.width) > 0 && Number(b.height) > 0
          ? {
              bounds: {
                left: Number(b.left) || 0,
                top: Number(b.top) || 0,
                width: Number(b.width),
                height: Number(b.height),
              },
            }
          : {}),
      };
    }
    if (process.platform === 'darwin') {
      const script =
        'tell application "System Events" to get {name, title} of (first application process whose frontmost is true)';
      const { stdout } = await execFileAsync('osascript', ['-e', script], {
        timeout: 3_000,
        ...(signal ? { signal } : {}),
      });
      const parts = stdout.trim().split(',');
      return {
        supported: true,
        processName: (parts[0] ?? '').trim(),
        title: (parts[1] ?? '').trim(),
      };
    }
    const { stdout } = await execFileAsync('xdotool', ['getactivewindow', 'getwindowname'], {
      timeout: 3_000,
      ...(signal ? { signal } : {}),
    });
    return { supported: true, title: stdout.trim(), processName: '' };
  } catch {
    return { supported: false };
  }
}

/**
 * Dynamically loads `screenshot-desktop` to capture a display or list displays.
 *
 * @returns {Promise<{ capture: (opts?: Record<string, unknown>) => Promise<Buffer>, listDisplays: () => Promise<unknown[]> }>}
 */
const DISPLAY_CACHE_TTL_MS = 5_000;

/**
 * Wraps a `listDisplays()` function with a short TTL cache to avoid repeated OS display enumeration.
 *
 * @param {() => Promise<unknown[]>} rawListDisplays
 * @returns {(() => Promise<unknown[]>) & { invalidate: () => void }}
 */
function withDisplayCache(rawListDisplays) {
  /** @type {{ ts: number, value: unknown[] } | null} */
  let cached = null;
  const fn = async () => {
    const now = Date.now();
    if (cached && now - cached.ts < DISPLAY_CACHE_TTL_MS) {
      return cached.value;
    }
    try {
      const list = await rawListDisplays();
      cached = { ts: Date.now(), value: Array.isArray(list) ? list : [] };
      return cached.value;
    } catch (err) {
      cached = null;
      throw err;
    }
  };
  fn.invalidate = () => {
    cached = null;
  };
  return fn;
}

/** @type {Promise<{ capture: (opts?: Record<string, unknown>) => Promise<Buffer>, listDisplays: () => Promise<unknown[]> }> | null} */
let _screenshotProviderPromise = null;

async function _initScreenshotDesktop() {
  const isPureWayland = process.platform === 'linux' && Boolean(process.env.WAYLAND_DISPLAY) && !process.env.DISPLAY;
  if (isPureWayland) {
    return {
      capture: async () => {
        const res = await captureWaylandScreenshot();
        return res.buffer;
      },
      listDisplays: withDisplayCache(async () => [
        {
          id: 'wayland-0',
          name: process.env.WAYLAND_DISPLAY || 'Wayland Display',
          left: 0,
          top: 0,
          width: 1920,
          height: 1080,
          isPrimary: true,
        },
      ]),
    };
  }
  try {
    const nodeScreenshotsPkg = 'node-screenshots';
    const ns = /** @type {any} */ (await import(nodeScreenshotsPkg));
    const Monitor = ns.Monitor ?? ns.default?.Monitor;
    if (Monitor && typeof Monitor.all === 'function') {
      const listDisplays = withDisplayCache(async () => {
        const monitors = Monitor.all();
        return monitors.map((/** @type {any} */ m, /** @type {number} */ idx) => ({
          id: String(typeof m.id === 'function' ? m.id() : (m.id ?? idx)),
          name: String(typeof m.name === 'function' ? m.name() : (m.name ?? `Display ${idx + 1}`)),
          left: Number(typeof m.x === 'function' ? m.x() : (m.x ?? 0)) || 0,
          top: Number(typeof m.y === 'function' ? m.y() : (m.y ?? 0)) || 0,
          width: Number(typeof m.width === 'function' ? m.width() : (m.width ?? 0)) || 0,
          height: Number(typeof m.height === 'function' ? m.height() : (m.height ?? 0)) || 0,
          scaleFactor: Number(typeof m.scaleFactor === 'function' ? m.scaleFactor() : (m.scaleFactor ?? 1)) || 1,
        }));
      });
      return {
        capture: async (/** @type {Record<string, unknown>} */ opts = {}) => {
          try {
            const monitors = Monitor.all();
            if (!Array.isArray(monitors) || monitors.length === 0) {
              throw new Error('No displays detected by node-screenshots.');
            }
            let target;
            if (opts.screen !== undefined) {
              target = monitors.find(
                (/** @type {any} */ m, /** @type {number} */ idx) =>
                  String(typeof m.id === 'function' ? m.id() : (m.id ?? idx)) === String(opts.screen)
              );
              if (!target) {
                throw new Error(`Display "${opts.screen}" was not found.`);
              }
            } else {
              target =
                monitors.find((/** @type {any} */ m) =>
                  typeof m.isPrimary === 'function' ? m.isPrimary() : m.isPrimary
                ) ?? monitors[0];
            }
            const img =
              typeof target.captureImage === 'function'
                ? await withTimeout(target.captureImage(), CAPTURE_TIMEOUT_MS, 'Screen capture')
                : target.captureImageSync();
            return Buffer.from(await withTimeout(img.toPng(), CAPTURE_TIMEOUT_MS, 'Screen capture encode'));
          } catch (err) {
            listDisplays.invalidate();
            throw err;
          }
        },
        listDisplays,
      };
    }
  } catch {
    // Fall back to screenshot-desktop when native binding is unavailable or unsupported.
  }

  const mod = await import('screenshot-desktop');
  const fn = /** @type {any} */ (mod.default ?? mod);
  const rawList = () => (typeof fn.listDisplays === 'function' ? fn.listDisplays() : Promise.resolve([]));
  const cachedList = withDisplayCache(rawList);
  return {
    capture: async (/** @type {Record<string, unknown>} */ opts = {}) => {
      try {
        return await withTimeout(fn(opts), CAPTURE_TIMEOUT_MS, 'Screen capture');
      } catch (err) {
        cachedList.invalidate();
        if (process.platform === 'linux' && Boolean(process.env.WAYLAND_DISPLAY)) {
          const res = await captureWaylandScreenshot();
          return res.buffer;
        }
        throw err;
      }
    },
    listDisplays: cachedList,
  };
}

function loadScreenshotDesktop() {
  if (!_screenshotProviderPromise) {
    _screenshotProviderPromise = _initScreenshotDesktop().catch((err) => {
      _screenshotProviderPromise = null;
      throw err;
    });
  }
  return _screenshotProviderPromise;
}

/**
 * @typedef {Object} DesktopWindowInfo
 * @property {string} id
 * @property {string} title
 * @property {string} processName
 * @property {number} [x]
 * @property {number} [y]
 * @property {number} [width]
 * @property {number} [height]
 */

/**
 * Default OS window list across Windows, macOS, and Linux.
 *
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ supported: boolean, windows: DesktopWindowInfo[] }>}
 */
export async function listDesktopWindows(signal) {
  try {
    if (process.platform === 'win32') {
      const nativeList = await listWindowsWin32();
      if (nativeList) return nativeList;
      const ps = [
        'Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |',
        'Select-Object @{n="id";e={[string]$_.MainWindowHandle}},@{n="title";e={$_.MainWindowTitle}},@{n="processName";e={$_.ProcessName}} |',
        'ConvertTo-Json -Compress',
      ].join(' ');
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        timeout: 4_000,
        windowsHide: true,
        signal,
      });
      const raw = stdout.trim();
      if (!raw) return { supported: true, windows: [] };
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      return {
        supported: true,
        windows: list.map((w) => ({
          id: String(w.id ?? ''),
          title: String(w.title ?? ''),
          processName: String(w.processName ?? ''),
        })),
      };
    }
    if (process.platform === 'darwin') {
      const script =
        'tell application "System Events" to get {name, title of every window} of (every application process whose visible is true)';
      const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 3_000, signal });
      const windows = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((line, i) => ({ id: String(i + 1), title: line, processName: '' }));
      return { supported: true, windows };
    }
    const { stdout } = await execFileAsync('wmctrl', ['-lG'], { timeout: 3_000, signal });
    const windows = stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const parts = line.trim().split(/\s+/);
        return {
          id: parts[0] || '',
          x: Number(parts[2]) || 0,
          y: Number(parts[3]) || 0,
          width: Number(parts[4]) || 0,
          height: Number(parts[5]) || 0,
          processName: '',
          title: parts.slice(7).join(' '),
        };
      });
    return { supported: true, windows };
  } catch {
    return { supported: false, windows: [] };
  }
}

/**
 * Focuses a window by numeric/hex ID or title substring.
 *
 * @param {{ id?: string, title?: string, signal?: AbortSignal }} target
 * @returns {Promise<{ focused: boolean, title?: string }>}
 */
export async function focusDesktopWindow(target) {
  const hasId = target?.id !== undefined && String(target.id).trim() !== '';
  const hasTitle = Boolean(target?.title && String(target.title).trim());
  if (!hasId && !hasTitle) {
    throw new Error('Either a valid window id or non-empty title is required.');
  }
  if (process.platform === 'win32') {
    let useId = false;
    let idNum = 0;
    if (hasId) {
      idNum = Number(target.id);
      if (!Number.isSafeInteger(idNum) || idNum <= 0) {
        throw new Error(`Invalid window id "${target.id}". Expected a positive integer.`);
      }
      useId = true;
    }
    const nativeFocus = await focusWindowWin32(target);
    if (nativeFocus) return nativeFocus;
    const ps = [
      'Add-Type -TypeDefinition @"',
      'using System; using System.Runtime.InteropServices;',
      'public class Win32Focus {',
      '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
      '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
      '}',
      '"@;',
      useId
        ? `$h=[IntPtr]${Math.trunc(idNum)};`
        : "$t=$env:LMCP_WIN_TITLE; $p=Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1; if(-not $p){throw 'Window not found'}; $h=$p.MainWindowHandle;",
      '[void][Win32Focus]::ShowWindow($h, 9);',
      '$ok=[Win32Focus]::SetForegroundWindow($h);',
      '@{focused=$ok}|ConvertTo-Json -Compress',
    ].join(' ');
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 4_000,
      windowsHide: true,
      env: { ...buildScrubbedEnv(), LMCP_WIN_TITLE: String(target.title || '') },
      ...(target.signal ? { signal: target.signal } : {}),
    });
    const parsed = JSON.parse(stdout.trim() || '{}');
    return { focused: Boolean(parsed.focused), ...(target.title ? { title: target.title } : {}) };
  }
  if (process.platform === 'darwin') {
    const titleStr = String(target.title || '').trim();
    if (!titleStr) {
      throw new Error('A non-empty window/application title is required on macOS.');
    }
    await execFileAsync(
      'osascript',
      ['-e', 'on run argv', '-e', 'tell application (item 1 of argv) to activate', '-e', 'end run', '--', titleStr],
      { timeout: 3_000, ...(target.signal ? { signal: target.signal } : {}) }
    );
    return { focused: true, title: titleStr };
  }
  if (target.id) {
    const winId = String(target.id);
    if (winId.startsWith('-') || /[\x00-\x1f\x7f]/.test(winId)) {
      throw new Error('Invalid wmctrl window ID.');
    }
    await execFileAsync('wmctrl', ['-ia', winId], {
      timeout: 3_000,
      ...(target.signal ? { signal: target.signal } : {}),
    });
  } else if (target.title) {
    const winTitle = String(target.title);
    if (winTitle.startsWith('-') || /[\x00-\x1f\x7f]/.test(winTitle)) {
      throw new Error('Invalid wmctrl window title.');
    }
    await execFileAsync('wmctrl', ['-a', winTitle], {
      timeout: 3_000,
      ...(target.signal ? { signal: target.signal } : {}),
    });
  }
  return { focused: true, ...(target.title ? { title: target.title } : {}) };
}

/**
 * Moves/resizes a window by ID or title substring.
 *
 * @param {{ id?: string, title?: string, x: number, y: number, width: number, height: number, signal?: AbortSignal }} target
 * @returns {Promise<{ resized: boolean }>}
 */
export async function resizeDesktopWindow(target) {
  const hasId = target?.id !== undefined && String(target.id).trim() !== '';
  const hasTitle = Boolean(target?.title && String(target.title).trim());
  if (!hasId && !hasTitle) {
    throw new Error('Either a valid window id or non-empty title is required.');
  }
  const width = Number(target.width);
  const height = Number(target.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Window width and height must be positive numbers.');
  }
  if (process.platform === 'win32') {
    let useId = false;
    let idNum = 0;
    if (hasId) {
      idNum = Number(target.id);
      if (!Number.isSafeInteger(idNum) || idNum <= 0) {
        throw new Error(`Invalid window id "${target.id}". Expected a positive integer.`);
      }
      useId = true;
    }
    const nativeResize = await resizeWindowWin32(target);
    if (nativeResize) return nativeResize;
    const ps = [
      'Add-Type -TypeDefinition @"',
      'using System; using System.Runtime.InteropServices;',
      'public class Win32Move {',
      '  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);',
      '}',
      '"@;',
      useId
        ? `$h=[IntPtr]${Math.trunc(idNum)};`
        : "$t=$env:LMCP_WIN_TITLE; $p=Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1; if(-not $p){throw 'Window not found'}; $h=$p.MainWindowHandle;",
      `$ok=[Win32Move]::MoveWindow($h, ${Math.trunc(target.x)}, ${Math.trunc(target.y)}, ${Math.trunc(target.width)}, ${Math.trunc(target.height)}, $true);`,
      '@{resized=$ok}|ConvertTo-Json -Compress',
    ].join(' ');
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 4_000,
      windowsHide: true,
      env: { ...buildScrubbedEnv(), LMCP_WIN_TITLE: String(target.title || '') },
      ...(target.signal ? { signal: target.signal } : {}),
    });
    const parsed = JSON.parse(stdout.trim() || '{}');
    return { resized: Boolean(parsed.resized) };
  }
  if (process.platform === 'linux') {
    const spec = `0,${Math.trunc(target.x)},${Math.trunc(target.y)},${Math.trunc(target.width)},${Math.trunc(target.height)}`;
    if (target.id) {
      const winId = String(target.id);
      if (winId.startsWith('-') || /[\x00-\x1f\x7f]/.test(winId)) {
        throw new Error('Invalid wmctrl window ID.');
      }
      await execFileAsync('wmctrl', ['-ir', winId, '-e', spec], { timeout: 3_000, signal: target.signal });
    } else if (target.title) {
      const winTitle = String(target.title);
      if (winTitle.startsWith('-') || /[\x00-\x1f\x7f]/.test(winTitle)) {
        throw new Error('Invalid wmctrl window title.');
      }
      await execFileAsync('wmctrl', ['-r', winTitle, '-e', spec], { timeout: 3_000, signal: target.signal });
    }
    return { resized: true };
  }
  throw new Error(`window_resize is not supported on ${process.platform}`);
}

/**
 * Minimizes, maximizes, or restores a desktop window by ID or title substring.
 *
 * @param {{ id?: string, title?: string, state: 'minimize' | 'maximize' | 'restore', signal?: AbortSignal }} target
 * @returns {Promise<{ ok: boolean, state: 'minimize' | 'maximize' | 'restore', title?: string }>}
 */
export async function setDesktopWindowState(target) {
  const state = target?.state;
  if (state !== 'minimize' && state !== 'maximize' && state !== 'restore') {
    throw new Error('state must be one of "minimize", "maximize", or "restore".');
  }
  const hasId = target?.id !== undefined && String(target.id).trim() !== '';
  const hasTitle = Boolean(target?.title && String(target.title).trim());
  if (!hasId && !hasTitle) {
    throw new Error('Either a valid window id or non-empty title is required.');
  }
  if (process.platform === 'win32') {
    const nativeRes = await setWindowStateWin32({
      ...(hasId ? { id: String(target.id) } : {}),
      ...(hasTitle ? { title: String(target.title) } : {}),
      state,
    });
    if (nativeRes) return nativeRes;
    const cmdShow = state === 'minimize' ? 6 : state === 'maximize' ? 3 : 9;
    let useId = false;
    let idNum = 0;
    if (hasId) {
      idNum = Number(target.id);
      if (!Number.isSafeInteger(idNum) || idNum <= 0) {
        throw new Error(`Invalid window id "${target.id}". Expected a positive integer.`);
      }
      useId = true;
    }
    const ps = [
      'Add-Type -TypeDefinition @"',
      'using System; using System.Runtime.InteropServices;',
      'public class Win32State {',
      '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
      '}',
      '"@;',
      useId
        ? `$h=[IntPtr]${Math.trunc(idNum)};`
        : "$t=$env:LMCP_WIN_TITLE; $p=Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1; if(-not $p){throw 'Window not found'}; $h=$p.MainWindowHandle;",
      `[void][Win32State]::ShowWindow($h, ${cmdShow});`,
      `@{ok=$true;state='${state}'}|ConvertTo-Json -Compress`,
    ].join(' ');
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      timeout: 4_000,
      windowsHide: true,
      env: { ...buildScrubbedEnv(), LMCP_WIN_TITLE: String(target.title || '') },
      ...(target.signal ? { signal: target.signal } : {}),
    });
    const parsed = JSON.parse(stdout.trim() || '{}');
    return {
      ok: Boolean(parsed.ok ?? true),
      state,
      ...(hasTitle ? { title: String(target.title) } : {}),
    };
  }
  if (process.platform === 'linux') {
    const modeArgs =
      state === 'minimize'
        ? ['-b', 'add,hidden']
        : state === 'maximize'
          ? ['-b', 'add,maximized_vert,maximized_horz']
          : ['-b', 'remove,maximized_vert,maximized_horz,hidden'];
    if (hasId) {
      const winId = String(target.id);
      if (winId.startsWith('-') || /[\x00-\x1f\x7f]/.test(winId)) {
        throw new Error('Invalid wmctrl window ID.');
      }
      await execFileAsync('wmctrl', ['-ir', winId, ...modeArgs], {
        timeout: 3_000,
        ...(target.signal ? { signal: target.signal } : {}),
      });
    } else {
      const winTitle = String(target.title);
      if (winTitle.startsWith('-') || /[\x00-\x1f\x7f]/.test(winTitle)) {
        throw new Error('Invalid wmctrl window title.');
      }
      await execFileAsync('wmctrl', ['-r', winTitle, ...modeArgs], {
        timeout: 3_000,
        ...(target.signal ? { signal: target.signal } : {}),
      });
    }
    return { ok: true, state, ...(hasTitle ? { title: String(target.title) } : {}) };
  }
  throw new Error(`window state "${state}" is not supported on ${process.platform}`);
}

/**
 * Runs offline OCR on a PNG/JPEG buffer using `tesseract.js`.
 *
 * @param {Buffer} imageBuf
 * @param {string} [language]
 * @returns {Promise<{ text: string, confidence: number, language: string }>}
 */
const OCR_WORKER_IDLE_MS = 60_000;
/**
 * @type {Map<string, {
 *   workerPromise: Promise<any>,
 *   queue: Promise<unknown>,
 *   idleTimer: ReturnType<typeof setTimeout> | null,
 *   activeCount: number,
 * }>}
 */
const _ocrWorkerPool = new Map();

/**
 * Terminates all cached warm Tesseract OCR workers (used on shutdown or tests).
 *
 * @returns {Promise<void>}
 */
export async function terminateOcrWorkers() {
  const entries = Array.from(_ocrWorkerPool.entries());
  _ocrWorkerPool.clear();
  await Promise.allSettled(
    entries.map(async ([, entry]) => {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      try {
        const w = await entry.workerPromise;
        await w.terminate();
      } catch {
        // Ignore teardown errors.
      }
    })
  );
}

/**
 * Runs offline OCR on a PNG/JPEG buffer using a warm per-language `tesseract.js` worker
 * with serialised execution and automatic idle eviction.
 *
 * @param {Buffer} imageBuf
 * @param {string} [language]
 * @param {{ includeBoxes?: boolean }} [opts]
 * @returns {Promise<{ text: string, confidence: number, language: string, boxes?: Array<{ text: string, confidence: number, x0: number, y0: number, x1: number, y1: number }> }>}
 */
async function defaultRecognizeImage(imageBuf, language = 'eng', opts = {}) {
  let entry = _ocrWorkerPool.get(language);
  if (!entry) {
    const cachePath = path.join(getDefaultDataDir(), 'tessdata');
    const workerPromise = withTimeout(
      loadOptionalPackage('tesseract.js', { autoInstall: true }).then((mod) => {
        const createWorker = mod.createWorker ?? mod.default?.createWorker;
        if (typeof createWorker !== 'function') {
          throw new Error('tesseract.js createWorker export is unavailable.');
        }
        return createWorker(language, 1, { cachePath });
      }),
      OCR_WORKER_INIT_TIMEOUT_MS,
      `OCR worker init (${language})`
    );
    entry = { workerPromise, queue: Promise.resolve(), idleTimer: null, activeCount: 0 };
    _ocrWorkerPool.set(language, entry);
  }
  const activeEntry = entry;
  activeEntry.activeCount += 1;
  if (activeEntry.idleTimer) {
    clearTimeout(activeEntry.idleTimer);
    activeEntry.idleTimer = null;
  }

  const runTask = async () => {
    try {
      let ocrInput = imageBuf;
      let scaleX = 1;
      let scaleY = 1;
      try {
        const sharpFn = await loadSharp();
        const meta = await sharpFn(imageBuf).metadata();
        const resized = await sharpFn(imageBuf)
          .resize({ width: 1600, withoutEnlargement: true })
          .greyscale()
          .png({ compressionLevel: 1 })
          .toBuffer({ resolveWithObject: true });
        ocrInput = resized.data;
        if (meta.width && resized.info.width) scaleX = meta.width / resized.info.width;
        if (meta.height && resized.info.height) scaleY = meta.height / resized.info.height;
      } catch {
        // Fall back to original buffer if sharp cannot decode synthetic/raw test inputs.
      }
      const worker = await activeEntry.workerPromise;
      const res = await withTimeout(
        worker.recognize(ocrInput),
        OCR_RECOGNIZE_TIMEOUT_MS,
        `OCR recognize (${language})`
      );
      /** @type {{ text: string, confidence: number, language: string, boxes?: Array<{ text: string, confidence: number, x0: number, y0: number, x1: number, y1: number }> }} */
      const out = {
        text: String(res.data?.text ?? '').trim(),
        confidence: Number(res.data?.confidence ?? 0),
        language,
      };
      if (opts.includeBoxes && Array.isArray(res.data?.words)) {
        out.boxes = res.data.words
          .filter((/** @type {any} */ w) => w && w.bbox && String(w.text ?? '').trim())
          .slice(0, 500)
          .map((/** @type {any} */ w) => ({
            text: String(w.text).trim(),
            confidence: Number(w.confidence ?? 0),
            x0: Math.round(Number(w.bbox.x0 ?? 0) * scaleX),
            y0: Math.round(Number(w.bbox.y0 ?? 0) * scaleY),
            x1: Math.round(Number(w.bbox.x1 ?? 0) * scaleX),
            y1: Math.round(Number(w.bbox.y1 ?? 0) * scaleY),
          }));
      }
      return out;
    } catch (err) {
      if (_ocrWorkerPool.get(language) === activeEntry) {
        _ocrWorkerPool.delete(language);
      }
      void activeEntry.workerPromise.then((w) => w.terminate()).catch(() => {});
      throw err;
    } finally {
      activeEntry.activeCount = Math.max(0, activeEntry.activeCount - 1);
      if (activeEntry.activeCount === 0 && _ocrWorkerPool.get(language) === activeEntry) {
        if (activeEntry.idleTimer) clearTimeout(activeEntry.idleTimer);
        activeEntry.idleTimer = setTimeout(() => {
          if (activeEntry.activeCount > 0 || _ocrWorkerPool.get(language) !== activeEntry) return;
          _ocrWorkerPool.delete(language);
          void activeEntry.workerPromise.then((w) => w.terminate()).catch(() => {});
        }, OCR_WORKER_IDLE_MS);
        activeEntry.idleTimer.unref?.();
      }
    }
  };

  const resultPromise = activeEntry.queue.then(runTask, runTask);
  activeEntry.queue = resultPromise.catch(() => {});
  return resultPromise;
}

/**
 * Creates the MCP tool definitions for `LocalDesktopService`.
 *
 * @param {{
 *   clipboard?: { read: () => Promise<string>, write: (text: string) => Promise<void> },
 *   screenshot?: { capture: (opts?: Record<string, unknown>) => Promise<Buffer>, listDisplays: () => Promise<unknown[]> },
 *   activeWindow?: (signal?: AbortSignal) => Promise<{ supported: boolean, title?: string, processName?: string, bounds?: import('./capture-helpers.js').CaptureRegion }>,
 *   getCursorPosition?: () => Promise<{ x: number, y: number }>,
 *   ocr?: (imageBuf: Buffer, language?: string, opts?: { includeBoxes?: boolean }) => Promise<{ text: string, confidence: number, language: string, boxes?: Array<{ text: string, confidence: number, x0: number, y0: number, x1: number, y1: number }> }>,
 *   window?: {
 *     list?: () => Promise<{ supported: boolean, windows: DesktopWindowInfo[] }>,
 *     focus?: (target: { id?: string, title?: string }) => Promise<{ focused: boolean, title?: string }>,
 *     resize?: (target: { id?: string, title?: string, x: number, y: number, width: number, height: number }) => Promise<{ resized: boolean }>,
 *     setState?: (target: { id?: string, title?: string, state: 'minimize' | 'maximize' | 'restore', signal?: AbortSignal }) => Promise<{ ok: boolean, state: 'minimize' | 'maximize' | 'restore', title?: string }>,
 *   },
 * }} [providers]
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createDesktopTools(providers = {}) {
  const clip = providers.clipboard ?? clipboard;
  const getScreen = async () => providers.screenshot ?? (await loadScreenshotDesktop());
  const getActiveWin = providers.activeWindow ?? queryActiveWindow;
  const recognizeImage = providers.ocr ?? defaultRecognizeImage;
  const winProvider = {
    list: providers.window?.list ?? listDesktopWindows,
    focus: providers.window?.focus ?? focusDesktopWindow,
    resize: providers.window?.resize ?? resizeDesktopWindow,
    setState: providers.window?.setState ?? setDesktopWindowState,
  };
  /** @type {ReturnType<typeof createTtlCache<string, { frameHash: string, width: number, height: number, format: string, bytes: number, viewport: import('./capture-helpers.js').CaptureViewport }>>} */
  const lastFrameByKey = createTtlCache({ max: 32, ttlMs: 300_000 });

  return [
    {
      name: 'clipboard_read',
      category: 'read',
      requiredScope: 'desktop:read',
      description: 'Read plain text from the local system clipboard (inline credentials redacted by default).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          max_chars: { type: 'number' },
          redact: {
            type: 'boolean',
            description: 'Redact inline credentials (default: true). Setting false requires operator approval.',
          },
        },
      },
      zodSchema: z.object({
        max_chars: z.number().finite().positive().optional(),
        redact: z.boolean().optional(),
      }),
      outputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          length: { type: 'integer' },
          truncated: { type: 'boolean' },
          redacted: { type: 'boolean' },
        },
        required: ['text', 'length', 'truncated'],
      },
      handler: async (args, ctx) => {
        const shouldRedact = args.redact !== false;
        if (!shouldRedact) {
          await requireApprovalAndRevalidate({
            ctx,
            toolName: 'clipboard_read',
            summary: { redact: false, reason: 'Operator approval required to return unredacted clipboard text.' },
            allowMissingApproval: false,
          });
        }
        const raw = await clip.read();
        const maxChars = Math.min(128_000, Math.max(100, Number(args.max_chars) || 32_000));
        const slice = raw.slice(0, maxChars);
        return {
          text: shouldRedact ? redactInlineCredentials(slice) : slice,
          length: raw.length,
          truncated: raw.length > maxChars,
          redacted: shouldRedact,
        };
      },
    },
    {
      name: 'clipboard_write',
      category: 'write',
      requiredScope: 'desktop:write',
      description: 'Write plain text to the local system clipboard (requires desktop:write and Read-Only OFF).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      zodSchema: z.object({
        text: z.string().max(256_000),
      }),
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, length: { type: 'integer' } },
        required: ['ok', 'length'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (!sec.allowClipboardWrite) {
          throw new Error('Clipboard writes are disabled in Local Desktop settings.');
        }
        const text = String(args.text ?? '');
        if (text.length > 256_000) {
          throw new Error('Clipboard text exceeds 256,000 character limit.');
        }
        await clip.write(text);
        return { ok: true, length: text.length };
      },
    },
    {
      name: 'screen_displays',
      category: 'read',
      requiredScope: 'desktop:read',
      description: 'List connected displays available for screen capture.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      zodSchema: z.object({}),
      outputSchema: {
        type: 'object',
        properties: { displays: { type: 'array' } },
        required: ['displays'],
      },
      handler: async (_args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (!sec.allowScreenCapture) {
          throw new Error('Screen capture is disabled in Local Desktop settings.');
        }
        const scr = await getScreen();
        const displays = await scr.listDisplays();
        return { displays };
      },
    },
    {
      name: 'screen_capture',
      category: 'read',
      requiredScope: 'desktop:read',
      description:
        'Capture a display screenshot (with optional region/active-window crop, cursor marker, 0..1000 grid overlay, and frame deduplication), resized and compressed via sharp.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          screen: { type: 'string', description: 'Optional display ID from screen_displays.' },
          display_index: { type: 'integer', description: 'Optional 0-based display index.' },
          monitor: {
            type: 'string',
            description: 'Semantic monitor selector (auto, primary, external, internal, cursor, or display name).',
          },
          format: { type: 'string', enum: ['jpeg', 'png', 'webp'] },
          max_width: { type: 'number' },
          quality: { type: 'number' },
          region: {
            type: 'object',
            description: 'Optional crop rectangle in display pixels { left, top, width, height }.',
            properties: {
              left: { type: 'number' },
              top: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
            },
            required: ['left', 'top', 'width', 'height'],
          },
          active_window_only: {
            type: 'boolean',
            description: 'When true, crops to the foreground window bounds if available.',
          },
          draw_cursor: {
            type: 'boolean',
            description: 'When true, overlays an electric-blue cursor ring + crosshair at the live cursor position.',
          },
          show_grid: {
            type: 'boolean',
            description: 'When true, overlays a 10x10 0..1000 coordinate grid for precise visual targeting.',
          },
          skip_unchanged: {
            type: 'boolean',
            description:
              'When true, omits the image payload and returns { unchanged: true } if the 64-bit frame hash matches the previous capture.',
          },
        },
      },
      zodSchema: z.object({
        screen: z.string().min(1).max(64).optional(),
        display_index: z.number().int().min(0).optional(),
        monitor: z.string().min(1).max(64).optional(),
        format: z.enum(['jpeg', 'png', 'webp']).optional(),
        max_width: z.number().finite().min(320).max(3840).optional(),
        quality: z.number().finite().min(20).max(100).optional(),
        region: z
          .object({
            left: z.number().finite(),
            top: z.number().finite(),
            width: z.number().finite().positive(),
            height: z.number().finite().positive(),
          })
          .optional(),
        active_window_only: z.boolean().optional(),
        draw_cursor: z.boolean().optional(),
        show_grid: z.boolean().optional(),
        skip_unchanged: z.boolean().optional(),
      }),
      outputSchema: {
        type: 'object',
        properties: {
          width: { type: 'integer' },
          height: { type: 'integer' },
          imageWidth: { type: 'integer' },
          imageHeight: { type: 'integer' },
          displayIndex: { type: 'integer' },
          displayName: { type: 'string' },
          displayBounds: { type: 'object' },
          viewport: { type: 'object' },
          scaleFactor: { type: 'number' },
          format: { type: 'string' },
          bytes: { type: 'integer' },
          frameHash: { type: 'string' },
          unchanged: { type: 'boolean' },
          cursorImage: { type: 'object' },
        },
        required: ['width', 'height', 'format', 'bytes'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (!sec.allowScreenCapture) {
          throw new Error('Screen capture is disabled in Local Desktop settings.');
        }
        const scr = await getScreen();
        const fmt = args.format === 'png' ? 'png' : args.format === 'webp' ? 'webp' : 'jpeg';
        const maxWidth = Math.min(3840, Math.max(320, Number(args.max_width) || sec.maxImageWidth || 1280));
        const quality = Math.min(100, Math.max(20, Number(args.quality) || sec.imageQuality || 80));

        /** @type {{ left: number, top: number, width: number, height: number } | undefined} */
        let displayBounds;
        /** @type {number | undefined} */
        let scaleFactor;
        /** @type {number | undefined} */
        let displayIndex;
        /** @type {string | undefined} */
        let displayName;
        let resolvedScreen = args.screen;

        try {
          const displays = await scr.listDisplays();
          if (Array.isArray(displays) && displays.length > 0) {
            let cursorPos = null;
            const getCursor = providers.getCursorPosition ?? (() => ctx.inputAdapter?.getCursorPosition?.());
            if ((args.monitor === 'cursor' || args.monitor === 'auto') && typeof getCursor === 'function') {
              try {
                cursorPos = await getCursor();
              } catch {
                cursorPos = null;
              }
            }
            const target =
              args.screen !== undefined
                ? resolveDisplayTarget(/** @type {any[]} */ (displays), String(args.screen), cursorPos)
                : resolveDisplayTarget(
                    /** @type {any[]} */ (displays),
                    typeof args.monitor === 'string' ? args.monitor : undefined,
                    cursorPos,
                    { displayIndex: typeof args.display_index === 'number' ? args.display_index : undefined }
                  );
            if (target) {
              displayIndex = target.displayIndex;
              displayName = target.displayName;
              displayBounds = target.bounds;
              scaleFactor = target.scaleFactor;
              if (
                resolvedScreen === undefined &&
                (args.monitor !== undefined || args.display_index !== undefined) &&
                target.displayId !== undefined
              ) {
                resolvedScreen = target.displayId;
              }
            }
          }
        } catch {
          // Optional display bounds enrichment; never fail screen_capture.
        }

        const rawBuf = await scr.capture(
          resolvedScreen !== undefined ? { screen: resolvedScreen, format: 'png' } : { format: 'png' }
        );

        const rawMeta = await (await loadSharp())(rawBuf).metadata();
        const rawWidth = Math.max(1, Number(rawMeta.width) || 1);
        const rawHeight = Math.max(1, Number(rawMeta.height) || 1);

        /** @type {import('./capture-helpers.js').CaptureRegion | null} */
        let cropRegion = null;
        if (args.region && typeof args.region === 'object') {
          cropRegion = clampRegion(/** @type {any} */ (args.region), rawWidth, rawHeight);
        } else if (args.active_window_only) {
          try {
            const fg = await getActiveWin(ctx?.signal);
            const wb = /** @type {{ bounds?: import('./capture-helpers.js').CaptureRegion } | null} */ (fg)?.bounds;
            if (wb && wb.width > 0 && wb.height > 0) {
              const scaleX = displayBounds && displayBounds.width > 0 ? rawWidth / displayBounds.width : 1;
              const scaleY = displayBounds && displayBounds.height > 0 ? rawHeight / displayBounds.height : 1;
              const offsetLeft = displayBounds ? (wb.left - displayBounds.left) * scaleX : wb.left;
              const offsetTop = displayBounds ? (wb.top - displayBounds.top) * scaleY : wb.top;
              cropRegion = clampRegion(
                {
                  left: offsetLeft,
                  top: offsetTop,
                  width: wb.width * scaleX,
                  height: wb.height * scaleY,
                },
                rawWidth,
                rawHeight
              );
            }
          } catch {
            // Fall back to full display capture if foreground window bounds are unavailable.
          }
        }

        let basePipeline = (await loadSharp())(rawBuf);
        if (cropRegion) {
          basePipeline = basePipeline.extract(cropRegion);
        }
        basePipeline = basePipeline.resize({ width: maxWidth, withoutEnlargement: true });
        // Decode to raw pixels once so hashing and final encoding share a single decode pass (no intermediate PNG round-trip).
        const { data: rawPixels, info: resizedInfo } = await basePipeline.raw().toBuffer({ resolveWithObject: true });

        const viewport = computeCaptureViewport({
          displayBounds: displayBounds ?? null,
          cropRegion,
          rawWidth,
          rawHeight,
          imageWidth: resizedInfo.width,
          imageHeight: resizedInfo.height,
        });
        const isInspectionCapture = Boolean(args.region || args.active_window_only || cropRegion);
        if (!isInspectionCapture) {
          ctx.inputAdapter?.setLastCaptureViewport?.(viewport);
        }

        // Hash BEFORE drawing cursor/grid overlays so frame deduplication tracks actual screen content.
        const frameHash = computeFrameHash(rawPixels);
        const cacheKey = `${args.screen ?? 'default'}:${cropRegion ? `${cropRegion.left},${cropRegion.top},${cropRegion.width},${cropRegion.height}` : 'full'}:${maxWidth}:${fmt}:${quality}`;
        const prevFrame = lastFrameByKey.get(cacheKey);
        if (args.skip_unchanged && prevFrame && prevFrame.frameHash === frameHash) {
          return {
            unchanged: true,
            frameHash,
            width: prevFrame.width,
            height: prevFrame.height,
            imageWidth: prevFrame.width,
            imageHeight: prevFrame.height,
            ...(displayIndex !== undefined ? { displayIndex } : {}),
            ...(displayName !== undefined ? { displayName } : {}),
            ...(displayBounds ? { displayBounds } : {}),
            viewport,
            ...(scaleFactor !== undefined ? { scaleFactor } : {}),
            format: fmt,
            bytes: 0,
          };
        }

        /** @type {{ x: number, y: number, inBounds: boolean } | null} */
        let cursorImage = null;
        if (args.draw_cursor) {
          try {
            const getCursor = providers.getCursorPosition ?? (() => ctx.inputAdapter?.getCursorPosition?.());
            const pos = await getCursor();
            if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
              cursorImage = physicalToImagePoint({ x: pos.x, y: pos.y }, viewport);
            }
          } catch {
            // Best-effort cursor overlay; never fail screen_capture.
          }
        }

        let finalPipeline = (await loadSharp())(rawPixels, {
          raw: {
            width: resizedInfo.width,
            height: resizedInfo.height,
            channels: resizedInfo.channels,
          },
        });
        const overlaySvg = buildCaptureOverlaySvg({
          width: resizedInfo.width,
          height: resizedInfo.height,
          showGrid: Boolean(args.show_grid),
          cursor: cursorImage,
        });
        if (overlaySvg) {
          finalPipeline = finalPipeline.composite([{ input: overlaySvg, top: 0, left: 0 }]);
        }
        finalPipeline =
          fmt === 'png'
            ? finalPipeline.png()
            : fmt === 'webp'
              ? finalPipeline.webp({ quality, effort: 2 })
              : finalPipeline.jpeg({ quality, mozjpeg: false });
        const { data: outBuf, info } = await finalPipeline.toBuffer({ resolveWithObject: true });
        const mimeType = fmt === 'png' ? 'image/png' : fmt === 'webp' ? 'image/webp' : 'image/jpeg';

        lastFrameByKey.set(cacheKey, {
          frameHash,
          width: info.width,
          height: info.height,
          format: fmt,
          bytes: outBuf.length,
          viewport,
        });

        ctx.recordScreenshot?.({
          toolName: 'screen_capture',
          mimeType,
          buffer: outBuf,
          originalBytes: rawBuf.length,
          optimizedBytes: outBuf.length,
        });

        return {
          __imageBlock: {
            data: outBuf.toString('base64'),
            mimeType,
          },
          width: info.width,
          height: info.height,
          imageWidth: info.width,
          imageHeight: info.height,
          ...(displayBounds ? { displayBounds } : {}),
          viewport,
          ...(scaleFactor !== undefined ? { scaleFactor } : {}),
          format: fmt,
          bytes: outBuf.length,
          frameHash,
          unchanged: false,
          ...(cursorImage
            ? { cursorImage: { x: cursorImage.x, y: cursorImage.y, inBounds: cursorImage.inBounds } }
            : {}),
        };
      },
    },
    {
      name: 'active_window',
      category: 'read',
      requiredScope: 'desktop:read',
      description: 'Inspect the currently focused desktop window title and process name.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      zodSchema: z.object({}),
      outputSchema: {
        type: 'object',
        properties: {
          supported: { type: 'boolean' },
          title: { type: 'string' },
          processName: { type: 'string' },
        },
        required: ['supported'],
      },
      handler: async (_args, ctx) => {
        return getActiveWin(ctx?.signal);
      },
    },
    {
      name: 'screen_ocr',
      category: 'read',
      requiredScope: 'desktop:read',
      description:
        'Capture a display (or cropped region/active window) and extract visible text offline via Tesseract OCR without needing a vision LLM (inline credentials redacted by default).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          screen: { type: 'string', description: 'Optional display ID.' },
          language: { type: 'string', description: 'Tesseract language code (default "eng").' },
          region: {
            type: 'object',
            description: 'Optional crop rectangle in display pixels { left, top, width, height }.',
            properties: {
              left: { type: 'number' },
              top: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
            },
            required: ['left', 'top', 'width', 'height'],
          },
          active_window_only: {
            type: 'boolean',
            description: 'When true, crops to the foreground window bounds if available.',
          },
          include_boxes: {
            type: 'boolean',
            description: 'When true, returns word bounding boxes { text, confidence, x0, y0, x1, y1 }.',
          },
          redact: {
            type: 'boolean',
            description: 'Redact inline credentials (default: true). Setting false requires operator approval.',
          },
        },
      },
      zodSchema: z.object({
        screen: z.string().trim().min(1).max(64).optional(),
        language: z
          .string()
          .min(2)
          .max(32)
          .regex(/^[a-zA-Z0-9_]+(\+[a-zA-Z0-9_]+)*$/, 'Invalid Tesseract language code')
          .optional(),
        region: z
          .object({
            left: z.number().finite(),
            top: z.number().finite(),
            width: z.number().finite().positive(),
            height: z.number().finite().positive(),
          })
          .optional(),
        active_window_only: z.boolean().optional(),
        include_boxes: z.boolean().optional(),
        redact: z.boolean().optional(),
      }),
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (!sec.allowScreenCapture) {
          throw new Error('Screen capture is disabled in Local Desktop settings.');
        }
        const shouldRedact = args.redact !== false;
        if (!shouldRedact) {
          await requireApprovalAndRevalidate({
            ctx,
            toolName: 'screen_ocr',
            summary: { redact: false, reason: 'Operator approval required to return unredacted OCR text.' },
            allowMissingApproval: false,
          });
        }
        const scr = await getScreen();
        let ocrBuf = await scr.capture(
          args.screen !== undefined ? { screen: args.screen, format: 'png' } : { format: 'png' }
        );
        if (args.region || args.active_window_only) {
          try {
            const sharpFn = await loadSharp();
            const rawMeta = await sharpFn(ocrBuf).metadata();
            const rawWidth = rawMeta.width ?? 1;
            const rawHeight = rawMeta.height ?? 1;
            let cropRegion = null;
            if (args.region && typeof args.region === 'object') {
              cropRegion = clampRegion(/** @type {any} */ (args.region), rawWidth, rawHeight);
            } else if (args.active_window_only) {
              const fg = await getActiveWin(ctx?.signal);
              const wb = /** @type {{ bounds?: import('./capture-helpers.js').CaptureRegion } | null} */ (fg)?.bounds;
              if (wb && wb.width > 0 && wb.height > 0) {
                cropRegion = clampRegion(wb, rawWidth, rawHeight);
              }
            }
            if (cropRegion) {
              ocrBuf = await sharpFn(ocrBuf).extract(cropRegion).png().toBuffer();
            }
          } catch {
            // Fall back to uncropped buffer if sharp cannot decode synthetic test inputs.
          }
        }
        const lang = typeof args.language === 'string' && args.language.trim() ? args.language.trim() : 'eng';
        if (!/^[a-zA-Z0-9_]+(\+[a-zA-Z0-9_]+)*$/.test(lang)) {
          throw new Error(`Invalid Tesseract language code "${lang}".`);
        }
        const includeBoxes = args.include_boxes === true;
        const ocrRes = await recognizeImage(ocrBuf, lang, includeBoxes ? { includeBoxes: true } : undefined);
        const text = String(ocrRes.text ?? '');
        const out = {
          ...ocrRes,
          text: shouldRedact ? redactInlineCredentials(text) : text,
          redacted: shouldRedact,
        };
        if (shouldRedact && Array.isArray(out.boxes)) {
          out.boxes = out.boxes.map((b) => ({ ...b, text: redactInlineCredentials(String(b.text ?? '')) }));
        }
        return out;
      },
    },
    {
      name: 'window_list',
      category: 'read',
      requiredScope: 'desktop:read',
      description: 'List visible top-level desktop windows (id, title, processName).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      zodSchema: z.object({}),
      handler: async (_args, ctx) => winProvider.list(ctx?.signal),
    },
    {
      name: 'window_focus',
      category: 'write',
      requiredScope: 'desktop:write',
      description: 'Bring a desktop window to the foreground by window id or title substring.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Window handle/ID from window_list.' },
          title: { type: 'string', description: 'Case-insensitive title substring to match.' },
        },
      },
      zodSchema: z
        .object({
          id: z.string().min(1).optional(),
          title: z.string().min(1).optional(),
        })
        .refine((v) => Boolean(v.id || v.title), { message: 'Either id or title is required' }),
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "window_focus" is blocked: Local Desktop is in Read-Only mode.');
        }
        if (!sec.allowWindowControl) {
          throw new Error('Window control is disabled in Local Desktop settings.');
        }
        const useElevatedWindow =
          process.platform === 'win32' &&
          Boolean(ctx?.elevatedHelper?.hasCapability?.('desktop.window')) &&
          ctx.elevatedHelper.getStatus?.().method !== 'direct';
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'window_focus',
          summary: { id: args.id, title: args.title },
          opts: useElevatedWindow ? { elevated: true, badge: 'ADMINISTRATOR', grantable: false } : undefined,
          allowMissingApproval: ctx.approvalRequired === false,
          getReadOnly: () => Boolean(ctx.getDesktopSecurity().readOnly),
          revalidate: () => {
            if (!ctx.getDesktopSecurity().allowWindowControl) {
              throw new Error('Tool "window_focus" is blocked: Window control was disabled while awaiting approval.');
            }
          },
        });
        if (useElevatedWindow && ctx.elevatedHelper?.hasCapability?.('desktop.window')) {
          return ctx.elevatedHelper.request(
            'desktop.window.focus',
            {
              ...(args.id ? { id: String(args.id) } : {}),
              ...(args.title ? { title: String(args.title) } : {}),
            },
            { signal: ctx?.signal }
          );
        }
        return winProvider.focus({
          ...(args.id ? { id: String(args.id) } : {}),
          ...(args.title ? { title: String(args.title) } : {}),
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
        });
      },
    },
    {
      name: 'window_resize',
      category: 'write',
      requiredScope: 'desktop:write',
      description: 'Move and resize a desktop window by id or title substring.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          width: { type: 'integer', minimum: 100 },
          height: { type: 'integer', minimum: 100 },
        },
        required: ['x', 'y', 'width', 'height'],
      },
      zodSchema: z
        .object({
          id: z.string().min(1).optional(),
          title: z.string().min(1).optional(),
          x: z.number().int(),
          y: z.number().int(),
          width: z.number().int().min(100),
          height: z.number().int().min(100),
        })
        .refine((v) => Boolean(v.id || v.title), { message: 'Either id or title is required' }),
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "window_resize" is blocked: Local Desktop is in Read-Only mode.');
        }
        if (!sec.allowWindowControl) {
          throw new Error('Window control is disabled in Local Desktop settings.');
        }
        const useElevatedWindow =
          process.platform === 'win32' &&
          Boolean(ctx?.elevatedHelper?.hasCapability?.('desktop.window')) &&
          ctx.elevatedHelper.getStatus?.().method !== 'direct';
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'window_resize',
          summary: {
            id: args.id,
            title: args.title,
            x: args.x,
            y: args.y,
            width: args.width,
            height: args.height,
          },
          opts: useElevatedWindow ? { elevated: true, badge: 'ADMINISTRATOR', grantable: false } : undefined,
          allowMissingApproval: ctx.approvalRequired === false,
          getReadOnly: () => Boolean(ctx.getDesktopSecurity().readOnly),
          revalidate: () => {
            if (!ctx.getDesktopSecurity().allowWindowControl) {
              throw new Error('Tool "window_resize" is blocked: Window control was disabled while awaiting approval.');
            }
          },
        });
        if (useElevatedWindow && ctx.elevatedHelper?.hasCapability?.('desktop.window')) {
          return ctx.elevatedHelper.request(
            'desktop.window.resize',
            {
              ...(args.id ? { id: String(args.id) } : {}),
              ...(args.title ? { title: String(args.title) } : {}),
              x: Number(args.x),
              y: Number(args.y),
              width: Number(args.width),
              height: Number(args.height),
            },
            { signal: ctx?.signal }
          );
        }
        return winProvider.resize({
          ...(args.id ? { id: String(args.id) } : {}),
          ...(args.title ? { title: String(args.title) } : {}),
          x: Number(args.x),
          y: Number(args.y),
          width: Number(args.width),
          height: Number(args.height),
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
        });
      },
    },
    {
      name: 'desktop_snapshot',
      category: 'read',
      requiredScope: 'desktop:read',
      description:
        'Gather displays, active window, window list, and optional clipboard or screenshot in a single concurrent MCP round-trip.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          include_displays: { type: 'boolean', default: true },
          include_active_window: { type: 'boolean', default: true },
          include_windows: { type: 'boolean', default: true },
          include_clipboard: { type: 'boolean', default: false },
          include_screenshot: { type: 'boolean', default: false },
          display: { type: 'integer', minimum: 0 },
          format: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
          max_width: { type: 'integer', minimum: 320, maximum: 3840 },
          skip_unchanged: { type: 'boolean', default: false },
        },
      },
      zodSchema: z.object({
        include_displays: z.boolean().optional(),
        include_active_window: z.boolean().optional(),
        include_windows: z.boolean().optional(),
        include_clipboard: z.boolean().optional(),
        include_screenshot: z.boolean().optional(),
        display: z.number().int().min(0).optional(),
        format: z.enum(['png', 'jpeg', 'webp']).optional(),
        max_width: z.number().int().min(320).max(3840).optional(),
        skip_unchanged: z.boolean().optional(),
      }),
      handler: async (args, ctx) => {
        const includeDisplays = args.include_displays !== false;
        const includeActiveWindow = args.include_active_window !== false;
        const includeWindows = args.include_windows !== false;
        const includeClipboard = args.include_clipboard === true;
        const includeScreenshot = args.include_screenshot === true;
        const sec = ctx.getDesktopSecurity();

        /** @type {Record<string, string>} */
        const errors = {};
        /** @type {Record<string, unknown>} */
        const out = { errors };
        /** @type {Array<Promise<void>>} */
        const tasks = [];

        if (includeDisplays) {
          tasks.push(
            getScreen()
              .then((scr) => scr.listDisplays())
              .then((displays) => {
                out.displays = displays;
              })
              .catch((err) => {
                errors.displays = err instanceof Error ? err.message : String(err);
              })
          );
        }
        if (includeActiveWindow) {
          tasks.push(
            getActiveWin(ctx?.signal)
              .then((aw) => {
                out.activeWindow = aw;
              })
              .catch((err) => {
                errors.activeWindow = err instanceof Error ? err.message : String(err);
              })
          );
        }
        if (includeWindows) {
          tasks.push(
            winProvider
              .list(ctx?.signal)
              .then((wl) => {
                out.windows = wl;
              })
              .catch((err) => {
                errors.windows = err instanceof Error ? err.message : String(err);
              })
          );
        }
        if (includeClipboard) {
          tasks.push(
            clip
              .read()
              .then((text) => {
                const MAX_CLIP = 64 * 1024;
                const truncated = text.length > MAX_CLIP;
                out.clipboard = {
                  text: redactInlineCredentials(truncated ? text.slice(0, MAX_CLIP) : text),
                  length: text.length,
                  ...(truncated ? { truncated: true } : {}),
                };
              })
              .catch((err) => {
                errors.clipboard = err instanceof Error ? err.message : String(err);
              })
          );
        }
        if (includeScreenshot) {
          if (!sec.allowScreenCapture) {
            errors.screenshot = 'Screen capture is disabled in Local Desktop settings.';
          } else {
            const fmt = args.format === 'jpeg' ? 'jpeg' : args.format === 'webp' ? 'webp' : 'png';
            const mimeType = fmt === 'jpeg' ? 'image/jpeg' : fmt === 'webp' ? 'image/webp' : 'image/png';
            const snapMaxWidth = Math.min(3840, Math.max(320, Number(args.max_width) || 1280));
            tasks.push(
              getScreen()
                .then(async (scr) => {
                  /** @type {string | undefined} */
                  let screenId;
                  if (args.display !== undefined) {
                    const displays = await scr.listDisplays().catch(() => []);
                    const target = resolveDisplayTarget(/** @type {any[]} */ (displays), undefined, null, {
                      displayIndex: Number(args.display),
                    });
                    if (!target || target.displayId === undefined) {
                      throw new Error(`Display index ${args.display} was not found.`);
                    }
                    screenId = String(target.displayId);
                  }
                  return scr.capture({
                    format: fmt === 'webp' ? 'png' : fmt,
                    ...(screenId !== undefined ? { screen: screenId } : {}),
                  });
                })
                .then(async (rawBuf) => {
                  let outBuf = rawBuf;
                  let hashInput = rawBuf;
                  let imgWidth = snapMaxWidth;
                  let imgHeight = 0;
                  try {
                    const sharpFn = await loadSharp();
                    const pipe = sharpFn(rawBuf).resize({ width: snapMaxWidth, withoutEnlargement: true });
                    const encoded =
                      fmt === 'png'
                        ? pipe.png()
                        : fmt === 'webp'
                          ? pipe.webp({ quality: 75, effort: 2 })
                          : pipe.jpeg({ quality: 80, mozjpeg: false });
                    const res = await encoded.toBuffer({ resolveWithObject: true });
                    outBuf = res.data;
                    hashInput = outBuf;
                    imgWidth = Number(res.info?.width) || snapMaxWidth;
                    imgHeight = Number(res.info?.height) || 0;
                  } catch {
                    // Fall back to raw buffer when sharp cannot decode synthetic test buffers.
                  }
                  const frameHash = computeFrameHash(hashInput);
                  const snapKey = `snapshot:${args.display ?? 'default'}:${snapMaxWidth}:${fmt}`;
                  const prev = lastFrameByKey.get(snapKey);
                  if (args.skip_unchanged && prev && prev.frameHash === frameHash) {
                    out.screenshot = { mimeType, unchanged: true, frameHash, bytes: 0 };
                    return;
                  }
                  lastFrameByKey.set(snapKey, {
                    frameHash,
                    width: imgWidth,
                    height: imgHeight,
                    format: fmt,
                    bytes: outBuf.length,
                    viewport: {
                      physicalLeft: 0,
                      physicalTop: 0,
                      physicalWidth: imgWidth,
                      physicalHeight: imgHeight,
                      imageWidth: imgWidth,
                      imageHeight: imgHeight,
                      scaleX: 1,
                      scaleY: 1,
                    },
                  });
                  out.screenshot = {
                    mimeType,
                    bytes: outBuf.length,
                    frameHash,
                    unchanged: false,
                    width: imgWidth,
                    height: imgHeight,
                  };
                  out.__imageBlock = {
                    data: outBuf.toString('base64'),
                    mimeType,
                  };
                })
                .catch((err) => {
                  errors.screenshot = err instanceof Error ? err.message : String(err);
                })
            );
          }
        }

        await Promise.all(tasks);
        return out;
      },
    },
    {
      name: 'window_batch_manage',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Focus, resize, minimize, maximize, or restore multiple desktop windows in one MCP call with a single batched approval.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          operations: {
            type: 'array',
            minItems: 1,
            maxItems: 12,
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['focus', 'resize', 'minimize', 'maximize', 'restore'] },
                id: { type: 'string' },
                title: { type: 'string' },
                x: { type: 'integer' },
                y: { type: 'integer' },
                width: { type: 'integer', minimum: 100 },
                height: { type: 'integer', minimum: 100 },
              },
              required: ['action'],
            },
          },
          stop_on_error: { type: 'boolean', default: false },
        },
        required: ['operations'],
      },
      zodSchema: z.object({
        operations: z
          .array(
            z
              .object({
                action: z.enum(['focus', 'resize', 'minimize', 'maximize', 'restore']),
                id: z.string().min(1).optional(),
                title: z.string().min(1).optional(),
                x: z.number().int().optional(),
                y: z.number().int().optional(),
                width: z.number().int().min(100).optional(),
                height: z.number().int().min(100).optional(),
              })
              .refine((v) => Boolean(v.id || v.title), { message: 'Either id or title is required' })
              .refine(
                (v) =>
                  v.action !== 'resize' ||
                  (v.x !== undefined && v.y !== undefined && v.width !== undefined && v.height !== undefined),
                { message: 'resize operations require x, y, width, and height' }
              )
          )
          .min(1)
          .max(12),
        stop_on_error: z.boolean().optional(),
      }),
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "window_batch_manage" is blocked: Local Desktop is in Read-Only mode.');
        }
        if (!sec.allowWindowControl) {
          throw new Error('Window control is disabled in Local Desktop settings.');
        }
        const operations = Array.isArray(args.operations) ? args.operations : [];
        const useElevatedWindow =
          process.platform === 'win32' &&
          Boolean(ctx?.elevatedHelper?.hasCapability?.('desktop.window')) &&
          ctx.elevatedHelper.getStatus?.().method !== 'direct';
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'window_batch_manage',
          summary: {
            count: operations.length,
            operations,
          },
          opts: useElevatedWindow ? { elevated: true, badge: 'ADMINISTRATOR', grantable: false } : undefined,
          allowMissingApproval: ctx.approvalRequired === false,
          getReadOnly: () => Boolean(ctx.getDesktopSecurity().readOnly),
          revalidate: () => {
            if (!ctx.getDesktopSecurity().allowWindowControl) {
              throw new Error(
                'Tool "window_batch_manage" is blocked: Window control was disabled while awaiting approval.'
              );
            }
          },
        });

        const stopOnError = args.stop_on_error === true;
        /** @type {Array<Record<string, unknown>>} */
        const results = [];
        let succeeded = 0;
        let failed = 0;

        for (let i = 0; i < operations.length; i += 1) {
          const op = /** @type {Record<string, unknown>} */ (operations[i]);
          try {
            if (op.action === 'focus') {
              const payload = {
                ...(op.id ? { id: String(op.id) } : {}),
                ...(op.title ? { title: String(op.title) } : {}),
              };
              const res =
                useElevatedWindow && ctx.elevatedHelper?.hasCapability?.('desktop.window')
                  ? await ctx.elevatedHelper.request('desktop.window.focus', payload, { signal: ctx?.signal })
                  : await winProvider.focus({
                      ...payload,
                      ...(ctx?.signal ? { signal: ctx.signal } : {}),
                    });
              succeeded += 1;
              results.push({ index: i, action: 'focus', ok: true, result: res });
            } else if (op.action === 'minimize' || op.action === 'maximize' || op.action === 'restore') {
              const state = /** @type {'minimize' | 'maximize' | 'restore'} */ (op.action);
              const payload = {
                ...(op.id ? { id: String(op.id) } : {}),
                ...(op.title ? { title: String(op.title) } : {}),
                state,
              };
              const res =
                useElevatedWindow && ctx.elevatedHelper?.hasCapability?.('desktop.window')
                  ? await ctx.elevatedHelper.request('desktop.window.setState', payload, { signal: ctx?.signal })
                  : await winProvider.setState({
                      ...payload,
                      ...(ctx?.signal ? { signal: ctx.signal } : {}),
                    });
              succeeded += 1;
              results.push({ index: i, action: state, ok: true, result: res });
            } else {
              const payload = {
                ...(op.id ? { id: String(op.id) } : {}),
                ...(op.title ? { title: String(op.title) } : {}),
                x: Number(op.x),
                y: Number(op.y),
                width: Number(op.width),
                height: Number(op.height),
              };
              const res =
                useElevatedWindow && ctx.elevatedHelper?.hasCapability?.('desktop.window')
                  ? await ctx.elevatedHelper.request('desktop.window.resize', payload, { signal: ctx?.signal })
                  : await winProvider.resize({
                      ...payload,
                      ...(ctx?.signal ? { signal: ctx.signal } : {}),
                    });
              succeeded += 1;
              results.push({ index: i, action: 'resize', ok: true, result: res });
            }
          } catch (err) {
            failed += 1;
            results.push({
              index: i,
              action: String(op.action || ''),
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
            if (stopOnError) break;
          }
        }

        return { results, succeeded, failed };
      },
    },
    {
      name: 'desktop_ui_tree',
      category: 'read',
      requiredScope: 'desktop:read',
      readOnlyAllowed: true,
      description:
        'Inspect the OS UI Automation / Accessibility tree for the active window (masks password/secure text fields as [REDACTED]).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          window_title: { type: 'string', description: 'Optional window title filter.' },
          max_depth: { type: 'number', description: 'Max tree traversal depth (1-8, default: 4).' },
          max_nodes: { type: 'number', description: 'Max total nodes returned (1-500, default: 200).' },
          include_bounds: { type: 'boolean', description: 'Include screen bounding boxes (default: true).' },
        },
      },
      handler: async (args, ctx) => {
        return queryOsUiTree({
          windowTitle: typeof args.window_title === 'string' ? args.window_title : undefined,
          maxDepth: args.max_depth !== undefined ? Number(args.max_depth) : 4,
          maxNodes: args.max_nodes !== undefined ? Number(args.max_nodes) : 200,
          includeBounds: args.include_bounds !== false,
          signal: ctx?.signal,
        });
      },
    },
    {
      name: 'desktop_click_text',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Find a UI control by visible text via the accessibility tree and click its centre (returns disambiguation candidates if multiple matches exist).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Visible label text to locate and click.' },
          match_mode: {
            type: 'string',
            enum: ['exact', 'contains'],
            description: 'Text match mode (default: contains).',
          },
          button: { type: 'string', enum: ['left', 'right', 'double'], description: 'Click action (default: left).' },
        },
        required: ['text'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (sec.readOnly) {
          throw new Error('Tool "desktop_click_text" is blocked: Local Desktop is in Read-Only mode.');
        }
        if (!sec.allowDesktopInput) {
          throw new Error('Desktop input automation is disabled in Local Desktop settings.');
        }
        const text = String(args.text || '').trim();
        if (!text) throw new Error('text is required.');
        const matchMode = args.match_mode === 'exact' ? 'exact' : 'contains';
        const button = args.button === 'right' || args.button === 'double' ? args.button : 'left';
        const queryTreeFn = /** @type {any} */ (providers).queryUiTree ?? queryOsUiTree;
        const tree = await queryTreeFn({ includeBounds: true, signal: ctx?.signal });
        if (!tree.supported) {
          throw new Error(`UI Automation tree unavailable: ${tree.reason || 'unsupported environment'}`);
        }
        const matches = findMatchingUiNodes(tree.nodes, text, matchMode);
        if (matches.length === 0) {
          return { ok: false, clicked: false, ambiguous: false, matchCount: 0, candidates: [] };
        }
        if (matches.length > 1) {
          return {
            ok: false,
            clicked: false,
            ambiguous: true,
            matchCount: matches.length,
            candidates: matches.slice(0, 10),
          };
        }
        const inputProvider = /** @type {any} */ (providers).input ?? /** @type {any} */ (ctx)?.inputAdapter;
        const approvedElevated = Boolean(inputProvider?.isElevated);
        const target = matches[0];
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'desktop_click_text',
          summary: {
            text,
            matchMode,
            button,
            target: target.name,
            role: target.role,
            x: target.x,
            y: target.y,
            ...(approvedElevated ? { elevated: true } : {}),
          },
          opts: {
            elevated: approvedElevated,
            badge: approvedElevated ? 'ADMINISTRATOR' : undefined,
            grantable: !approvedElevated,
            signal: ctx?.signal,
          },
          allowMissingApproval: ctx.approvalRequired === false,
          getReadOnly: () => Boolean(ctx.getDesktopSecurity().readOnly),
          revalidate: () => {
            const secNow = ctx.getDesktopSecurity();
            if (!secNow.allowDesktopInput) {
              throw new Error(
                'Tool "desktop_click_text" is blocked: Desktop input automation was disabled while awaiting approval.'
              );
            }
            if (approvedElevated && secNow.allowElevated === false) {
              throw new Error(
                'Tool "desktop_click_text" is blocked: Elevated Access was disabled while awaiting approval.'
              );
            }
            if (!approvedElevated && inputProvider?.isElevated) {
              throw new Error(
                'Tool "desktop_click_text" is blocked: Desktop input became elevated after non-elevated approval.'
              );
            }
          },
        });
        if (!inputProvider) {
          throw new Error('Desktop input provider is not available.');
        }
        const action = button === 'double' ? 'double_click' : 'click';
        await inputProvider.mouse({
          allowElevated: approvedElevated,
          action,
          button: button === 'right' ? 'right' : 'left',
          x: target.x,
          y: target.y,
          coordinateSpace: 'screen',
          signal: ctx?.signal,
        });
        invalidateUiTreeCache();
        return { ok: true, clicked: true, ambiguous: false, matchCount: 1, target };
      },
    },
  ];
}

/**
 * Captures a screenshot on Linux Wayland via `grim` (wlroots) or `spectacle -b -n -o` (KDE Plasma),
 * writing to a unique `0600` temp file under `/dev/shm` when writable (falling back to `os.tmpdir()`),
 * reading into memory, and unlinking in `finally`.
 *
 * @param {{
 *   execFn?: (file: string, args: string[], opts: Record<string, unknown>) => Promise<{ stdout: string }>,
 *   shmDir?: string,
 *   tmpDir?: string,
 *   fsModule?: typeof fs,
 * }} [opts]
 * @returns {Promise<{ buffer: Buffer, tool: 'grim' | 'spectacle', tempDirUsed: string }>}
 */
export async function captureWaylandScreenshot(opts = {}) {
  const fsMod = opts.fsModule ?? fs;
  const shmDir = opts.shmDir ?? '/dev/shm';
  const fallbackDir = opts.tmpDir ?? os.tmpdir();
  const execFn =
    opts.execFn ??
    ((file, args, execOpts) =>
      execFileAsync(file, args, { ...execOpts, encoding: 'utf8' }).then((r) => ({
        stdout: String(r.stdout ?? ''),
      })));

  /** @type {string} */
  let tempDirUsed;
  try {
    fsMod.accessSync(shmDir, fsMod.constants.W_OK);
    tempDirUsed = shmDir;
  } catch {
    tempDirUsed = fallbackDir;
  }

  const tmpPath = path.join(tempDirUsed, `lmcp-wayland-${process.pid}-${crypto.randomBytes(6).toString('hex')}.png`);
  try {
    // Pre-create with strict 0600 permissions before invoking external capture tool
    fsMod.writeFileSync(tmpPath, Buffer.alloc(0), { mode: 0o600 });
    try {
      await execFn('grim', [tmpPath], { shell: false, timeout: 8_000, env: buildMinimalSubprocessEnv() });
      const buffer = fsMod.readFileSync(tmpPath);
      return { buffer, tool: 'grim', tempDirUsed };
    } catch {
      await execFn('spectacle', ['-b', '-n', '-o', tmpPath], {
        shell: false,
        timeout: 8_000,
        env: buildMinimalSubprocessEnv(),
      });
      const buffer = fsMod.readFileSync(tmpPath);
      return { buffer, tool: 'spectacle', tempDirUsed };
    }
  } finally {
    try {
      if (fsMod.existsSync(tmpPath)) fsMod.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
  }
}
