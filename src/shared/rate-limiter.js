// @ts-check
import net from 'node:net';

/**
 * @typedef {Object} RateLimitOptions
 * @property {number} maxFailures - Number of failures within windowMs before lockout.
 * @property {number} windowMs - Sliding window duration in milliseconds.
 * @property {number} lockoutMs - Lockout duration in milliseconds once threshold is reached.
 * @property {number} [maxTrackedIps] - Maximum IP buckets held in memory (default 2000).
 * @property {() => number} [now] - Injectable clock for deterministic testing.
 */

/**
 * @typedef {Object} RateLimitDecision
 * @property {boolean} allowed
 * @property {number} retryAfterSec
 * @property {number} failuresInWindow
 */

/**
 * @typedef {Object} LockedIpEntry
 * @property {string} ip
 * @property {number} lockedUntil
 * @property {number} remainingSec
 * @property {number} failures
 */

/**
 * @typedef {Object} RateLimiterSummary
 * @property {number} totalBlockedResponses
 * @property {number} totalFailedAttempts
 * @property {number} trackedIps
 * @property {LockedIpEntry[]} lockedIps
 */

let trustCloudflareHeaders = false;

/**
 * Configures whether loopback requests should trust `CF-Connecting-IP` headers.
 * Only enable when Cloudflare Tunnel (`cloudflare-quick` / `cloudflare-named`) is active.
 *
 * @param {boolean} enabled
 */
export function setTrustCloudflareHeaders(enabled) {
  trustCloudflareHeaders = Boolean(enabled);
}

/**
 * Returns whether `CF-Connecting-IP` headers are currently trusted on loopback requests.
 *
 * @returns {boolean}
 */
export function getTrustCloudflareHeaders() {
  return trustCloudflareHeaders;
}

/**
 * Checks if a socket remote address is loopback (e.g., local Tailscale daemon).
 *
 * @param {string} addr
 * @returns {boolean}
 */
export function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * Normalizes an IP address string by stripping optional `[` / `]` brackets,
 * lowercasing, and removing any `::ffff:` IPv4-mapped prefix.
 *
 * @param {string} ip
 * @returns {string}
 */
function normalizeClientIp(ip) {
  const cleaned = ip.replace(/^\[|\]$/g, '').toLowerCase();
  return cleaned.startsWith('::ffff:') ? cleaned.slice(7) : cleaned;
}

/**
 * Extracts the best-effort client IP from an incoming HTTP request.
 * Only trusts `X-Forwarded-For` when the direct socket peer is loopback (Tailscale Funnel daemon).
 * Uses the rightmost non-empty IP (the entry appended directly by Tailscale Funnel's single-hop proxy)
 * so remote attackers cannot spoof the leftmost XFF entry to bypass rate limiting.
 *
 * @param {{ headers: import('node:http').IncomingHttpHeaders, socket?: { remoteAddress?: string } }} req
 * @param {{ trustCloudflareHeaders?: boolean }} [options]
 * @returns {string}
 */
export function extractClientIp(req, options = {}) {
  const peer = req.socket?.remoteAddress || 'unknown';
  const allowCf = options.trustCloudflareHeaders ?? trustCloudflareHeaders;
  if (isLoopbackAddress(peer)) {
    if (allowCf) {
      const cfIp = req.headers['cf-connecting-ip'];
      const cfRaw = Array.isArray(cfIp) ? cfIp[cfIp.length - 1] : cfIp;
      if (typeof cfRaw === 'string' && cfRaw.trim().length > 0 && cfRaw.trim().length <= 64) {
        const normalizedCf = normalizeClientIp(cfRaw.trim());
        if (net.isIP(normalizedCf) !== 0) {
          return normalizedCf;
        }
      }
    }
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff[xff.length - 1] : xff;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parts = raw
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p.length > 0 && p.length <= 64);
      const rightmost = parts[parts.length - 1];
      if (rightmost) {
        const normalized = normalizeClientIp(rightmost);
        if (net.isIP(normalized) !== 0) {
          return normalized;
        }
      }
    }
  }
  return normalizeClientIp(peer);
}

