// @ts-check
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { checkSecretGuard } from './secret-guard.js';
import {
  IGNORED_DIRS,
  WALK_MAX_DEPTH,
  WALK_TIMEOUT_MS,
  inspectSafeChild,
  loadGitignoreFilter,
} from './tools/fs-tools.js';

export const DEFAULT_MAX_INDEXED_FILES = 20_000;
export const DEFAULT_MAX_SUBSCRIBED_URIS = 500;
export const DEFAULT_UPDATE_DEBOUNCE_MS = 100;
export const DEFAULT_LIST_CHANGED_DEBOUNCE_MS = 250;

/**
 * @typedef {Object} WatcherEvent
 * @property {'create' | 'update' | 'delete'} type
 * @property {string} path
 */

/**
 * @typedef {Object} WatcherSubscription
 * @property {() => Promise<void>} unsubscribe
 */

/**
 * @typedef {Object} WatcherModuleLike
 * @property {(dir: string, callback: (err: Error | null, events: WatcherEvent[]) => void, opts?: { ignore?: string[] }) => Promise<WatcherSubscription>} subscribe
 */

/**
 * @typedef {Object} MountWatchEntry
 * @property {string} mountName
 * @property {string} rootPath
 * @property {WatcherSubscription | null} subscription
 * @property {(relPath: string, isDir?: boolean) => boolean} gitignore
 * @property {Set<string> | null} files
 * @property {string[] | null} sortedFiles
 * @property {Promise<string[] | null> | null} indexPromise
 * @property {number} generation
 * @property {boolean} overflowed
 * @property {boolean} ready
 */

/**
 * @typedef {Object} SubscribedUriEntry
 * @property {string} uri
 * @property {string} mountName
 * @property {string} relPath
 * @property {string} normKey
 */

/**
 * @param {string} mountName
 * @param {string} relPath
 * @returns {string}
 */
function makeNormKey(mountName, relPath) {
  const m = process.platform === 'win32' ? mountName.toLowerCase() : mountName;
  const r = process.platform === 'win32' ? relPath.toLowerCase() : relPath;
  return `${m}\0${r}`;
}

/**
 * @param {string} relPath
 * @returns {boolean}
 */
function hasIgnoredSegment(relPath) {
  const parts = relPath.split('/');
  for (const part of parts) {
    if (IGNORED_DIRS.has(part)) return true;
  }
  return false;
}

/**
 * Manages one OS-native recursive `@parcel/watcher` subscription per mounted folder,
 * providing atomic-save-safe resource notifications, debounced `resources/list_changed`,
 * and a bounded `.gitignore`- and Secret-Guard-aware in-memory file index.
 */
export class MountWatcherManager {
  /**
   * @param {{
   *   getMounts: () => import('./mount-manager.js').FolderMount[],
   *   getSecretGuardEnabled: () => boolean,
   *   onResourceUpdated: (uri: string) => void,
   *   onResourcesListChanged: () => void,
   *   watcherModule?: WatcherModuleLike | null,
   *   maxIndexedFiles?: number,
   *   maxSubscribedUris?: number,
   *   updateDebounceMs?: number,
   *   listChangedDebounceMs?: number,
   * }} options
   */
  constructor(options) {
    this._getMounts = options.getMounts;
    this._getSecretGuardEnabled = options.getSecretGuardEnabled;
    this._onResourceUpdated = options.onResourceUpdated;
    this._onResourcesListChanged = options.onResourcesListChanged;
    this._injectedWatcherModule = options.watcherModule;
    /** @type {WatcherModuleLike | null | undefined} */
    this._watcherModule = undefined;
    this._maxIndexedFiles = options.maxIndexedFiles ?? DEFAULT_MAX_INDEXED_FILES;
    this._maxSubscribedUris = options.maxSubscribedUris ?? DEFAULT_MAX_SUBSCRIBED_URIS;
    this._updateDebounceMs = options.updateDebounceMs ?? DEFAULT_UPDATE_DEBOUNCE_MS;
    this._listChangedDebounceMs = options.listChangedDebounceMs ?? DEFAULT_LIST_CHANGED_DEBOUNCE_MS;

    /** @type {'parcel' | 'fallback' | 'inactive'} */
    this._backend = 'inactive';
    /** @type {string | null} */
    this._lastError = null;
    /** @type {Map<string, MountWatchEntry>} */
    this._entries = new Map();
    /** @type {Map<string, SubscribedUriEntry>} */
    this._subscribedUris = new Map();
    /** @type {Map<string, Set<string>>} */
    this._urisByNormKey = new Map();
    /** @type {Map<string, NodeJS.Timeout>} */
    this._updateTimers = new Map();
    /** @type {NodeJS.Timeout | null} */
    this._listChangedTimer = null;
    /** @type {Promise<void>} */
    this._syncChain = Promise.resolve();
    this._stopped = false;
    /** @type {Set<(change: { mountName: string, rootPath: string, unmounted?: boolean, gitignoreChanged?: boolean, events: Array<{ type: "create" | "update" | "delete", relPath: string }> }) => void>} */
    this._changeListeners = new Set();
  }

