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
   */
  constructor(max, ttlMs = 0) {
    this.max = max;
    this.ttlMs = ttlMs;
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
      this._map.delete(oldest);
    }
  }

  clear() {
    this._map.clear();
  }
}

/** Shared cache for `file_outline` / `read_symbol` results keyed by path + mtime + size. */
export const fileIntelCache = new LruCache(300);

/** Shared short-lived cache for `fetch_url` responses. */
export const fetchCache = new LruCache(50, 60_000);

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
