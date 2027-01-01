// @ts-check
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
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
 * Redacts the active token(s), OAuth `lmcp_*` tokens, and any path-token segments
 * (`/mcp/<seg>`, `/sse/<seg>`, `/messages/<seg>`, `/openapi.json/<seg>`) from logs, URLs, or error messages.
 *
 * @param {string} text
 * @param {string | string[]} [activeTokens]
 * @returns {string}
 */
export function redactToken(text, activeTokens) {
  let out = String(text ?? '');
  const list = Array.isArray(activeTokens) ? activeTokens : activeTokens ? [activeTokens] : [];
  for (const tok of list) {
    if (typeof tok === 'string' && tok.length > 0) {
      out = out.split(tok).join('[REDACTED]');
      const encoded = encodeURIComponent(tok);
      if (encoded !== tok) {
        out = out.split(encoded).join('[REDACTED]');
      }
    }
  }
  out = out.replace(/\blmcp_(?:at|rt|code)_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
  out = out.replace(/(\/(?:mcp|sse|messages|openapi\.json)\/)([A-Za-z0-9._~%-]{12,})/g, '$1[REDACTED]');
  return out;
}

export const TOOL_PROFILE_PRESETS = Object.freeze([
  'all',
  'full',
  'readonly',
  'code',
  'web',
  'ops',
  'minimal',
  'minimal_coding',
  'codex_compat',
  'auto',
  'custom',
  'browser-readonly',
  'automation',
]);

/**
 * @typedef {Object} KeyringEntry
 * @property {string} id - Stable key identifier (e.g. 'key_abc12345').
 * @property {string} name - Human-readable label (e.g. 'Default Master Key', 'Claude Mobile').
 * @property {string} secret - 256-bit URL-safe secret token.
 * @property {string} createdAt - ISO-8601 creation timestamp.
 * @property {string | null} lastUsedAt - ISO-8601 last verification timestamp.
 * @property {string[] | null} allowedServices - Optional service allowlist (null = all services).
 * @property {string[] | null} allowedScopes - Optional scope allowlist (null = all scopes).
 * @property {'all' | 'full' | 'readonly' | 'code' | 'web' | 'ops' | 'minimal' | 'minimal_coding' | 'codex_compat' | 'auto' | 'custom' | 'browser-readonly' | 'automation'} [toolProfile]
 * @property {string[] | null} [allowedTools]
 * @property {boolean} [dynamicTools]
 * @property {string | null} [expiresAt]
 * @property {number | null} [rateLimitPerMin]
 * @property {{ requests: number, errors: number, rateLimited: number }} [usage]
 */

/**
 * @typedef {Object} PublicKeyringEntry
 * @property {string} id
 * @property {string} name
 * @property {string} fingerprint - Short non-secret SHA-256 prefix for UI display.
 * @property {string} maskedKey - First 6 characters of the key followed by an ellipsis.
 * @property {boolean} active
 * @property {string} createdAt
 * @property {string | null} lastUsedAt
 * @property {string[] | null} allowedServices
 * @property {string[] | null} allowedScopes
 * @property {'all' | 'full' | 'readonly' | 'code' | 'web' | 'ops' | 'minimal' | 'minimal_coding' | 'codex_compat' | 'auto' | 'custom' | 'browser-readonly' | 'automation'} [toolProfile]
 * @property {string[] | null} [allowedTools]
 * @property {boolean} [dynamicTools]
 * @property {string | null} [expiresAt]
 * @property {boolean} [expired]
 * @property {number | null} [rateLimitPerMin]
 * @property {{ requests: number, errors: number, rateLimited: number }} [usage]
 */

/**
 * @typedef {Object} KeyringFilePayload
 * @property {number} version
 * @property {string} activeKeyId
 * @property {KeyringEntry[]} keys
 */

/**
 * Computes a short non-secret fingerprint for UI display.
 *
 * @param {string} secret
 * @returns {string}
 */
export function computeKeyFingerprint(secret) {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 12);
}

/**
 * Formats a master key secret for safe UI display (first 6 characters + ellipsis).
 *
 * @param {string} secret
 * @returns {string}
 */
