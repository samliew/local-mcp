// @ts-check
import crypto from 'node:crypto';
import { redactInlineCredentials } from './audit-log.js';

export const DEFAULT_AUTH_COOLDOWN_MS = 900_000; // 15 minutes
export const MIN_AUTH_COOLDOWN_MS = 60_000; // 1 minute
export const MAX_AUTH_COOLDOWN_MS = 3_600_000; // 1 hour
export const DEFAULT_MAX_AUTH_COOLDOWN_ENTRIES = 1000;

/**
 * @typedef {Object} AuthCooldownRecord
 * @property {string} serviceId
 * @property {string} targetId
 * @property {string} credentialFingerprint
 * @property {number} triggeredAtMs
 * @property {number} expiresAtMs
 * @property {string} reason
 */

/**
 * @typedef {Object} PublicAuthCooldownEntry
 * @property {string} serviceId
 * @property {string} targetId
 * @property {string} triggeredAt
 * @property {string} expiresAt
 * @property {number} remainingMs
 * @property {string} reason
 */

/**
 * Clamps a cooldown window duration to safe bounds `[60_000, 3_600_000]`.
 *
 * @param {unknown} rawMs
 * @returns {number}
 */
export function clampAuthCooldownMs(rawMs) {
  if (typeof rawMs !== 'number' || !Number.isFinite(rawMs)) {
    return DEFAULT_AUTH_COOLDOWN_MS;
  }
  return Math.min(MAX_AUTH_COOLDOWN_MS, Math.max(MIN_AUTH_COOLDOWN_MS, Math.round(rawMs)));
}

/**
 * Computes a short, non-reversible SHA-256 fingerprint for a target's current credential material.
 * Never stores or returns the raw secret.
 *
 * @param {unknown[]} parts
 * @returns {string}
 */
