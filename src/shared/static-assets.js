// @ts-check
import crypto from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * @typedef {Object} StaticAssetSpec
 * @property {string} filePath
 * @property {string} contentType
 * @property {string} missingError
 */

/** @type {ReadonlyMap<string, StaticAssetSpec>} */
export const STATIC_ASSET_SPECS = new Map([
  [
    '/assets/common.css',
    {
      filePath: path.resolve(SHARED_DIR, 'css', 'dist', 'common.css'),
      contentType: 'text/css; charset=utf-8',
      missingError: 'common.css not found. Run npm run build.',
    },
  ],
  [
    '/assets/xterm.css',
    {
      filePath: path.resolve(SHARED_DIR, 'css', 'dist', 'xterm.css'),
      contentType: 'text/css; charset=utf-8',
      missingError: 'xterm.css not found. Run npm run build.',
    },
  ],
  [
    '/assets/xterm.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'xterm.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'xterm.bundle.js not found. Run npm run build.',
    },
  ],
  [
    '/assets/idiomorph.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'idiomorph.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'idiomorph.bundle.js not found. Run npm run build.',
    },
  ],
  [
    '/assets/ufuzzy.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'ufuzzy.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'ufuzzy.bundle.js not found. Run npm run build.',
    },
  ],
  [
    '/assets/editor.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'editor.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'editor.bundle.js not found. Run npm run build.',
    },
  ],
  [
    '/assets/dag.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'dag.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'dag.bundle.js not found. Run npm run build.',
    },
  ],
  [
    '/assets/uplot.css',
    {
      filePath: path.resolve(SHARED_DIR, 'css', 'dist', 'uplot.css'),
      contentType: 'text/css; charset=utf-8',
      missingError: 'uplot.css not found. Run npm run build.',
    },
  ],
  [
    '/assets/uplot.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'uplot.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'uplot.bundle.js not found. Run npm run build.',
    },
  ],
  [
    '/assets/dashboard-shell.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'dashboard-shell.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'dashboard-shell.bundle.js not found. Run npm run build.',
    },
  ],
  [
    '/assets/shared-dashboard.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'shared-dashboard.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'shared-dashboard.bundle.js not found. Run npm run build.',
    },
  ],
  [
    '/assets/browser-dashboard.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'browser-dashboard.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'browser-dashboard.bundle.js not found. Run npm run build.',
    },
  ],
  [
    '/assets/service-dashboard.bundle.js',
    {
      filePath: path.resolve(SHARED_DIR, 'dist', 'service-dashboard.bundle.js'),
      contentType: 'application/javascript; charset=utf-8',
      missingError: 'service-dashboard.bundle.js not found. Run npm run build.',
    },
  ],
]);

/** @type {Map<string, { hash: string, mtimeMs: number, size: number }>} */
const assetVersionCache = new Map();

/**
 * Computes an 8-character SHA-256 content hash for a buffer.
 *
 * @param {Buffer} buf
 * @returns {string}
 */
export function computeAssetVersionHash(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

/**
 * Returns the cached 8-hex content hash for a registered `/assets/*` path,
 * invalidating the cache when the file's `mtimeMs` or `size` changes.
 * Returns `null` if the asset is unknown or not yet built.
 *
 * @param {string} assetPath
 * @returns {string | null}
 */
export function getAssetVersionHash(assetPath) {
  const spec = STATIC_ASSET_SPECS.get(assetPath);
  if (!spec) return null;
  try {
    const st = statSync(spec.filePath);
    const cached = assetVersionCache.get(assetPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.hash;
    }
    const hash = computeAssetVersionHash(readFileSync(spec.filePath));
    assetVersionCache.set(assetPath, { hash, mtimeMs: st.mtimeMs, size: st.size });
    return hash;
  } catch {
    assetVersionCache.delete(assetPath);
    return null;
  }
}

/**
 * Returns a content-hashed `/assets/...?v=<sha256-8>` URL for immutable caching,
 * falling back to the unversioned path when the asset is not yet built.
 *
 * @param {string} assetPath
 * @returns {string}
 */
export function getVersionedAssetUrl(assetPath) {
  const hash = getAssetVersionHash(assetPath);
  return hash ? `${assetPath}?v=${hash}` : assetPath;
}

/**
 * Clears the cached startup asset version hashes (used in tests).
 */
export function resetAssetVersionCache() {
  assetVersionCache.clear();
}
