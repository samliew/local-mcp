// @ts-check
import { LruCache, Semaphore } from '../shared/perf.js';

export { LruCache, Semaphore };

/** Shared cache for `file_outline` / `read_symbol` results keyed by path + mtime + size. */
export const fileIntelCache = new LruCache(300);

/** Shared short-lived cache for `fetch_url` responses. */
export const fetchCache = new LruCache(50, 60_000);
