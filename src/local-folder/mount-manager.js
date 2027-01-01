// @ts-check
import { realpathSync, statSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { validateMountPathSafety } from '../shared/path-safety.js';

export { validateMountPathSafety };

/**
 * @typedef {Object} FolderMount
 * @property {string} name - Workspace alias (folder basename or explicit alias, unique case-insensitively on Windows).
 * @property {string} rootPath - Canonical real absolute path to the mounted directory.
 * @property {boolean} readOnly - Optional per-mount read-only override.
 * @property {boolean} [allowRemoteMcp] - Whether remote/tunneled AI clients may access this mount.
 * @property {boolean} [ephemeral] - True for transient managed mounts (e.g. Git worktrees) excluded from persistence/watchers/index.
 * @property {string} [worktreeId] - Optional worktree identifier for ephemeral Git worktree mounts.
 * @property {string} [parentMount] - Optional source mount alias for ephemeral Git worktree mounts.
 * @property {string[]} [skill_paths] - Opt-in relative paths inside the mount root to scan for `SKILL.md` metadata.
 * @property {string} addedAt - ISO-8601 timestamp.
 */

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/**
 * Multi-mount workspace jail for `local-folder`.
 *
 * - Starts empty (`[]`) with **no default mount**.
 * - Rejects mounts with duplicate folder names (case-insensitive on Windows).
 * - Resolves `<mountName>/<subpath>` or `(mount, subpath)` with strict traversal,
 *   symlink escape, NUL byte, NTFS ADS, and reserved device name protection.
 */
export class MountManager {
  /**
   * @param {FolderMount[]} [initialMounts]
   */
  constructor(initialMounts = []) {
    /** @type {FolderMount[]} */
    this._mounts = [];
    /** @type {(() => void) | null} Invoked after a mount is added or removed. */
    this.onChange = null;
    for (const m of initialMounts) {
      let rootPath = m.rootPath;
      if (typeof rootPath === 'string' && rootPath.trim()) {
        try {
          rootPath = realpathSync.native(path.resolve(rootPath));
        } catch {
          rootPath = path.resolve(rootPath);
        }
      }
      this._mounts.push({ ...m, rootPath });
    }
  }

  /**
   * Lists all currently mounted folders.
   *
   * @returns {FolderMount[]}
   */
  listMounts() {
    return this._mounts.map((m) => ({ ...m }));
  }

  /**
   * Lists only persistent (non-ephemeral) mounts for config persistence, file watchers, and semantic indexing.
   *
   * @returns {FolderMount[]}
   */
  listPersistentMounts() {
    return this._mounts.filter((m) => !m.ephemeral).map((m) => ({ ...m }));
  }

  /**
   * Normalizes a mount name for duplicate checking.
   *
   * @param {string} name
   * @returns {string}
   */
  _normKey(name) {
    return process.platform === 'win32' ? name.toLowerCase() : name;
  }

  /**
   * Adds a folder mount using its directory basename as the workspace alias.
   * Throws if the directory does not exist, is not a directory, or if a mount
   * with the same folder name already exists.
   *
   * @param {string} folderPath
   * @param {{ readOnly?: boolean, allowRemoteMcp?: boolean, name?: string, ephemeral?: boolean, worktreeId?: string, parentMount?: string, dataDir?: string, skill_paths?: string[] }} [options]
   * @returns {FolderMount}
   */
  addMount(folderPath, options = {}) {
    if (typeof folderPath !== 'string' || !folderPath.trim()) {
      throw new Error('Folder path is required.');
    }
    const resolved = path.resolve(folderPath.trim());
    let st;
    try {
      st = statSync(resolved);
    } catch {
      throw new Error(`Folder does not exist: ${resolved}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Path is not a directory: ${resolved}`);
    }
    const safety = validateMountPathSafety(folderPath.trim(), options.dataDir ? { dataDir: options.dataDir } : {});
    if (!safety.safe) {
      throw new Error(safety.reason || `Refused to mount unsafe path: ${resolved}`);
    }
    const canonical = realpathSync.native(resolved);
    const name =
      typeof options.name === 'string' && options.name.trim() ? options.name.trim() : path.basename(canonical);
    if (!name || name === '.' || name === '..') {
      throw new Error(`Cannot mount root directory without a folder name: ${canonical}`);
    }

    const key = this._normKey(name);
    if (this._mounts.some((m) => this._normKey(m.name) === key)) {
      throw new Error(`A folder named "${name}" is already mounted. Duplicate mount names are not allowed.`);
    }

    /** @type {FolderMount} */
    const mount = {
      name,
      rootPath: canonical,
      readOnly: Boolean(options.readOnly),
      allowRemoteMcp: options.allowRemoteMcp !== undefined ? Boolean(options.allowRemoteMcp) : false,
      ...(options.ephemeral ? { ephemeral: true } : {}),
      ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
      ...(options.parentMount ? { parentMount: options.parentMount } : {}),
      ...(Array.isArray(options.skill_paths) ? { skill_paths: options.skill_paths } : {}),
      addedAt: new Date().toISOString(),
    };
    this._mounts.push(mount);
    this.onChange?.();
    return { ...mount };
  }

  /**
   * Removes a mount by its folder name.
   *
   * @param {string} name
   * @returns {boolean}
   */
  removeMount(name) {
    const key = this._normKey(name);
    const idx = this._mounts.findIndex((m) => this._normKey(m.name) === key);
    if (idx === -1) return false;
    this._mounts.splice(idx, 1);
    this.onChange?.();
    return true;
  }

  /**
   * Atomically replaces all mounts after validating each path against the safety blocklist.
   *
   * @param {Array<{ path: string, readOnly?: boolean, allowRemoteMcp?: boolean }>} nextMounts
   * @param {{ allowUnsafeHome?: boolean }} [opts]
   * @returns {FolderMount[]}
   */
  replaceMounts(nextMounts, opts = {}) {
    /** @type {FolderMount[]} */
    const built = [];
    const seen = new Set();
    for (const item of nextMounts) {
      const safety = validateMountPathSafety(item.path, opts);
      if (!safety.safe) {
        throw new Error(safety.reason || `Unsafe mount path: ${item.path}`);
      }
      const st = statSync(safety.resolvedPath);
      if (!st.isDirectory()) {
        throw new Error(`Path is not a directory: ${safety.resolvedPath}`);
      }
      const canonical = realpathSync.native(safety.resolvedPath);
      const name = path.basename(canonical);
      const key = this._normKey(name);
      if (seen.has(key)) {
        throw new Error(`Duplicate mount name "${name}".`);
      }
      seen.add(key);
      built.push({
        name,
        rootPath: canonical,
        readOnly: Boolean(item.readOnly),
        allowRemoteMcp: item.allowRemoteMcp !== undefined ? Boolean(item.allowRemoteMcp) : false,
        addedAt: new Date().toISOString(),
      });
    }
    this._mounts = built;
    this.onChange?.();
    return this.listMounts();
  }

  /**
   * Updates whether a mounted folder is accessible to remote/tunneled AI clients.
   *
   * @param {string} name
   * @param {boolean} allowRemoteMcp
   * @returns {FolderMount}
   */
  setMountAllowRemote(name, allowRemoteMcp) {
    const key = this._normKey(name);
    const mount = this._mounts.find((m) => this._normKey(m.name) === key);
    if (!mount) {
      throw new Error(`Unknown mount "${name}".`);
    }
    mount.allowRemoteMcp = Boolean(allowRemoteMcp);
    this.onChange?.();
    return { ...mount };
  }

  /**
   * Creates a read-only scoped view over this MountManager that only exposes mounts
   * satisfying `predicate` and rejects direct `resolvePath` / `verifyWithinMount` access
   * to filtered mounts with a uniform error without leaking mount existence.
   *
   * @param {(mount: FolderMount) => boolean} predicate
   * @param {{ deniedMessage?: string }} [options]
   */
  createScopedView(predicate, options = {}) {
    const deniedMessage = options.deniedMessage || 'Mount is not available to remote clients.';
    const self = this;
    return {
      listMounts() {
        return self.listMounts().filter((m) => predicate(m));
      },
      /** @param {string} name */
      getMount(name) {
        const m = self.getMount(name);
        return m && predicate(m) ? { ...m } : null;
      },
      /** @param {{ mount?: string, path?: string, mustExist?: boolean }} input */
      async resolvePath(input) {
        const rawMount = typeof input.mount === 'string' ? input.mount.trim() : '';
        const rawSub = typeof input.path === 'string' ? input.path.replace(/\\/g, '/').replace(/^\/+/, '') : '';
        const targetName =
          rawMount || (rawSub.includes('/') ? rawSub.slice(0, rawSub.indexOf('/')).trim() : rawSub.trim());
        if (!targetName) {
          throw new Error(deniedMessage);
        }
        const m = self.getMount(targetName);
        if (!m || !predicate(m)) {
          throw new Error(deniedMessage);
        }
        return self.resolvePath(input);
      },
      /**
       * Re-verifies containment strictly for mounts allowed by `predicate` (fail closed).
       *
       * @param {string} absPath
       * @param {string} mountName
       * @returns {Promise<void>}
       */
      async verifyWithinMount(absPath, mountName) {
        const m = self.getMount(mountName);
        if (!m || !predicate(m)) {
          throw new Error(deniedMessage);
        }
        return self.verifyWithinMount(absPath, mountName);
      },
    };
  }

  /**
   * Finds a mount by name.
   *
   * @param {string} name
   * @returns {FolderMount | null}
   */
  getMount(name) {
    const key = this._normKey(name);
    return this._mounts.find((m) => this._normKey(m.name) === key) ?? null;
  }

  /**
   * Resolves a caller-supplied path into a canonical absolute path strictly inside a mount.
   * Accepts either `{ mount: 'my-app', path: 'src/index.js' }` or `{ path: 'my-app/src/index.js' }`.
   *
   * @param {{ mount?: string, path?: string, mustExist?: boolean }} input
   * @returns {Promise<{ mount: FolderMount, absPath: string, relPath: string }>}
   */
  async resolvePath(input) {
    if (this._mounts.length === 0) {
      throw new Error('No folders are currently mounted. Add a folder in the Local Folder dashboard first.');
    }

    let mountName = typeof input.mount === 'string' ? input.mount.trim() : '';
    let subPath = typeof input.path === 'string' ? input.path : '';

    if (subPath.includes('\0') || mountName.includes('\0')) {
      throw new Error('Path contains illegal NUL byte.');
    }

    // Normalize slashes (preserve trailing spaces inside segments for validation)
    const normalizedSub = subPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!mountName) {
      const slashIdx = normalizedSub.indexOf('/');
      if (slashIdx === -1) {
        mountName = normalizedSub.trim();
        subPath = '';
      } else {
        mountName = normalizedSub.slice(0, slashIdx).trim();
        subPath = normalizedSub.slice(slashIdx + 1);
      }
    } else {
      subPath = normalizedSub;
    }

    if (!mountName) {
      throw new Error('A mount name is required. Call list_mounts to discover available mounted folders.');
    }

    const mount = this.getMount(mountName);
    if (!mount) {
      throw new Error(`Unknown mount "${mountName}". Call list_mounts to see mounted folders.`);
    }

    // Check segments for traversal, trailing dots/spaces, Windows NTFS ADS, and reserved device names
    const segments = subPath.split('/').filter((s) => s.length > 0);
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        throw new Error('Path traversal ("." or "..") is not allowed.');
      }
      if (/[. ]$/.test(seg)) {
        throw new Error(`Blocked path segment with trailing dot or space: "${seg}".`);
      }
      if (process.platform === 'win32') {
        if (seg.includes(':')) {
          throw new Error(`Blocked NTFS alternate data stream syntax in "${seg}".`);
        }
        if (WINDOWS_RESERVED_RE.test(seg)) {
          throw new Error(`Blocked Windows reserved device name "${seg}".`);
        }
      }
    }

    const candidate = path.resolve(mount.rootPath, ...segments);
    this._assertWithinRoot(mount.rootPath, candidate);

    // Check symlink escape (including dangling symlinks) on the target or nearest existing ancestor
    let probe = candidate;
    /** @type {string[]} */
    const tailSegments = [];
    /** @type {string} */
    let canonicalBase = mount.rootPath;
    while (true) {
      try {
        const real = await realpath(probe);
        this._assertWithinRoot(mount.rootPath, real);
        canonicalBase = real;
        break;
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        if (code === 'ENOENT') {
          try {
            const lst = await lstat(probe);
            if (lst.isSymbolicLink()) {
              throw new Error(`Blocked broken symbolic link "${path.basename(probe)}".`);
            }
          } catch (lstatErr) {
            if (/** @type {NodeJS.ErrnoException} */ (lstatErr)?.code !== 'ENOENT') {
              throw lstatErr;
            }
          }
          if (input.mustExist && probe === candidate) {
            throw new Error(`Path does not exist: ${mount.name}/${subPath}`);
          }
          const parent = path.dirname(probe);
          if (parent === probe) break;
          tailSegments.unshift(path.basename(probe));
          probe = parent;
        } else {
          throw err;
        }
      }
    }

    const canonicalAbs = tailSegments.length > 0 ? path.resolve(canonicalBase, ...tailSegments) : canonicalBase;
    this._assertWithinRoot(mount.rootPath, canonicalAbs);
    const relPath = path.relative(mount.rootPath, canonicalAbs).split(path.sep).join('/');
    return { mount, absPath: canonicalAbs, relPath };
  }

  /**
   * Re-verifies that an absolute path is strictly contained within `mountName` and is not a symlink escape.
   *
   * @param {string} absPath
   * @param {string} mountName
   * @returns {Promise<void>}
   */
  async verifyWithinMount(absPath, mountName) {
    const mount = this.getMount(mountName);
    if (!mount) {
      throw new Error(`Mount "${mountName}" is no longer mounted.`);
    }
    this._assertWithinRoot(mount.rootPath, absPath);
    let probe = absPath;
    while (true) {
      try {
        const lst = await lstat(probe);
        if (lst.isSymbolicLink()) {
          throw new Error(`Blocked symbolic link target "${path.basename(probe)}".`);
        }
        const real = await realpath(probe);
        this._assertWithinRoot(mount.rootPath, real);
        break;
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        if (code === 'ENOENT') {
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
        } else {
          throw err;
        }
      }
    }
  }

  /**
   * @param {string} rootPath
   * @param {string} targetPath
   */
  _assertWithinRoot(rootPath, targetPath) {
    const rel = path.relative(rootPath, targetPath);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error('Path escapes mounted workspace root.');
    }
  }
}