  /**
   * Registers a change listener notified on file updates, .gitignore changes, and mount removals.
   *
   * @param {(change: { mountName: string, rootPath: string, unmounted?: boolean, gitignoreChanged?: boolean, events: Array<{ type: "create" | "update" | "delete", relPath: string }> }) => void} listener
   * @returns {() => void}
   */
  addChangeListener(listener) {
    this._changeListeners.add(listener);
    return () => {
      this._changeListeners.delete(listener);
    };
  }

  /**
   * Emits a manual file change notification (used in fallback mode or after MCP writes).
   *
   * @param {string} mountName
   * @param {string} relPath
   * @param {"create" | "update" | "delete"} [type="update"]
   */
  notifyFileChange(mountName, relPath, type = 'update') {
    const mount = this._getMounts().find((m) => m.name === mountName);
    if (!mount) return;
    const normRel = String(relPath || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!normRel) return;
    this._emitChange({
      mountName,
      rootPath: mount.rootPath,
      events: [{ type, relPath: normRel }],
    });
  }

  /**
   * @param {{ mountName: string, rootPath: string, unmounted?: boolean, gitignoreChanged?: boolean, events: Array<{ type: "create" | "update" | "delete", relPath: string }> }} payload
   */
  _emitChange(payload) {
    for (const listener of Array.from(this._changeListeners)) {
      try {
        listener(payload);
      } catch {
        // Never let a listener break watcher event dispatch
      }
    }
  }

  /**
   * @returns {Promise<WatcherModuleLike | null>}
   */
  async _loadWatcherModule() {
    if (this._watcherModule !== undefined) return this._watcherModule;
    if (this._injectedWatcherModule !== undefined) {
      this._watcherModule = this._injectedWatcherModule;
      return this._watcherModule;
    }
    try {
      const mod = await import('@parcel/watcher');
      const subscribe =
        typeof mod.subscribe === 'function'
          ? mod.subscribe
          : typeof mod.default?.subscribe === 'function'
            ? mod.default.subscribe
            : null;
      this._watcherModule = subscribe ? { subscribe } : null;
    } catch {
      this._watcherModule = null;
    }
    return this._watcherModule;
  }

  /**
   * Diffs active native watchers against `getMounts()`.
   * Subscribes new mounts and unsubscribes removed mounts cleanly.
   *
   * @param {{ restart?: boolean }} [options]
   * @returns {Promise<void>}
   */
  syncMounts(options = {}) {
    const restart = Boolean(options.restart);
    const run = this._syncChain.then(() => this._syncMountsInternal(restart));
    this._syncChain = run.catch(() => {});
    return restart ? run : this._syncChain;
  }

