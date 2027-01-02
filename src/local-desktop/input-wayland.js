// @ts-check
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';

const execFileAsync = promisify(execFile);

/**
 * Minimal Linux input keycode map (`linux/input-event-codes.h`) for common keys used by `ydotool`.
 * @type {Record<string, number>}
 */
export const WAYLAND_KEYCODES = {
  escape: 1,
  esc: 1,
  backspace: 14,
  tab: 15,
  enter: 28,
  return: 28,
  ctrl: 29,
  control: 29,
  shift: 42,
  alt: 56,
  space: 57,
  meta: 125,
  super: 125,
  win: 125,
  cmd: 125,
  up: 103,
  left: 105,
  right: 106,
  down: 108,
  delete: 111,
  home: 102,
  end: 107,
  pageup: 104,
  pagedown: 109,
  a: 30,
  c: 46,
  v: 47,
  x: 45,
  z: 44,
};

/**
 * Resolves a key name to a Linux input keycode for `ydotool key`.
 *
 * @param {string} key
 * @returns {number}
 */
export function resolveWaylandKeycode(key) {
  const norm = String(key || '')
    .trim()
    .toLowerCase();
  if (norm in WAYLAND_KEYCODES) return WAYLAND_KEYCODES[norm];
  throw new Error(`UNMAPPED_KEYSYM: Key "${key}" is not mapped for Wayland ydotool backend.`);
}

/**
 * Checks whether a candidate `ydotoold` socket path exists and is accessible.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {(p: string) => boolean} existsFn
 * @returns {string | null}
 */
export function findYdotooldSocket(env, existsFn = fs.existsSync) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const candidates = [env.YDOTOOL_SOCKET, `/run/user/${uid}/.ydotool_socket`, '/tmp/.ydotool_socket'].filter(
    /** @returns {p is string} */ (p) => typeof p === 'string' && p.trim().length > 0
  );
  for (const sock of candidates) {
    if (existsFn(sock)) return sock;
  }
  return null;
}

/**
 * Creates an opt-in Linux Wayland input backend (`ydotool` pointer+keyboard, or `wtype` keyboard-only fallback).
 * Fails closed with actionable `UNAVAILABLE` diagnostics when `allowWaylandInput` is disabled or helpers are missing.
 *
 * @param {{
 *   allowWaylandInput?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   existsFn?: (p: string) => boolean,
 *   isReadableFn?: (p: string) => boolean,
 *   whichFn?: (bin: string) => Promise<boolean>,
 *   execFn?: (file: string, args: string[], opts: Record<string, unknown>) => Promise<{ stdout: string }>,
 *   virtualBounds?: { left: number, top: number, width: number, height: number },
 * }} [options]
 * @returns {import('./input-adapter.js').DesktopInputBackend}
 */
