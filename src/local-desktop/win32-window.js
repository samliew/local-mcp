// @ts-check
import path from 'node:path';

/**
 * In-process Win32 window inspection & control via `koffi` (`user32.dll` / `kernel32.dll`).
 * Eliminates 300–1,500 ms `powershell.exe` + `Add-Type` C# compilation spawns per call on Windows.
 * Returns `null` on non-Windows platforms or if `koffi` fails to load so callers fall back safely.
 */

/** @type {Promise<Record<string, any> | null> | null} */
let _win32ApiPromise = null;

/**
 * Lazily loads `koffi` and binds the needed Win32 functions once per process.
 *
 * @returns {Promise<Record<string, any> | null>}
 */
async function loadWin32Api() {
  if (process.platform !== 'win32') return null;
  if (_win32ApiPromise) return _win32ApiPromise;
  _win32ApiPromise = (async () => {
    try {
      const mod = await import('koffi');
      const koffi = /** @type {any} */ (mod.default ?? mod);
      const RECT = koffi.struct('LMCP_WIN32_RECT', {
        left: 'int32',
        top: 'int32',
        right: 'int32',
        bottom: 'int32',
      });
      const user32 = koffi.load('user32.dll');
      const kernel32 = koffi.load('kernel32.dll');
      return {
        RECT,
        GetForegroundWindow: user32.func('void* __stdcall GetForegroundWindow()'),
        GetWindowTextW: user32.func('int __stdcall GetWindowTextW(void* hWnd, uint16* lpString, int nMaxCount)'),
        GetWindowThreadProcessId: user32.func(
          'uint32 __stdcall GetWindowThreadProcessId(void* hWnd, _Out_ uint32* lpdwProcessId)'
        ),
        GetWindowRect: user32.func('bool __stdcall GetWindowRect(void* hWnd, _Out_ LMCP_WIN32_RECT* lpRect)'),
        IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(void* hWnd)'),
        EnumWindowsProc: koffi.proto('bool __stdcall LMCP_EnumWindowsProc(void* hWnd, intptr lParam)'),
        EnumWindows: user32.func('bool __stdcall EnumWindows(LMCP_EnumWindowsProc* lpEnumFunc, intptr lParam)'),
        koffi,
        SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(void* hWnd)'),
        ShowWindow: user32.func('bool __stdcall ShowWindow(void* hWnd, int nCmdShow)'),
        MoveWindow: user32.func(
          'bool __stdcall MoveWindow(void* hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint)'
        ),
        OpenProcess: kernel32.func(
          'void* __stdcall OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)'
        ),
        QueryFullProcessImageNameW: kernel32.func(
          'bool __stdcall QueryFullProcessImageNameW(void* hProcess, uint32 dwFlags, uint16* lpExeName, _Inout_ uint32* lpdwSize)'
        ),
        CloseHandle: kernel32.func('bool __stdcall CloseHandle(void* hObject)'),
      };
    } catch {
      _win32ApiPromise = null;
      return null;
    }
  })();
  return _win32ApiPromise;
}

/**
 * Decodes a null-terminated UTF-16LE `Uint16Array` buffer.
 *
 * @param {Uint16Array} buf
 * @param {number} len
 * @returns {string}
 */
function decodeUtf16(buf, len) {
  const count = Math.max(0, Math.min(buf.length, len));
  if (count === 0) return '';
  return Buffer.from(buf.buffer, buf.byteOffset, count * 2).toString('utf16le');
}

/**
 * Resolves the executable basename for a Win32 PID without spawning PowerShell.
 *
 * @param {Record<string, any>} api
 * @param {number} pid
 * @returns {string}
 */
function resolveProcessNameWin32(api, pid) {
  if (!pid) return '';
  // PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
  const handle = api.OpenProcess(0x1000, false, pid);
  if (!handle) return '';
  try {
    const nameBuf = new Uint16Array(512);
    const sizeOut = [nameBuf.length];
    const ok = api.QueryFullProcessImageNameW(handle, 0, nameBuf, sizeOut);
    if (!ok || !sizeOut[0]) return '';
    const fullPath = decodeUtf16(nameBuf, sizeOut[0]);
    return path.basename(fullPath, path.extname(fullPath));
  } catch {
    return '';
  } finally {
    try {
      api.CloseHandle(handle);
    } catch {
      // ignore
    }
  }
}

