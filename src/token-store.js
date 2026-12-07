// @ts-check
import crypto from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

/**
 * Generates a cryptographically strong 256-bit URL-safe secret token (43 base64url chars).
 *
 * @returns {string}
 */
export function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Validates that a token string is non-empty, URL-safe, and meets minimum entropy length.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isValidTokenFormat(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/**
 * Compares a candidate token against the expected secret in constant time using SHA-256 digests
 * so neither token bytes nor token length leak through timing side channels.
 *
 * @param {string} candidate
 * @param {string} expected
 * @returns {boolean}
 */
export function verifyToken(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || !candidate || !expected) {
    return false;
  }
  const candDigest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const expDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(candDigest, expDigest);
}

/**
 * Redacts the active token and any path-token segments (`/mcp/<seg>`, `/sse/<seg>`, `/messages/<seg>`)
 * from logs, URLs, or error messages.
 *
 * @param {string} text
 * @param {string} [activeToken]
 * @returns {string}
 */
export function redactToken(text, activeToken) {
  let out = String(text ?? '');
  if (activeToken && activeToken.length > 0) {
    out = out.split(activeToken).join('[REDACTED]');
    const encoded = encodeURIComponent(activeToken);
    if (encoded !== activeToken) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out.replace(/(\/(?:mcp|sse|messages)\/)([A-Za-z0-9_%-]{12,})/g, '$1[REDACTED]');
  return out;
}

/**
 * Atomically writes a secret token to disk with owner-only permissions (`0o600` file, `0o700` dir).
 *
 * @param {string} tokenFile
 * @param {string} token
 * @returns {Promise<void>}
 */
async function writeTokenAtomically(tokenFile, token) {
  const dir = path.dirname(tokenFile);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await chmod(dir, 0o700);
  } catch {
    // Windows ignores POSIX chmod bits; ignore safely.
  }
  const tmpFile = `${tokenFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmpFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      await chmod(tmpFile, 0o600);
    } catch {
      // Ignore on Windows.
    }
    await rename(tmpFile, tokenFile);
  } catch (err) {
    await unlink(tmpFile).catch(() => {});
    throw err;
  }
  try {
    await chmod(tokenFile, 0o600);
  } catch {
    // Ignore on Windows.
  }
}

/**
 * Persistent secret token manager supporting live rotation.
 */
export class TokenStore {
  /**
   * @param {string} tokenFile
   */
  constructor(tokenFile) {
    /** @type {string} */
    this.tokenFile = tokenFile;
    /** @type {string} */
    this._current = '';
  }

  /**
   * Loads the existing persistent token or creates a new 256-bit token if missing/invalid.
   *
   * @returns {Promise<{ token: string, created: boolean }>}
   */
  async ensure() {
    try {
      const raw = (await readFile(this.tokenFile, 'utf8')).trim();
      if (isValidTokenFormat(raw)) {
        this._current = raw;
        return { token: raw, created: false };
      }
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
    const token = generateToken();
    await writeTokenAtomically(this.tokenFile, token);
    this._current = token;
    return { token, created: true };
  }

  /**
   * Generates and persists a fresh 256-bit token, immediately updating the active in-memory token.
   *
   * @returns {Promise<string>}
   */
  async rotate() {
    const token = generateToken();
    await writeTokenAtomically(this.tokenFile, token);
    this._current = token;
    return token;
  }

  /**
   * Returns the currently loaded active token.
   *
   * @returns {string}
   */
  getCurrent() {
    return this._current;
  }

  /**
   * Constant-time verification against the current active token.
   *
   * @param {string} candidate
   * @returns {boolean}
   */
  verify(candidate) {
    return verifyToken(candidate, this._current);
  }
}