/**
 * Checks if a normalized IP is a loopback IPv4 (`127.0.0.0/8`) or IPv6 (`::1`).
 *
 * @param {string} ip
 * @returns {boolean}
 */
function isLoopbackNormalizedIp(ip) {
  return ip === '::1' || (ip.startsWith('127.') && net.isIPv4(ip));
}

/**
 * Returns true when an HTTP request originates directly from the same machine
 * (`127.0.0.1` / `localhost` / `::1`) without passing through a remote tunnel
 * or reverse proxy (`X-Forwarded-For`, `CF-Connecting-IP`, `Tailscale-User-Login`, etc.).
 *
 * @param {{ headers?: import('node:http').IncomingHttpHeaders, socket?: { remoteAddress?: string } }} req
 * @returns {boolean}
 */
export function isSameMachineRequest(req) {
  const peer = req?.socket?.remoteAddress || '';
  if (!peer) return false;
  const normPeer = normalizeClientIp(peer);
  if (!isLoopbackNormalizedIp(normPeer)) return false;

  const headers = req?.headers || {};
  if (
    headers['cf-connecting-ip'] ||
    headers['true-client-ip'] ||
    headers['tailscale-user-login'] ||
    headers['forwarded'] ||
    headers['x-forwarded-host'] ||
    headers['x-forwarded-proto']
  ) {
    return false;
  }
  const xff = headers['x-forwarded-for'];
  const rawXff = Array.isArray(xff) ? xff[xff.length - 1] : xff;
  if (rawXff !== undefined) {
    if (typeof rawXff !== 'string') return false;
    const trimmed = rawXff.trim();
    if (!trimmed) return false;
    const parts = trimmed.split(',').map((p) => p.trim());
    const rightmost = parts[parts.length - 1];
    if (!rightmost || rightmost.length > 64) return false;
    const normRightmost = normalizeClientIp(rightmost);
    if (net.isIP(normRightmost) === 0 || !isLoopbackNormalizedIp(normRightmost)) {
      return false;
    }
  }
  const clientIp = extractClientIp(
    /** @type {{ headers: import('node:http').IncomingHttpHeaders, socket?: { remoteAddress?: string } }} */ (req)
  );
  if (!isLoopbackNormalizedIp(clientIp)) {
    return false;
  }
  const realIp = headers['x-real-ip'];
  if (realIp !== undefined) {
    if (Array.isArray(realIp) || typeof realIp !== 'string') return false;
    if (realIp.trim() && !isLoopbackNormalizedIp(normalizeClientIp(realIp.trim()))) return false;
  }
  const host = typeof headers.host === 'string' ? headers.host.trim().toLowerCase() : '';
  if (host) {
    const hostNoPort = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
    if (hostNoPort !== '127.0.0.1' && hostNoPort !== 'localhost' && hostNoPort !== '[::1]') {
      return false;
    }
  }
  return true;
}

/**
 * Sliding-window per-IP rate limiter & brute-force lockout for failed auth attempts.
 */
export class RateLimiter {
  /**
   * @param {RateLimitOptions} options
   */
  constructor(options) {
    this.maxFailures = options.maxFailures;
    this.windowMs = options.windowMs;
    this.lockoutMs = options.lockoutMs;
    this.maxTrackedIps = options.maxTrackedIps ?? 2000;
    this._now = options.now ?? (() => Date.now());
    /** @type {Map<string, { timestamps: number[], lockedUntil: number }>} */
    this._buckets = new Map();
    this._totalFailedAttempts = 0;
    this._totalBlockedResponses = 0;
  }

