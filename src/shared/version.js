// @ts-check
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_JSON_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');

/** @type {string | null} */
let cachedVersion = null;

/**
 * Reads and caches the Local MCP package version from `package.json`.
 * Returns `'0.0.0'` if `package.json` cannot be read or parsed.
 *
 * @returns {string}
 */
export function getPackageVersion() {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const parsed = /** @type {{ version?: unknown }} */ (JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')));
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      cachedVersion = parsed.version.trim();
      return cachedVersion;
    }
  } catch {
    // Fallback if package.json cannot be read.
  }
  return '0.0.0';
}

/**
 * Cached package version read once on demand (matches `config.js` `PACKAGE_VERSION` export).
 */
export const PACKAGE_VERSION = getPackageVersion();