  /**
   * @param {boolean} restart
   * @returns {Promise<void>}
   */
  async _syncMountsInternal(restart) {
    if (restart) {
      this._stopped = false;
      this._lastError = null;
    } else if (this._stopped) {
      return;
    }
    const mounts = this._getMounts();
    const liveMap = new Map(mounts.map((m) => [m.name, m]));

    // Unsubscribe removed mounts, mounts whose rootPath changed, or all entries on explicit restart
    for (const [name, entry] of Array.from(this._entries.entries())) {
      const next = liveMap.get(name);
      if (restart || !next || next.rootPath !== entry.rootPath) {
        this._entries.delete(name);
        if (!next || next.rootPath !== entry.rootPath) {
          this._clearUrisForMount(name);
          this._emitChange({ mountName: name, rootPath: entry.rootPath, unmounted: true, events: [] });
        }
        await entry.subscription?.unsubscribe().catch(() => {});
      }
    }

    if (mounts.length === 0) {
      const mod = await this._loadWatcherModule();
      this._backend = mod ? 'parcel' : 'fallback';
      return;
    }

    const watcherMod = await this._loadWatcherModule();
    if (!watcherMod) {
      this._backend = 'fallback';
      return;
    }

    const ignoreList = Array.from(IGNORED_DIRS);
    let anyActive = false;
    /** @type {unknown} */
    let firstError = null;
    for (const mount of mounts) {
      if (this._stopped) return;
      const existing = this._entries.get(mount.name);
      if (existing && existing.ready && existing.subscription) {
        anyActive = true;
        continue;
      }
      const gitignore = await loadGitignoreFilter(mount.rootPath);
      /** @type {MountWatchEntry} */
      const entry = {
        mountName: mount.name,
        rootPath: mount.rootPath,
        subscription: null,
        gitignore,
        files: null,
        sortedFiles: null,
        indexPromise: null,
        generation: 0,
        overflowed: false,
        ready: false,
      };
      this._entries.set(mount.name, entry);
      try {
        const sub = await watcherMod.subscribe(
          mount.rootPath,
          (err, events) => {
            if (err || !Array.isArray(events)) return;
            void this._handleEvents(mount.name, entry, events);
          },
          { ignore: ignoreList }
        );
        if (this._stopped || this._entries.get(mount.name) !== entry) {
          await sub.unsubscribe().catch(() => {});
          continue;
        }
        entry.subscription = sub;
        entry.ready = true;
        anyActive = true;
      } catch (err) {
        if (this._entries.get(mount.name) === entry) {
          this._entries.delete(mount.name);
        }
        if (firstError === null) firstError = err;
      }
    }
    this._lastError = firstError ? (firstError instanceof Error ? firstError.message : String(firstError)) : null;
    this._backend = anyActive ? 'parcel' : 'fallback';
    if (restart && firstError !== null) {
      throw firstError;
    }
  }

  /**
   * Unsubscribes all native watchers, clears all debounce timers, and clears all indexes.
   *
   * @returns {Promise<void>}
   */
  async stopAll() {
    this._stopped = true;
    const stopStep = this._syncChain
      .catch(() => {})
      .then(async () => {
        for (const timer of this._updateTimers.values()) clearTimeout(timer);
        this._updateTimers.clear();
        if (this._listChangedTimer) {
          clearTimeout(this._listChangedTimer);
          this._listChangedTimer = null;
        }
        const entries = Array.from(this._entries.values());
        this._entries.clear();
        this._subscribedUris.clear();
        this._urisByNormKey.clear();
        await Promise.all(entries.map((e) => e.subscription?.unsubscribe().catch(() => {})));
        this._backend = 'inactive';
      });
    this._syncChain = stopStep;
    await stopStep;
  }

  /**
   * @param {string} mountName
   * @returns {boolean}
   */
  isWatchingMount(mountName) {
    const entry = this._entries.get(mountName);
    return Boolean(entry && entry.ready && entry.subscription);
  }

  /**
   * Registers a logical URI subscription backed by the mount's recursive watcher.
   *
   * @param {string} uri
   * @param {string} mountName
   * @param {string} relPath
   */
  subscribeUri(uri, mountName, relPath) {
    if (this._subscribedUris.has(uri)) return;
    if (this._subscribedUris.size >= this._maxSubscribedUris) {
      throw new Error(`Too many resource subscriptions (max ${this._maxSubscribedUris}).`);
    }
    const normRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const normKey = makeNormKey(mountName, normRel);
    this._subscribedUris.set(uri, {
      uri,
      mountName,
      relPath: normRel,
      normKey,
    });
    let set = this._urisByNormKey.get(normKey);
    if (!set) {
      set = new Set();
      this._urisByNormKey.set(normKey, set);
    }
    set.add(uri);
  }

