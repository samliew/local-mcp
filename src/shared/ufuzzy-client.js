// @ts-check
/**
 * Browser bundle entrypoint for `@leeoniya/ufuzzy` + `fuzzySearchItems`.
 * Bundled by `scripts/build-assets.mjs` into `src/shared/dist/ufuzzy.bundle.js`.
 */
import { fuzzySearchItems, highlightRangesHtml } from './fuzzy-search.js';

if (typeof globalThis.window !== 'undefined') {
  /** @type {any} */ (globalThis.window).LmcpFuzzy = {
    fuzzySearchItems,
    highlightRangesHtml,
  };
}