export function computeCredentialFingerprint(parts) {
  const h = crypto.createHash('sha256');
  for (const part of parts) {
    h.update(String(part ?? ''));
    h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}

/**
 * Detects whether a database driver error represents an authentication / credential rejection
 * that should activate the failed-auth cooldown circuit breaker.
 *
 * @param {string} driver
 * @param {unknown} err
 * @returns {boolean}
 */
export function isDbAuthFailureError(driver, err) {
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {{ code?: string | number, errno?: number, message?: string }} */ (err);
  const code = String(e.code ?? '').toUpperCase();
  const msg = String(e.message ?? '');
  const drv = String(driver || '').toLowerCase();

  if (drv === 'postgres') {
    return (
      code === '28P01' ||
      code === '28000' ||
      /password authentication failed|role .* is not permitted to log in/i.test(msg)
    );
  }
  if (drv === 'mysql') {
    return code === 'ER_ACCESS_DENIED_ERROR' || e.errno === 1045 || /access denied for user/i.test(msg);
  }
  if (drv === 'redis') {
    return /\b(?:WRONGPASS|NOAUTH)\b/i.test(msg) || code === 'WRONGPASS' || code === 'NOAUTH';
  }
  return false;
}

/**
 * Shared failed-authentication circuit breaker across `local-db`, `local-connector`, and `local-ssh`.
 *
 * Prevents AI agent retry loops from triggering upstream account lockouts or IP bans when a stored
 * credential is rejected, while immediately resuming if the operator updates the credential.
 */
export class AuthCooldownTracker {
  /**
   * @param {{
   *   cooldownMs?: number,
   *   maxEntries?: number,
   *   getCooldownMs?: () => number,
   *   now?: () => number,
   *   onCooldownTriggered?: (entry: PublicAuthCooldownEntry) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this._defaultCooldownMs = clampAuthCooldownMs(options.cooldownMs);
    this._maxEntries =
      typeof options.maxEntries === 'number' && Number.isFinite(options.maxEntries) && options.maxEntries >= 1
        ? Math.floor(options.maxEntries)
        : DEFAULT_MAX_AUTH_COOLDOWN_ENTRIES;
    this._getCooldownMs = options.getCooldownMs ?? (() => this._defaultCooldownMs);
    this._now = options.now ?? (() => Date.now());
    this._onCooldownTriggered = options.onCooldownTriggered ?? null;
    /** @type {Map<string, AuthCooldownRecord>} */
    this._records = new Map();
  }

  /**
   * @param {string} serviceId
   * @param {string} targetId
   * @returns {string}
   */
  _key(serviceId, targetId) {
    return `${String(serviceId || '').toLowerCase()}:${String(targetId || '').toLowerCase()}`;
  }

  /**
   * @param {number} now
   */
  _pruneExpired(now) {
    for (const [key, rec] of this._records.entries()) {
      if (now >= rec.expiresAtMs) {
        this._records.delete(key);
      }
    }
  }

  /**
   * Checks whether the `(serviceId, targetId)` pair is currently paused for the given credential fingerprint.
   *
   * @param {string} serviceId
   * @param {string} targetId
   * @param {string} credentialFingerprint
   * @returns {{ blocked: boolean, remainingMs: number, reason: string | null }}
   */
  check(serviceId, targetId, credentialFingerprint) {
    const key = this._key(serviceId, targetId);
    const rec = this._records.get(key);
    if (!rec) return { blocked: false, remainingMs: 0, reason: null };

    const now = this._now();
    if (now >= rec.expiresAtMs) {
      this._records.delete(key);
      return { blocked: false, remainingMs: 0, reason: null };
    }
    if (rec.credentialFingerprint !== credentialFingerprint) {
      // Credential has been rotated/updated — auto-clear immediately
      this._records.delete(key);
      return { blocked: false, remainingMs: 0, reason: null };
    }
    return {
      blocked: true,
      remainingMs: Math.max(0, rec.expiresAtMs - now),
      reason: rec.reason,
    };
  }

  /**
   * Throws a deterministic, actionable error when the target is currently in cooldown.
   *
   * @param {string} serviceId
   * @param {string} targetId
   * @param {string} credentialFingerprint
   * @param {string} [targetLabel]
   */
  assertNotBlocked(serviceId, targetId, credentialFingerprint, targetLabel) {
    const status = this.check(serviceId, targetId, credentialFingerprint);
    if (!status.blocked) return;
    const mins = Math.max(1, Math.ceil(status.remainingMs / 60_000));
    const label = targetLabel || targetId;
    throw new Error(
      `Authentication for '${label}' is paused for ${mins}m after a rejected credential to prevent account lockout. Ask the operator to verify or update the saved credential in the Local MCP dashboard.`
    );
  }

  /**
   * Executes `fn` guarded by the failed-auth cooldown circuit breaker.
   * Throws immediately when `(serviceId, targetId, fingerprint)` is in cooldown,
   * and activates cooldown if `fn` rejects with an error matching `isAuthError`.
   *
   * @template T
   * @param {string} serviceId
   * @param {string} targetId
   * @param {string | null | undefined} fingerprint
   * @param {(err: unknown) => boolean} isAuthError
   * @param {() => Promise<T>} fn
   * @param {string} [targetLabel]
   * @returns {Promise<T>}
   */
  async run(serviceId, targetId, fingerprint, isAuthError, fn, targetLabel) {
    if (fingerprint) {
      this.assertNotBlocked(serviceId, targetId, fingerprint, targetLabel);
    }
    try {
      return await fn();
    } catch (err) {
      if (fingerprint && isAuthError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        this.recordAuthFailure(serviceId, targetId, fingerprint, msg);
      }
      throw err;
    }
  }

  /**
   * Records a rejected authentication attempt for `(serviceId, targetId, credentialFingerprint)`.
   *
   * @param {string} serviceId
   * @param {string} targetId
   * @param {string} credentialFingerprint
   * @param {string} reason
   * @returns {PublicAuthCooldownEntry}
   */
  recordAuthFailure(serviceId, targetId, credentialFingerprint, reason) {
    const now = this._now();
    const windowMs = clampAuthCooldownMs(this._getCooldownMs());
    const cleanReason = redactInlineCredentials(String(reason || 'Authentication rejected')).slice(0, 240);
    /** @type {AuthCooldownRecord} */
    const rec = {
      serviceId: String(serviceId),
      targetId: String(targetId),
      credentialFingerprint: String(credentialFingerprint || ''),
      triggeredAtMs: now,
      expiresAtMs: now + windowMs,
      reason: cleanReason,
    };
    const key = this._key(serviceId, targetId);
    this._records.delete(key);
    if (this._records.size >= this._maxEntries) {
      this._pruneExpired(now);
      while (this._records.size >= this._maxEntries) {
        const oldestKey = this._records.keys().next().value;
        if (oldestKey === undefined) break;
        this._records.delete(oldestKey);
      }
    }
    this._records.set(key, rec);
    /** @type {PublicAuthCooldownEntry} */
    const pub = {
      serviceId: rec.serviceId,
      targetId: rec.targetId,
      triggeredAt: new Date(rec.triggeredAtMs).toISOString(),
      expiresAt: new Date(rec.expiresAtMs).toISOString(),
      remainingMs: windowMs,
      reason: rec.reason,
    };
    this._onCooldownTriggered?.(pub);
    return pub;
  }

  /**
   * Clears any active cooldown for `(serviceId, targetId)`.
   *
   * @param {string} serviceId
   * @param {string} targetId
   * @returns {boolean}
   */
  clearTarget(serviceId, targetId) {
    return this._records.delete(this._key(serviceId, targetId));
  }

  /**
   * Lists all currently active (non-expired) cooldowns for dashboard display.
   *
   * @returns {PublicAuthCooldownEntry[]}
   */
  listActiveCooldowns() {
    const now = this._now();
    /** @type {PublicAuthCooldownEntry[]} */
    const out = [];
    for (const [key, rec] of this._records.entries()) {
      if (now >= rec.expiresAtMs) {
        this._records.delete(key);
        continue;
      }
      out.push({
        serviceId: rec.serviceId,
        targetId: rec.targetId,
        triggeredAt: new Date(rec.triggeredAtMs).toISOString(),
        expiresAt: new Date(rec.expiresAtMs).toISOString(),
        remainingMs: Math.max(0, rec.expiresAtMs - now),
        reason: redactInlineCredentials(rec.reason),
      });
    }
    return out;
  }
}