  /**
   * @param {string} uri
   */
  unsubscribeUri(uri) {
    const existing = this._subscribedUris.get(uri);
    if (existing) {
      const set = this._urisByNormKey.get(existing.normKey);
      if (set) {
        set.delete(uri);
        if (set.size === 0) this._urisByNormKey.delete(existing.normKey);
      }
    }
    this._subscribedUris.delete(uri);
    const timer = this._updateTimers.get(uri);
    if (timer) {
      clearTimeout(timer);
      this._updateTimers.delete(uri);
    }
  }

  /**
   * Marks one or all mount indexes dirty so they rebuild lazily on the next query.
   *
   * @param {string} [mountName]
   */
  invalidateMount(mountName) {
    if (mountName) {
      const entry = this._entries.get(mountName);
      if (entry) {
        entry.generation += 1;
        entry.files = null;
        entry.sortedFiles = null;
        entry.indexPromise = null;
        entry.overflowed = false;
      }
      return;
    }
    for (const entry of this._entries.values()) {
      entry.generation += 1;
      entry.files = null;
      entry.sortedFiles = null;
      entry.indexPromise = null;
      entry.overflowed = false;
    }
  }

  /**
   * Returns a sorted snapshot of indexed relative file paths for `mountName`,
   * or `null` if the mount is not actively watched or has overflowed `maxIndexedFiles`.
   *
   * @param {string} mountName
   * @param {{ reportProgress?: (progress: number, total?: number, message?: string) => void, signal?: AbortSignal }} [options]
   * @returns {Promise<string[] | null>}
   */
  async getIndexedFiles(mountName, options = {}) {
    if (options.signal?.aborted) {
      throw new Error('Request cancelled.');
    }
    const entry = this._entries.get(mountName);
    if (!entry || !entry.ready || !entry.subscription || entry.overflowed) {
      return null;
    }
    if (entry.files) {
      if (!entry.sortedFiles) {
        entry.sortedFiles = Array.from(entry.files).sort();
      }
      return entry.sortedFiles.slice();
    }
    if (!entry.indexPromise) {
      /** @type {Promise<string[] | null>} */
      const buildPromise = this._buildIndex(entry, { reportProgress: options.reportProgress }).finally(() => {
        if (this._entries.get(mountName) === entry && entry.indexPromise === buildPromise) {
          entry.indexPromise = null;
        }
      });
      entry.indexPromise = buildPromise;
    }
    const signal = options.signal;
    if (!signal) {
      return entry.indexPromise;
    }
    /** @type {() => void} */
    let onAbort = () => {};
    /** @type {Promise<never>} */
    const abortPromise = new Promise((_resolve, reject) => {
      onAbort = () => reject(new Error('Request cancelled.'));
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([entry.indexPromise, abortPromise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * @param {MountWatchEntry} entry
   * @param {{ reportProgress?: (progress: number, total?: number, message?: string) => void }} options
   * @returns {Promise<string[] | null>}
   */
  async _buildIndex(entry, options) {
    const buildGen = entry.generation;
    const sgEnabled = this._getSecretGuardEnabled();
    const gitignore = await loadGitignoreFilter(entry.rootPath);
    if (this._stopped || this._entries.get(entry.mountName) !== entry || entry.generation !== buildGen) {
      return null;
    }
    entry.gitignore = gitignore;

    /** @type {Set<string>} */
    const collected = new Set();
    /** @type {Set<string>} */
    const visitedRealDirs = new Set([entry.rootPath]);
    const deadline = Date.now() + WALK_TIMEOUT_MS;
    let scanned = 0;

    /** @param {string} dir @param {number} depth */
    const walk = async (dir, depth) => {
      if (
        this._stopped ||
        depth > WALK_MAX_DEPTH ||
        Date.now() > deadline ||
        entry.overflowed ||
        entry.generation !== buildGen
      ) {
        return;
      }
      /** @type {import('node:fs').Dirent[]} */
      let dirents;
      try {
        dirents = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
        if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') return;
        throw err;
      }
      for (const e of dirents) {
        if (this._stopped || Date.now() > deadline || entry.overflowed || entry.generation !== buildGen) return;
        if (IGNORED_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        const safe = await inspectSafeChild(entry.rootPath, full, sgEnabled);
        if (!safe.ok) continue;
        if (entry.gitignore(safe.canonicalRel, safe.isDir)) continue;
        if (safe.isDir) {
          if (visitedRealDirs.has(safe.realPath)) continue;
          visitedRealDirs.add(safe.realPath);
          await walk(safe.realPath, depth + 1);
        } else if (safe.isFile) {
          scanned += 1;
          if (scanned % 500 === 0) {
            options.reportProgress?.(scanned, undefined, 'Indexing files');
          }
          collected.add(safe.canonicalRel);
          if (collected.size > this._maxIndexedFiles) {
            if (!entry.overflowed) {
              this._warnOverflow(entry);
            }
            entry.overflowed = true;
            entry.files = null;
            return;
          }
        }
      }
    };

    await walk(entry.rootPath, 0);
    if (this._stopped || this._entries.get(entry.mountName) !== entry || entry.generation !== buildGen) {
      return null;
    }
    if (entry.overflowed) return null;
    if (Date.now() > deadline) {
      // Incomplete walk due to timeout; do not cache a partial index.
      return null;
    }
    entry.files = collected;
    entry.sortedFiles = Array.from(collected).sort();
    return entry.sortedFiles.slice();
  }

  /**
   * Emits a rate-limited structured warning when a watched mount exceeds `maxIndexedFiles`.
   *
   * @param {MountWatchEntry} entry
   */
  _warnOverflow(entry) {
    const now = Date.now();
    const last = this._lastOverflowWarnAt?.get(entry.mountName) ?? 0;
    if (now - last < 60_000) return;
    if (!this._lastOverflowWarnAt) {
      /** @type {Map<string, number>} */
      this._lastOverflowWarnAt = new Map();
    }
    this._lastOverflowWarnAt.set(entry.mountName, now);
    console.warn(
      JSON.stringify({
        event: 'mount_watcher_overflow',
        mount: entry.mountName,
        maxIndexedFiles: this._maxIndexedFiles,
      })
    );
  }

  /**
   * @param {string} mountName
   * @param {MountWatchEntry} entry
   * @param {WatcherEvent[]} events
   * @returns {Promise<void>}
   */
  async _handleEvents(mountName, entry, events) {
    if (this._stopped || this._entries.get(mountName) !== entry) return;
    const sgEnabled = this._getSecretGuardEnabled();
    let listChanged = false;
    let gitignoreChanged = false;
    /** @type {Array<{ type: "create" | "update" | "delete", relPath: string }>} */
    const changedEvents = [];

    for (const ev of events) {
      if (this._stopped || this._entries.get(mountName) !== entry) return;
      if (!ev || typeof ev.path !== 'string') continue;

      const rawRel = path.relative(entry.rootPath, ev.path);
      if (!rawRel || rawRel === '..' || rawRel.startsWith(`..${path.sep}`) || path.isAbsolute(rawRel)) {
        continue;
      }
      const relPath = rawRel.split(path.sep).join('/');
      if (hasIgnoredSegment(relPath)) continue;

      if (relPath === '.gitignore') {
        entry.generation += 1;
        entry.gitignore = await loadGitignoreFilter(entry.rootPath);
        entry.files = null;
        entry.sortedFiles = null;
        entry.indexPromise = null;
        entry.overflowed = false;
        listChanged = true;
        gitignoreChanged = true;
        continue;
      }

      if (checkSecretGuard(relPath, { enabled: sgEnabled }).blocked) {
        continue;
      }

      const isIgnored = entry.gitignore(relPath, false);

      if (!isIgnored) {
        if (entry.files) {
          if (ev.type === 'create') {
            const safe = await inspectSafeChild(entry.rootPath, ev.path, sgEnabled);
            if (this._stopped || this._entries.get(mountName) !== entry) return;
            if (safe.ok && safe.isDir) {
              entry.generation += 1;
              entry.files = null;
              entry.sortedFiles = null;
              entry.indexPromise = null;
              entry.overflowed = false;
            } else if (safe.ok && safe.isFile && entry.files && !entry.gitignore(safe.canonicalRel, false)) {
              entry.files.add(safe.canonicalRel);
              entry.sortedFiles = null;
              if (entry.files.size > this._maxIndexedFiles) {
                if (!entry.overflowed) {
                  this._warnOverflow(entry);
                }
                entry.overflowed = true;
                entry.files = null;
              }
            }
          } else if (ev.type === 'delete') {
            let mutated = entry.files.delete(relPath);
            const prefix = `${relPath}/`;
            for (const existing of Array.from(entry.files)) {
              if (existing.startsWith(prefix)) {
                entry.files.delete(existing);
                mutated = true;
              }
            }
            if (mutated) entry.sortedFiles = null;
          }
        } else if (entry.indexPromise && (ev.type === 'create' || ev.type === 'delete')) {
          // A create/delete occurred while an index walk was in flight; invalidate so it won't commit stale data.
          entry.generation += 1;
          entry.indexPromise = null;
        }
      }

      const evKey = makeNormKey(mountName, relPath);
      const matchedUris = this._urisByNormKey.get(evKey);
      if (matchedUris) {
        for (const uri of matchedUris) {
          this._scheduleResourceUpdated(uri);
        }
      }

      if (!isIgnored && (ev.type === 'create' || ev.type === 'update' || ev.type === 'delete')) {
        changedEvents.push({ type: ev.type, relPath });
      }
      if ((ev.type === 'create' || ev.type === 'delete') && !isIgnored && !relPath.includes('/')) {
        listChanged = true;
      }
    }

    if (gitignoreChanged || changedEvents.length > 0) {
      this._emitChange({ mountName, rootPath: entry.rootPath, gitignoreChanged, events: changedEvents });
    }
    if (listChanged) {
      this._scheduleListChanged();
    }
  }

  /**
   * @param {string} uri
   */
  _scheduleResourceUpdated(uri) {
    if (this._updateTimers.has(uri)) return;
    const timer = setTimeout(() => {
      this._updateTimers.delete(uri);
      if (this._stopped || !this._subscribedUris.has(uri)) return;
      this._onResourceUpdated(uri);
    }, this._updateDebounceMs);
    timer.unref?.();
    this._updateTimers.set(uri, timer);
  }

  _scheduleListChanged() {
    if (this._listChangedTimer) return;
    this._listChangedTimer = setTimeout(() => {
      this._listChangedTimer = null;
      if (this._stopped) return;
      this._onResourcesListChanged();
    }, this._listChangedDebounceMs);
    this._listChangedTimer.unref?.();
  }

  /**
   * @param {string} mountName
   */
  _clearUrisForMount(mountName) {
    for (const [uri, sub] of Array.from(this._subscribedUris.entries())) {
      if (sub.mountName === mountName) {
        this.unsubscribeUri(uri);
      }
    }
  }

  /**
   * @returns {{ backend: 'parcel' | 'fallback' | 'inactive', state: 'running' | 'stopped' | 'error' | 'inactive', lastError: string | null, watchedMounts: number, indexedFiles: number, subscribedUris: number }}
   */
  getStatus() {
    let watchedMounts = 0;
    let indexedFiles = 0;
    for (const entry of this._entries.values()) {
      if (entry.ready && entry.subscription) watchedMounts += 1;
      if (entry.files) indexedFiles += entry.files.size;
    }
    /** @type {'running' | 'stopped' | 'error' | 'inactive'} */
    const state = this._stopped
      ? 'stopped'
      : this._lastError
        ? 'error'
        : this._backend === 'inactive'
          ? 'inactive'
          : 'running';
    return {
      backend: this._backend,
      state,
      lastError: this._lastError,
      watchedMounts,
      indexedFiles,
      subscribedUris: this._subscribedUris.size,
    };
  }
}
