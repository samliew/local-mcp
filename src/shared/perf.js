// @ts-check

/**
 * Minimal insertion-ordered LRU cache with optional per-entry TTL.
 *
 * @template V
 */
export class LruCache {
  /**
   * @param {number} max Maximum number of entries.
   * @param {number} [ttlMs] Optional time-to-live per entry in milliseconds.
   * @param {(value: V, key: string) => void} [onEvict] Optional callback invoked on TTL expiry or LRU eviction.
   */
  constructor(max, ttlMs = 0, onEvict) {
    this.max = max;
    this.ttlMs = ttlMs;
    this._onEvict = onEvict ?? null;
    /** @type {Map<string, { value: V, at: number }>} */
    this._map = new Map();
  }

  /** @returns {number} */
  get size() {
    return this._map.size;
  }

  /**
   * @param {string} key
   * @returns {V | undefined}
   */
  get(key) {
    const hit = this._map.get(key);
    if (!hit) return undefined;
    if (this.ttlMs > 0 && Date.now() - hit.at > this.ttlMs) {
      this._map.delete(key);
      this._onEvict?.(hit.value, key);
      return undefined;
    }
    this._map.delete(key);
    this._map.set(key, hit);
    return hit.value;
  }

  /**
   * @param {string} key
   * @param {V} value
   */
  set(key, value) {
    this._map.delete(key);
    this._map.set(key, { value, at: Date.now() });
    while (this._map.size > this.max) {
      const oldest = this._map.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this._map.get(oldest);
      this._map.delete(oldest);
      if (evicted) this._onEvict?.(evicted.value, oldest);
    }
  }

  /**
   * Removes a single entry by key, invoking `onEvict` if present.
   *
   * @param {string} key
   * @returns {boolean}
   */
  delete(key) {
    const hit = this._map.get(key);
    if (!hit) return false;
    this._map.delete(key);
    this._onEvict?.(hit.value, key);
    return true;
  }

  /**
   * Iterates over non-expired `[key, value]` entries, pruning expired ones on the way.
   *
   * @returns {Generator<[string, V], void, unknown>}
   */
  *entries() {
    const now = Date.now();
    for (const [key, hit] of this._map.entries()) {
      if (this.ttlMs > 0 && now - hit.at > this.ttlMs) {
        this._map.delete(key);
        this._onEvict?.(hit.value, key);
        continue;
      }
      yield [key, hit.value];
    }
  }

  /**
   * Iterates over non-expired keys, pruning expired ones on the way.
   *
   * @returns {Generator<string, void, unknown>}
   */
  *keys() {
    for (const [key] of this.entries()) {
      yield key;
    }
  }

  /**
   * Deletes all non-expired entries matching `pred(value, key)`, invoking `onEvict` for each removal.
   * Also prunes expired entries encountered during the scan.
   *
   * @param {(value: V, key: string) => boolean} pred
   * @returns {number} Count of entries removed because `pred` returned true.
   */
  deleteWhere(pred) {
    const now = Date.now();
    let removed = 0;
    for (const [key, hit] of this._map.entries()) {
      if (this.ttlMs > 0 && now - hit.at > this.ttlMs) {
        this._map.delete(key);
        this._onEvict?.(hit.value, key);
        continue;
      }
      if (pred(hit.value, key)) {
        this._map.delete(key);
        this._onEvict?.(hit.value, key);
        removed += 1;
      }
    }
    return removed;
  }

  clear() {
    this._map.clear();
  }
}

/**
 * Counting semaphore bounding concurrent tool executions.
 */
export class Semaphore {
  /**
   * @param {number} limit Maximum concurrent holders.
   */
  constructor(limit) {
    this.limit = limit;
    this._active = 0;
    /** @type {Array<() => void>} */
    this._waiters = [];
  }

  /** @returns {number} */
  get active() {
    return this._active;
  }

  /**
   * Runs `fn` once a slot is free; rejects early if `signal` aborts while queued.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  async run(fn, signal) {
    if (this._active >= this.limit) {
      await new Promise((resolve, reject) => {
        const onAbort = () => {
          const i = this._waiters.indexOf(wake);
          if (i !== -1) this._waiters.splice(i, 1);
          reject(new Error('Request cancelled.'));
        };
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(undefined);
        };
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        this._waiters.push(wake);
      });
    } else {
      this._active += 1;
      return this._guarded(fn);
    }
    return this._guarded(fn);
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async _guarded(fn) {
    try {
      return await fn();
    } finally {
      const next = this._waiters.shift();
      if (next) next();
      else this._active -= 1;
    }
  }
}

import crypto from 'node:crypto';

/**
 * Tracks recent frame hashes (keyed by stream/session id) to skip redundant
 * image payloads when consecutive captures are byte-identical.
 */
export class FrameDeduplicator {
  /**
   * @param {number} [maxKeys]
   */
  constructor(maxKeys = 32) {
    this._hashes = new LruCache(maxKeys);
  }

  /**
   * Computes SHA-256 of `buf` and returns `{ changed, sha256 }`.
   *
   * @param {string} key
   * @param {Buffer | Uint8Array | string} buf
   * @returns {{ changed: boolean, sha256: string }}
   */
  check(key, buf) {
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const prev = this._hashes.get(key);
    if (prev === sha256) {
      return { changed: false, sha256 };
    }
    this._hashes.set(key, sha256);
    return { changed: true, sha256 };
  }

  /** @param {string} [key] */
  reset(key) {
    if (key === undefined) {
      this._hashes.clear();
    } else {
      this._hashes.set(key, '');
    }
  }
}