/**
 * Queries the foreground window title, process name, and bounding rect in-process on Windows.
 *
 * @returns {Promise<{ supported: boolean, title?: string, processName?: string, bounds?: { left: number, top: number, width: number, height: number } } | null>}
 */
export async function queryActiveWindowWin32() {
  const api = await loadWin32Api();
  if (!api) return null;
  try {
    const hwnd = api.GetForegroundWindow();
    if (!hwnd) {
      return { supported: true, title: '', processName: '' };
    }
    const titleBuf = new Uint16Array(512);
    const titleLen = Number(api.GetWindowTextW(hwnd, titleBuf, titleBuf.length)) || 0;
    const title = decodeUtf16(titleBuf, titleLen);

    const pidOut = [0];
    api.GetWindowThreadProcessId(hwnd, pidOut);
    const processName = resolveProcessNameWin32(api, Number(pidOut[0]) || 0);

    const rect = { left: 0, top: 0, right: 0, bottom: 0 };
    const hasRect = Boolean(api.GetWindowRect(hwnd, rect));
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;

    return {
      supported: true,
      title,
      processName,
      ...(hasRect && width > 0 && height > 0
        ? {
            bounds: {
              left: rect.left,
              top: rect.top,
              width,
              height,
            },
          }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Lists visible top-level windows in-process on Windows via `EnumWindows`.
 *
 * @returns {Promise<{ supported: boolean, windows: Array<{ id: string, title: string, processName: string, x: number, y: number, width: number, height: number }> } | null>}
 */
export async function listWindowsWin32() {
  const api = await loadWin32Api();
  if (!api) return null;
  /** @type {Array<{ id: string, title: string, processName: string, x: number, y: number, width: number, height: number }>} */
  const windows = [];
  let cb = null;
  try {
    cb = api.koffi.register((/** @type {any} */ hwnd) => {
      try {
        if (!hwnd || !api.IsWindowVisible(hwnd)) return true;
        const titleBuf = new Uint16Array(512);
        const titleLen = Number(api.GetWindowTextW(hwnd, titleBuf, titleBuf.length)) || 0;
        const title = decodeUtf16(titleBuf, titleLen).trim();
        if (!title) return true;
        const pidOut = [0];
        api.GetWindowThreadProcessId(hwnd, pidOut);
        const processName = resolveProcessNameWin32(api, Number(pidOut[0]) || 0);
        const rect = { left: 0, top: 0, right: 0, bottom: 0 };
        const hasRect = Boolean(api.GetWindowRect(hwnd, rect));
        const addr = typeof api.koffi.address === 'function' ? api.koffi.address(hwnd) : 0;
        windows.push({
          id: String(addr || ''),
          title,
          processName,
          x: hasRect ? rect.left : 0,
          y: hasRect ? rect.top : 0,
          width: hasRect ? Math.max(0, rect.right - rect.left) : 0,
          height: hasRect ? Math.max(0, rect.bottom - rect.top) : 0,
        });
      } catch {
        // continue enumerating
      }
      return windows.length < 200;
    }, api.koffi.pointer(api.EnumWindowsProc));
    api.EnumWindows(cb, 0);
    return { supported: true, windows };
  } catch {
    return null;
  } finally {
    if (cb) {
      try {
        api.koffi.unregister(cb);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Finds a visible Win32 window handle by numeric id or case-insensitive title substring.
 *
 * @param {Record<string, any>} api
 * @param {{ id?: string, title?: string }} target
 * @returns {{ hwnd: any, title: string } | null}
 */
function findWindowHandleWin32(api, target) {
  const wantId = target.id !== undefined && String(target.id).trim() !== '' ? String(target.id).trim() : null;
  const wantTitle = target.title ? String(target.title).trim().toLowerCase() : null;
  /** @type {{ hwnd: any, title: string } | null} */
  let found = null;
  let cb = null;
  try {
    cb = api.koffi.register((/** @type {any} */ hwnd) => {
      if (!hwnd) return true;
      const addr = typeof api.koffi.address === 'function' ? String(api.koffi.address(hwnd)) : '';
      if (wantId && addr === wantId) {
        const titleBuf = new Uint16Array(512);
        const titleLen = Number(api.GetWindowTextW(hwnd, titleBuf, titleBuf.length)) || 0;
        found = { hwnd, title: decodeUtf16(titleBuf, titleLen) };
        return false;
      }
      if (!wantId && wantTitle && api.IsWindowVisible(hwnd)) {
        const titleBuf = new Uint16Array(512);
        const titleLen = Number(api.GetWindowTextW(hwnd, titleBuf, titleBuf.length)) || 0;
        const title = decodeUtf16(titleBuf, titleLen);
        if (title.toLowerCase().includes(wantTitle)) {
          found = { hwnd, title };
          return false;
        }
      }
      return true;
    }, api.koffi.pointer(api.EnumWindowsProc));
    api.EnumWindows(cb, 0);
  } finally {
    if (cb) {
      try {
        api.koffi.unregister(cb);
      } catch {
        // ignore
      }
    }
  }
  return found;
}

/**
 * Focuses a window in-process on Windows via `ShowWindow` + `SetForegroundWindow`.
 *
 * @param {{ id?: string, title?: string }} target
 * @returns {Promise<{ focused: boolean, title?: string } | null>}
 */
export async function focusWindowWin32(target) {
  const api = await loadWin32Api();
  if (!api) return null;
  try {
    const match = findWindowHandleWin32(api, target);
    if (!match) return null;
    api.ShowWindow(match.hwnd, 9);
    const ok = Boolean(api.SetForegroundWindow(match.hwnd));
    return { focused: ok, ...(match.title ? { title: match.title } : target.title ? { title: target.title } : {}) };
  } catch {
    return null;
  }
}

/**
 * Moves/resizes a window in-process on Windows via `MoveWindow`.
 *
 * @param {{ id?: string, title?: string, x: number, y: number, width: number, height: number }} target
 * @returns {Promise<{ resized: boolean } | null>}
 */
export async function resizeWindowWin32(target) {
  const api = await loadWin32Api();
  if (!api) return null;
  try {
    const match = findWindowHandleWin32(api, target);
    if (!match) return null;
    const ok = Boolean(
      api.MoveWindow(
        match.hwnd,
        Math.trunc(Number(target.x) || 0),
        Math.trunc(Number(target.y) || 0),
        Math.trunc(Number(target.width)),
        Math.trunc(Number(target.height)),
        true
      )
    );
    return { resized: ok };
  } catch {
    return null;
  }
}

export const SW_MAXIMIZE = 3;
export const SW_MINIMIZE = 6;
export const SW_RESTORE = 9;

/**
 * Changes a window state (minimize, maximize, or restore) in-process on Windows via `ShowWindow`.
 *
 * @param {{ id?: string, title?: string, state: 'minimize' | 'maximize' | 'restore' }} target
 * @returns {Promise<{ ok: boolean, state: 'minimize' | 'maximize' | 'restore', title?: string } | null>}
 */
export async function setWindowStateWin32(target) {
  const cmdShow = target.state === 'minimize' ? SW_MINIMIZE : target.state === 'maximize' ? SW_MAXIMIZE : SW_RESTORE;
  const api = await loadWin32Api();
  if (!api) return null;
  try {
    const match = findWindowHandleWin32(api, target);
    if (!match) return null;
    api.ShowWindow(match.hwnd, cmdShow);
    return {
      ok: true,
      state: target.state,
      ...(match.title ? { title: match.title } : target.title ? { title: target.title } : {}),
    };
  } catch {
    return null;
  }
}