export function createWaylandInputBackend(options = {}) {
  let allowWaylandInput = options.allowWaylandInput === true;
  const env = options.env ?? process.env;
  const existsFn = options.existsFn ?? fs.existsSync;
  const isReadableFn =
    options.isReadableFn ??
    ((p) => {
      try {
        fs.accessSync(p, fs.constants.R_OK);
        return true;
      } catch {
        return false;
      }
    });
  const execFn =
    options.execFn ??
    ((file, args, execOpts) =>
      execFileAsync(file, args, { ...execOpts, encoding: 'utf8' }).then((r) => ({
        stdout: String(r.stdout ?? ''),
      })));
  const whichFn =
    options.whichFn ??
    (async (bin) => {
      try {
        await execFn('which', [bin], { shell: false, timeout: 2_000, env: buildMinimalSubprocessEnv() });
        return true;
      } catch {
        return false;
      }
    });

  const bounds = options.virtualBounds ?? { left: 0, top: 0, width: 1920, height: 1080 };
  let cursorX = Math.round(bounds.left + bounds.width / 2);
  let cursorY = Math.round(bounds.top + bounds.height / 2);

  /** @type {'ydotool' | 'wtype' | null} */
  let resolvedTool = null;
  /** @type {string | null} */
  let ydotoolSocket = null;

  const ensureReady = async (/** @type {'mouse' | 'keyboard'} */ mode) => {
    if (!allowWaylandInput) {
      throw new Error(
        'UNAVAILABLE: Wayland desktop input is disabled by default. Enable allowWaylandInput in Local Desktop Advanced settings or run `local-mcp doctor --json`.'
      );
    }
    if (!resolvedTool) {
      const hasYdotool = await whichFn('ydotool');
      if (hasYdotool) {
        if (!isReadableFn('/dev/uinput')) {
          throw new Error(
            'UNAVAILABLE: /dev/uinput is missing or unreadable for ydotool. Run `local-mcp doctor --json` for host-specific remediation.'
          );
        }
        ydotoolSocket = findYdotooldSocket(env, existsFn);
        if (!ydotoolSocket) {
          throw new Error(
            'UNAVAILABLE: ydotoold socket is not reachable. Start ydotoold or run `local-mcp doctor --json` for remediation.'
          );
        }
        resolvedTool = 'ydotool';
      } else if (await whichFn('wtype')) {
        resolvedTool = 'wtype';
      } else {
        throw new Error(
          'UNAVAILABLE: Neither ydotool (with ydotoold) nor wtype is installed for Wayland input. Run `local-mcp doctor --json` for installation commands.'
        );
      }
    }
    if (mode === 'mouse' && resolvedTool !== 'ydotool') {
      throw new Error(
        'UNAVAILABLE: Pointer injection requires ydotool on Wayland (wtype supports keyboard input only).'
      );
    }
    return resolvedTool;
  };

  const runYdotool = async (/** @type {string[]} */ args) => {
    await execFn('ydotool', args, {
      shell: false,
      timeout: 5_000,
      env: buildMinimalSubprocessEnv(ydotoolSocket ? { YDOTOOL_SOCKET: ydotoolSocket } : {}),
    });
  };

  return {
    name: 'linux-wayland',

    async getCursorPosition() {
      return { x: cursorX, y: cursorY, virtualBounds: { ...bounds } };
    },

    async mouseMove(x, y) {
      await ensureReady('mouse');
      const rx = Math.round(x);
      const ry = Math.round(y);
      await runYdotool(['mousemove', '--absolute', '-x', String(rx), '-y', String(ry)]);
      cursorX = rx;
      cursorY = ry;
    },

    async mouseButton(button, phase) {
      await ensureReady('mouse');
      // ydotool click bitmask: 0x00=left, 0x01=right, 0x02=middle; 0x40=down, 0x80=up
      const btnCode = button === 'right' ? 0x01 : button === 'middle' ? 0x02 : 0x00;
      const phaseMask = phase === 'down' ? 0x40 : 0x80;
      const hex = `0x${(phaseMask | btnCode).toString(16)}`;
      await runYdotool(['click', hex]);
    },

    async mouseScroll(deltaY, deltaX = 0) {
      await ensureReady('mouse');
      const dy = Math.trunc(deltaY);
      const dx = Math.trunc(deltaX);
      if (dy === 0 && dx === 0) return;
      await runYdotool(['mousemove', '-w', '-x', String(dx), '-y', String(dy)]);
    },

    async keyboardKey(key, phase) {
      const tool = await ensureReady('keyboard');
      if (tool === 'ydotool') {
        const code = resolveWaylandKeycode(key);
        await runYdotool(['key', `${code}:${phase === 'down' ? 1 : 0}`]);
        return;
      }
      // wtype keyboard fallback
      const norm = String(key || '').trim();
      const flag = phase === 'down' ? '-P' : '-p';
      await execFn('wtype', [flag, norm], {
        shell: false,
        timeout: 5_000,
        env: buildMinimalSubprocessEnv(env.WAYLAND_DISPLAY ? { WAYLAND_DISPLAY: env.WAYLAND_DISPLAY } : {}),
      });
    },

    async keyboardType(text) {
      const tool = await ensureReady('keyboard');
      if (tool === 'ydotool') {
        await runYdotool(['type', '--', text]);
        return;
      }
      await execFn('wtype', ['--', text], {
        shell: false,
        timeout: 8_000,
        env: buildMinimalSubprocessEnv(env.WAYLAND_DISPLAY ? { WAYLAND_DISPLAY: env.WAYLAND_DISPLAY } : {}),
      });
    },

    async isEscapeKeyDown() {
      return false;
    },

    /** @param {boolean} enabled */
    setAllowWaylandInput(enabled) {
      allowWaylandInput = enabled === true;
      if (!allowWaylandInput) {
        resolvedTool = null;
      }
    },
  };
}