export function maskKeySecret(secret) {
  const s = String(secret || '');
  if (!s) return '…';
  return `${s.slice(0, 6)}…`;
}

/**
 * Shared Master Keyring persisted atomically to `~/.local-mcp/keys.json` (`0o600`).
 * Supports multiple named keys, active key selection, per-key service/scope restrictions,
 * and constant-time secret verification.
 */
export class KeyringStore {
  /**
   * @param {string} keysFile
   */
  constructor(keysFile) {
    this.keysFile = keysFile;
    /** @type {string} */
    this.activeKeyId = '';
    /** @type {KeyringEntry[]} */
    this.keys = [];
    this._loaded = false;
    /** @type {Map<string, number[]>} */
    this._keyRateWindows = new Map();
    /** @type {Promise<void>} */
    this._saveQueue = Promise.resolve();
  }

  /**
   * Loads existing keyring from disk or creates a fresh keyring with a default Master Key.
   *
   * @param {string} [initialSecret]
   * @returns {Promise<{ activeKey: KeyringEntry, created: boolean }>}
   */
  async ensure(initialSecret) {
    if (existsSync(this.keysFile)) {
      /** @type {string} */
      let raw;
      try {
        raw = await readFile(this.keysFile, 'utf8');
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') {
          throw err;
        }
        raw = '';
      }
      if (raw) {
        let parsedValid = false;
        try {
          const parsed = /** @type {Partial<KeyringFilePayload>} */ (JSON.parse(raw));
          if (Array.isArray(parsed.keys) && parsed.keys.length > 0) {
            this.keys = parsed.keys.filter(
              (k) => k && typeof k.id === 'string' && typeof k.secret === 'string' && k.secret.length >= 16
            );
            if (this.keys.length > 0) {
              this.activeKeyId =
                typeof parsed.activeKeyId === 'string' && this.keys.some((k) => k.id === parsed.activeKeyId)
                  ? parsed.activeKeyId
                  : this.keys[0].id;
              this._loaded = true;
              parsedValid = true;
              return { activeKey: this.getActiveKey(), created: false };
            }
          }
        } catch {
          parsedValid = false;
        }
        if (!parsedValid) {
          const backupPath = `${this.keysFile}.corrupt.${Date.now()}`;
          await rename(this.keysFile, backupPath).catch(() => {});
        }
      }
    }

