// @ts-check
/**
 * Bounded TTL LRU cache utility backed by `lru-cache` with lightweight hit/miss telemetry.
 */
import { LRUCache } from 'lru-cache';

/**
 * Creates a bounded TTL LRU cache with prefix invalidation and hit/miss counters.
 *
 * @template {string} K
 * @template {{}} V
 * @param {{ max?: number, ttlMs?: number, dispose?: (value: V, key: K, reason: string) => void }} [opts]
 */
export function createTtlCache(opts = {}) {
  const max = Math.max(1, Number(opts.max ?? 128));
  const ttl = Math.max(1, Number(opts.ttlMs ?? 30_000));
  /** @type {LRUCache<K, V>} */
  const cache = new LRUCache({
    max,
    ttl,
    ...(typeof opts.dispose === 'function' ? { dispose: opts.dispose } : {}),
  });
  let hits = 0;
  let misses = 0;
  let sets = 0;

  return {
    /**
     * @param {K} key
     * @returns {V | undefined}
     */
    get(key) {
      const val = cache.get(key);
      if (val !== undefined) {
        hits += 1;
      } else {
        misses += 1;
      }
      return val;
    },

    /**
     * @param {K} key
     * @param {V} value
     * @param {{ ttlMs?: number }} [setOpts]
     */
    set(key, value, setOpts) {
      sets += 1;
      if (setOpts && typeof setOpts.ttlMs === 'number' && setOpts.ttlMs > 0) {
        cache.set(key, value, { ttl: setOpts.ttlMs });
      } else {
        cache.set(key, value);
      }
    },

    /**
     * @param {K} key
     * @returns {boolean}
     */
    delete(key) {
      return cache.delete(key);
    },

    /**
     * Deletes all keys starting with `prefix`.
     *
     * @param {string} prefix
     * @returns {number}
     */
    deleteByPrefix(prefix) {
      let removed = 0;
      for (const k of cache.keys()) {
        if (String(k).startsWith(prefix)) {
          cache.delete(k);
          removed += 1;
        }
      }
      return removed;
    },

    /**
     * Iterates over non-expired cache keys.
     *
     * @returns {Generator<K, void, unknown>}
     */
    keys() {
      return cache.keys();
    },

    /**
     * Iterates over non-expired `[key, value]` cache entries.
     *
     * @returns {Generator<[K, V], void, unknown>}
     */
    entries() {
      return cache.entries();
    },

    clear() {
      cache.clear();
    },

    get size() {
      return cache.size;
    },

    getStats() {
      return { size: cache.size, max, ttlMs: ttl, hits, misses, sets };
    },
  };
}