  /**
   * Evicts stale buckets and enforces memory ceiling.
   *
   * @param {number} now
   * @param {number} [maxAllowed]
   */
  _prune(now, maxAllowed = this.maxTrackedIps) {
    const cutoff = now - this.windowMs;
    for (const [ip, bucket] of this._buckets) {
      bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
      if (bucket.timestamps.length === 0 && bucket.lockedUntil <= now) {
        this._buckets.delete(ip);
      }
    }
    if (this._buckets.size > maxAllowed) {
      let excess = this._buckets.size - maxAllowed;
      // Evict unlocked buckets first so active lockouts cannot be flushed by IP-spray attacks.
      for (const [key, bucket] of this._buckets) {
        if (excess <= 0) break;
        if (bucket.lockedUntil <= now) {
          this._buckets.delete(key);
          excess--;
        }
      }
      if (excess > 0) {
        for (const key of this._buckets.keys()) {
          if (excess <= 0) break;
          this._buckets.delete(key);
          excess--;
        }
      }
    }
  }

  /**
   * Checks whether the IP is currently allowed or locked out.
   *
   * @param {string} ip
   * @returns {RateLimitDecision}
   */
  check(ip) {
    const now = this._now();
    const bucket = this._buckets.get(ip);
    if (!bucket) {
      return { allowed: true, retryAfterSec: 0, failuresInWindow: 0 };
    }
    const cutoff = now - this.windowMs;
    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

    if (bucket.lockedUntil > now) {
      this._totalBlockedResponses++;
      const retryAfterSec = Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1000));
      return { allowed: false, retryAfterSec, failuresInWindow: bucket.timestamps.length };
    }

    if (bucket.timestamps.length === 0) {
      this._buckets.delete(ip);
      return { allowed: true, retryAfterSec: 0, failuresInWindow: 0 };
    }

    return { allowed: true, retryAfterSec: 0, failuresInWindow: bucket.timestamps.length };
  }

  /**
   * Records a failed auth attempt (`403`) for `ip` and triggers lockout if threshold is reached.
   *
   * @param {string} ip
   * @returns {{ locked: boolean, retryAfterSec: number, failuresInWindow: number }}
   */
  recordFailure(ip) {
    const now = this._now();
    this._totalFailedAttempts++;
    let bucket = this._buckets.get(ip);
    if (!bucket) {
      if (this._buckets.size >= this.maxTrackedIps) {
        this._prune(now, Math.max(0, this.maxTrackedIps - 1));
      }
      bucket = { timestamps: [], lockedUntil: 0 };
      this._buckets.set(ip, bucket);
    }
    const cutoff = now - this.windowMs;
    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
    bucket.timestamps.push(now);

    if (bucket.timestamps.length >= this.maxFailures) {
      bucket.lockedUntil = now + this.lockoutMs;
      const retryAfterSec = Math.max(1, Math.ceil(this.lockoutMs / 1000));
      return { locked: true, retryAfterSec, failuresInWindow: bucket.timestamps.length };
    }

    return { locked: false, retryAfterSec: 0, failuresInWindow: bucket.timestamps.length };
  }

  /**
   * Clears failure history for an IP after a valid authenticated request.
   *
   * @param {string} ip
   */
  recordSuccess(ip) {
    this._buckets.delete(ip);
  }

  /**
   * Clears all tracked IPs and active lockouts (dashboard operator control).
   */
  clearAll() {
    this._buckets.clear();
  }

  /**
   * Returns a snapshot of active lockouts and counters for the dashboard.
   *
   * @returns {RateLimiterSummary}
   */
  getSummary() {
    const now = this._now();
    this._prune(now);
    /** @type {LockedIpEntry[]} */
    const lockedIps = [];
    for (const [ip, bucket] of this._buckets) {
      if (bucket.lockedUntil > now) {
        lockedIps.push({
          ip,
          lockedUntil: bucket.lockedUntil,
          remainingSec: Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1000)),
          failures: bucket.timestamps.length,
        });
      }
    }
    return {
      totalBlockedResponses: this._totalBlockedResponses,
      totalFailedAttempts: this._totalFailedAttempts,
      trackedIps: this._buckets.size,
      lockedIps,
    };
  }
}
