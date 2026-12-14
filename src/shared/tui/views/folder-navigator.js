// @ts-check
import { readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateMountPathSafety } from '../../../local-folder/mount-manager.js';
import { ANSI, fitLine } from '../ansi.js';

/**
 * Interactive directory browser and live mount switcher state machine.
 */
export class FolderNavigatorState {
  /**
   * @param {{
   *   startDir?: string,
   *   initialMounts?: Array<{ path: string, readOnly?: boolean }>,
   *   allowUnsafeHome?: boolean,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.currentDir = path.resolve(opts.startDir || os.homedir());
    this.allowUnsafeHome = Boolean(opts.allowUnsafeHome);
    /** @type {Map<string, { path: string, readOnly: boolean }>} */
    this.mountedByPath = new Map();
    for (const m of opts.initialMounts ?? []) {
      const resolved = path.resolve(m.path);
      this.mountedByPath.set(this._normKey(resolved), {
        path: resolved,
        readOnly: Boolean(m.readOnly),
      });
    }
    /** @type {Array<{ name: string, fullPath: string }>} */
    this.entries = [];
    this.selectedIdx = 0;
    /** @type {string | null} */
    this.warning = null;
    this.refreshEntries();
  }

  /**
   * @param {string} p
   * @returns {string}
   */
  _normKey(p) {
    return process.platform === 'win32' ? p.toLowerCase() : p;
  }

  /**
   * Reads subdirectories of `currentDir`.
   */
  refreshEntries() {
    this.warning = null;
    try {
      const dirents = readdirSync(this.currentDir, { withFileTypes: true });
      this.entries = dirents
        .filter((d) => d.isDirectory())
        .map((d) => ({
          name: d.name,
          fullPath: path.join(this.currentDir, d.name),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      this.entries = [];
      this.warning = err instanceof Error ? err.message : String(err);
    }
    this.selectedIdx = Math.max(0, Math.min(this.selectedIdx, Math.max(0, this.entries.length - 1)));
  }

  moveUp() {
    if (this.entries.length === 0) return;
    this.selectedIdx = Math.max(0, this.selectedIdx - 1);
  }

  moveDown() {
    if (this.entries.length === 0) return;
    this.selectedIdx = Math.min(this.entries.length - 1, this.selectedIdx + 1);
  }

  openSelected() {
    const entry = this.entries[this.selectedIdx];
    if (!entry) return;
    this.currentDir = entry.fullPath;
    this.selectedIdx = 0;
    this.refreshEntries();
  }

  goParent() {
    const parent = path.dirname(this.currentDir);
    if (parent && parent !== this.currentDir) {
      this.currentDir = parent;
      this.selectedIdx = 0;
      this.refreshEntries();
    }
  }

  /**
   * Toggles mount status on the currently selected directory (or `currentDir` if empty),
   * enforcing the safety blocklist.
   *
   * @returns {{ mounted: boolean, path: string, blockedReason?: string }}
   */
  toggleSelectedMount() {
    const target = this.entries[this.selectedIdx]?.fullPath ?? this.currentDir;
    const key = this._normKey(target);
    if (this.mountedByPath.has(key)) {
      this.mountedByPath.delete(key);
      this.warning = null;
      return { mounted: false, path: target };
    }

    const safety = validateMountPathSafety(target, { allowUnsafeHome: this.allowUnsafeHome });
    if (!safety.safe) {
      this.warning = safety.reason || 'Blocked directory.';
      return { mounted: false, path: target, blockedReason: this.warning };
    }

    const safeKey = this._normKey(safety.resolvedPath);
    if (this.mountedByPath.has(safeKey)) {
      this.mountedByPath.delete(safeKey);
      this.warning = null;
      return { mounted: false, path: safety.resolvedPath };
    }

    this.mountedByPath.set(safeKey, { path: safety.resolvedPath, readOnly: false });
    this.warning = null;
    return { mounted: true, path: safety.resolvedPath };
  }

  /**
   * Returns selected mounts as an array ready for `POST /api/folder/mounts`.
   *
   * @returns {Array<{ path: string, readOnly: boolean }>}
   */
  getMounts() {
    return Array.from(this.mountedByPath.values());
  }

  /**
   * Renders the Folder Navigator lines.
   *
   * @param {{ width?: number, maxRows?: number }} [opts]
   * @returns {string[]}
   */
  render(opts = {}) {
    const width = opts.width ?? 100;
    const maxRows = opts.maxRows ?? 16;

    /** @type {string[]} */
    const lines = [
      fitLine(
        `${ANSI.bold}Folder Navigator${ANSI.reset}  Dir: ${ANSI.cyan}${this.currentDir}${ANSI.reset}  Mounted: ${ANSI.green}${this.mountedByPath.size}${ANSI.reset}`,
        width
      ),
      fitLine(
        `${ANSI.dim}[↑/↓] Move  [Enter] Open  [Backspace] Up  [Space] Toggle Mount  [S] Save Mounts${ANSI.reset}`,
        width
      ),
    ];

    if (this.warning) {
      lines.push(fitLine(`${ANSI.red}Blocked: ${this.warning}${ANSI.reset}`, width));
    }
    lines.push('');

    if (this.entries.length === 0) {
      lines.push(fitLine(`  ${ANSI.dim}(no subdirectories)${ANSI.reset}`, width));
      return lines;
    }

    const half = Math.floor(maxRows / 2);
    const start = Math.max(0, Math.min(this.selectedIdx - half, Math.max(0, this.entries.length - maxRows)));
    const slice = this.entries.slice(start, start + maxRows);

    slice.forEach((entry, offset) => {
      const idx = start + offset;
      const cursor = idx === this.selectedIdx ? `${ANSI.cyan}>${ANSI.reset}` : ' ';
      const isMounted = this.mountedByPath.has(this._normKey(entry.fullPath));
      const box = isMounted ? `${ANSI.green}[*]${ANSI.reset}` : '[ ]';
      lines.push(fitLine(`${cursor} ${box} ${entry.name}/`, width));
    });

    return lines;
  }
}