    const defaultKey = this._buildEntry('Default Master Key', null, null);
    if (initialSecret && initialSecret.length >= 16) {
      defaultKey.secret = initialSecret;
    }
    this.keys = [defaultKey];
    this.activeKeyId = defaultKey.id;
    this._loaded = true;
    await this._persist();
    return { activeKey: defaultKey, created: true };
  }

  /**
   * @param {string} name
   * @param {string[] | null} allowedServices
   * @param {string[] | null} allowedScopes
   * @param {{ toolProfile?: KeyringEntry['toolProfile'], allowedTools?: string[] | null, dynamicTools?: boolean, expiresAt?: string | null, rateLimitPerMin?: number | null }} [extra]
   * @returns {KeyringEntry}
   */
  _buildEntry(name, allowedServices, allowedScopes, extra = {}) {
    return {
      id: `key_${crypto.randomBytes(6).toString('hex')}`,
      name:
        String(name || 'Unnamed Key')
          .trim()
          .slice(0, 64) || 'Unnamed Key',
      secret: generateToken(),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      allowedServices: Array.isArray(allowedServices) && allowedServices.length > 0 ? [...allowedServices] : null,
      allowedScopes: Array.isArray(allowedScopes) && allowedScopes.length > 0 ? [...allowedScopes] : null,
      toolProfile: extra.toolProfile ?? 'all',
      allowedTools: Array.isArray(extra.allowedTools) && extra.allowedTools.length > 0 ? [...extra.allowedTools] : null,
      dynamicTools: Boolean(extra.dynamicTools),
      expiresAt: typeof extra.expiresAt === 'string' && extra.expiresAt.trim() ? extra.expiresAt.trim() : null,
      rateLimitPerMin:
        typeof extra.rateLimitPerMin === 'number' && Number.isFinite(extra.rateLimitPerMin) && extra.rateLimitPerMin > 0
          ? Math.floor(extra.rateLimitPerMin)
          : null,
      usage: { requests: 0, errors: 0, rateLimited: 0 },
    };
  }

  /**
   * Returns the currently active key entry.
   *
   * @returns {KeyringEntry}
   */
  getActiveKey() {
    const found = this.keys.find((k) => k.id === this.activeKeyId) ?? this.keys[0];
    if (!found) {
      throw new Error('Keyring is empty. Call ensure() first.');
    }
    return found;
  }

  /**
   * Returns the active master secret string.
   *
   * @returns {string}
   */
  getActiveSecret() {
    return this.getActiveKey().secret;
  }

  /**
   * Lists public (non-secret) metadata for all keys in the keyring.
   *
   * @returns {PublicKeyringEntry[]}
   */
  listPublicKeys() {
    return this.keys.map((k) => ({
      id: k.id,
      name: k.name,
      fingerprint: computeKeyFingerprint(k.secret),
      maskedKey: maskKeySecret(k.secret),
      active: k.id === this.activeKeyId,
      createdAt: k.createdAt,
      lastUsedAt: k.lastUsedAt,
      allowedServices: k.allowedServices ? [...k.allowedServices] : null,
      allowedScopes: k.allowedScopes ? [...k.allowedScopes] : null,
      toolProfile: k.toolProfile ?? 'all',
      allowedTools: k.allowedTools ? [...k.allowedTools] : null,
      dynamicTools: Boolean(k.dynamicTools),
      expiresAt: k.expiresAt ?? null,
      expired: this.isKeyExpired(k),
      rateLimitPerMin: k.rateLimitPerMin ?? null,
      usage: k.usage ? { ...k.usage } : { requests: 0, errors: 0, rateLimited: 0 },
    }));
  }

  /**
   * Creates a new named key and optionally sets it as active.
   *
   * @param {{
   *   name: string,
   *   allowedServices?: string[] | null,
   *   allowedScopes?: string[] | null,
   *   toolProfile?: KeyringEntry['toolProfile'],
   *   allowedTools?: string[] | null,
   *   dynamicTools?: boolean,
   *   expiresAt?: string | null,
   *   rateLimitPerMin?: number | null,
   *   makeActive?: boolean,
   * }} options
   * @returns {Promise<KeyringEntry>}
   */
  async createKey(options) {
    if (!this._loaded) await this.ensure();
    const entry = this._buildEntry(options.name, options.allowedServices ?? null, options.allowedScopes ?? null, {
      toolProfile: options.toolProfile,
      allowedTools: options.allowedTools,
      dynamicTools: options.dynamicTools,
      expiresAt: options.expiresAt ?? null,
      rateLimitPerMin: options.rateLimitPerMin ?? null,
    });
    this.keys.push(entry);
    if (options.makeActive) {
      this.activeKeyId = entry.id;
    }
    await this._persist();
    return entry;
  }

  /**
   * Updates mutable metadata/policy fields on an existing key without rotating its secret.
   * Returns the updated public key metadata, or `null` if `keyId` was not found.
   *
   * @param {string} keyId
   * @param {{
   *   name?: string,
   *   allowedServices?: string[] | null,
   *   allowedScopes?: string[] | null,
   *   toolProfile?: KeyringEntry['toolProfile'],
   *   allowedTools?: string[] | null,
   *   dynamicTools?: boolean,
   *   expiresAt?: string | null,
   *   rateLimitPerMin?: number | null,
   * }} patch
   * @returns {Promise<PublicKeyringEntry | null>}
   */
  async updateKey(keyId, patch) {
    if (!this._loaded) await this.ensure();
    const found = this.keys.find((k) => k.id === keyId);
    if (!found) return null;
    if (typeof patch.name === 'string' && patch.name.trim()) {
      found.name = patch.name.trim().slice(0, 64);
    }
    if (patch.allowedServices !== undefined) {
      found.allowedServices = Array.isArray(patch.allowedServices)
        ? patch.allowedServices.map(String).filter(Boolean)
        : null;
    }
    if (patch.allowedScopes !== undefined) {
      found.allowedScopes = Array.isArray(patch.allowedScopes) ? patch.allowedScopes.map(String).filter(Boolean) : null;
    }
    if (patch.toolProfile !== undefined) {
      found.toolProfile = patch.toolProfile;
    }
    if (patch.allowedTools !== undefined) {
      found.allowedTools = Array.isArray(patch.allowedTools) ? patch.allowedTools.map(String).filter(Boolean) : null;
    }
    if (patch.dynamicTools !== undefined) {
      found.dynamicTools = Boolean(patch.dynamicTools);
    }
    if (patch.expiresAt !== undefined) {
      found.expiresAt = patch.expiresAt ? String(patch.expiresAt) : null;
    }
    if (patch.rateLimitPerMin !== undefined) {
      found.rateLimitPerMin =
        typeof patch.rateLimitPerMin === 'number' && Number.isFinite(patch.rateLimitPerMin) && patch.rateLimitPerMin > 0
          ? Math.floor(patch.rateLimitPerMin)
          : null;
    }
    await this._persist();
    return this.listPublicKeys().find((k) => k.id === keyId) ?? null;
  }

  /**
   * Sets an existing key as the active key.
   *
   * @param {string} keyId
   * @returns {Promise<KeyringEntry>}
   */
  async setActiveKey(keyId) {
    if (!this._loaded) await this.ensure();
    const found = this.keys.find((k) => k.id === keyId);
    if (!found) {
      throw new Error(`Key "${keyId}" not found.`);
    }
    this.activeKeyId = found.id;
    await this._persist();
    return found;
  }

  /**
   * Rotates the secret of the active key (or specified keyId) in-place.
   *
   * @param {string} [keyId]
   * @returns {Promise<KeyringEntry>}
   */
  async rotateKey(keyId) {
    if (!this._loaded) await this.ensure();
    const targetId = keyId ?? this.activeKeyId;
    const found = this.keys.find((k) => k.id === targetId);
    if (!found) {
      throw new Error(`Key "${targetId}" not found.`);
    }
    found.secret = generateToken();
    found.createdAt = new Date().toISOString();
    await this._persist();
    return found;
  }

  /**
   * Deletes a key from the keyring. Refuses to delete the last remaining key.
   *
   * @param {string} keyId
   * @returns {Promise<void>}
   */
  async deleteKey(keyId) {
    if (!this._loaded) await this.ensure();
    if (this.keys.length <= 1) {
      throw new Error('Cannot delete the last remaining Master Key.');
    }
    const idx = this.keys.findIndex((k) => k.id === keyId);
    if (idx === -1) {
      throw new Error(`Key "${keyId}" not found.`);
    }
    if (this.keys[idx].name === 'Default Master Key') {
      throw new Error('Cannot delete the Default Master Key.');
    }
    this.keys.splice(idx, 1);
    if (this.activeKeyId === keyId) {
      this.activeKeyId = this.keys[0].id;
    }
    await this._persist();
  }

  /**
   * Verifies a candidate secret against all keys in the keyring using constant-time comparison.
   * Optionally checks service/scope restrictions.
   *
   * @param {string} candidate
   * @param {{ serviceId?: string, requiredScope?: string }} [context]
   * @returns {{ valid: true, key: KeyringEntry } | { valid: false, reason: string }}
   */
  verify(candidate, context = {}) {
    if (typeof candidate !== 'string' || candidate.length < 16) {
      return { valid: false, reason: 'Invalid token format' };
    }
    /** @type {KeyringEntry | null} */
    let matched = null;
    for (const key of this.keys) {
      if (verifyToken(candidate, key.secret)) {
        matched = key;
      }
    }
    if (!matched) {
      return { valid: false, reason: 'Unknown token' };
    }
    if (this.isKeyExpired(matched)) {
      return { valid: false, reason: `Key "${matched.name}" has expired` };
    }
    if (context.serviceId && matched.allowedServices && !matched.allowedServices.includes(context.serviceId)) {
      return { valid: false, reason: `Key "${matched.name}" is not authorized for service "${context.serviceId}"` };
    }
    if (context.requiredScope && matched.allowedScopes && !matched.allowedScopes.includes(context.requiredScope)) {
      return { valid: false, reason: `Key "${matched.name}" lacks scope "${context.requiredScope}"` };
    }
    matched.lastUsedAt = new Date().toISOString();
    if (!this._lastUsedPersistAt || Date.now() - this._lastUsedPersistAt >= 60_000) {
      this._lastUsedPersistAt = Date.now();
      void this._persist().catch(() => {});
    }
    return { valid: true, key: matched };
  }

  /**
   * Returns true if the key has an `expiresAt` timestamp in the past.
   *
   * @param {KeyringEntry} key
   * @param {number} [now]
   * @returns {boolean}
   */
  isKeyExpired(key, now = Date.now()) {
    if (!key?.expiresAt) return false;
    const ts = Date.parse(key.expiresAt);
    return Number.isFinite(ts) && ts <= now;
  }

  /**
   * Checks and records a 60-second sliding-window per-key rate limit.
   *
   * @param {string} keyId
   * @param {number} [now]
   * @returns {{ allowed: boolean, limit: number | null, remaining: number | null }}
   */
  checkRateLimit(keyId, now = Date.now()) {
    const key = this.keys.find((k) => k.id === keyId);
    const limit = key?.rateLimitPerMin ?? null;
    if (!limit || limit <= 0) {
      return { allowed: true, limit: null, remaining: null };
    }
    const cutoff = now - 60_000;
    const prev = (this._keyRateWindows.get(keyId) ?? []).filter((t) => t > cutoff);
    if (prev.length >= limit) {
      this._keyRateWindows.set(keyId, prev);
      this.recordUsage(keyId, 'rate_limited');
      return { allowed: false, limit, remaining: 0 };
    }
    prev.push(now);
    this._keyRateWindows.set(keyId, prev);
    return { allowed: true, limit, remaining: Math.max(0, limit - prev.length) };
  }

  /**
   * Records a request outcome against a key's usage counters (throttled background persist).
   *
   * @param {string} keyId
   * @param {'ok' | 'error' | 'rate_limited'} outcome
   */
  recordUsage(keyId, outcome = 'ok') {
    const key = this.keys.find((k) => k.id === keyId);
    if (!key) return;
    if (!key.usage) key.usage = { requests: 0, errors: 0, rateLimited: 0 };
    key.usage.requests += 1;
    if (outcome === 'error') key.usage.errors += 1;
    if (outcome === 'rate_limited') key.usage.rateLimited += 1;
    if (!this._lastUsedPersistAt || Date.now() - this._lastUsedPersistAt >= 60_000) {
      this._lastUsedPersistAt = Date.now();
      void this._persist().catch(() => {});
    }
  }

  /**
   * Redacts all known keyring secrets from arbitrary log/error strings.
   *
   * @param {string} input
   * @returns {string}
   */
  redact(input) {
    const secrets = this.keys.map((k) => k.secret).filter(Boolean);
    return redactToken(input, secrets);
  }

  /**
   * Waits for any in-flight background keyring persistence to finish.
   *
   * @returns {Promise<void>}
   */
  async flush() {
    await this._saveQueue;
  }

  /**
   * Atomically persists the keyring file with owner-only `0o600` permissions,
   * serialized to prevent concurrent rename races on Windows NTFS.
   *
   * @returns {Promise<void>}
   */
  _persist() {
    /** @type {KeyringFilePayload} */
    const payload = {
      version: 1,
      activeKeyId: this.activeKeyId,
      keys: this.keys,
    };
    const snapshot = `${JSON.stringify(payload, null, 2)}\n`;
    const run = async () => {
      const dir = path.dirname(this.keysFile);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
      const tmpPath = `${this.keysFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        await writeFile(tmpPath, snapshot, { encoding: 'utf8', mode: 0o600 });
        await chmod(tmpPath, 0o600).catch(() => {});
        await rename(tmpPath, this.keysFile);
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
      await chmod(this.keysFile, 0o600).catch(() => {});
    };
    const next = this._saveQueue.then(run, run);
    this._saveQueue = next.catch(() => {});
    return next;
  }
}
