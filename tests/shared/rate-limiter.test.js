// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractClientIp, RateLimiter } from '../../src/shared/rate-limiter.js';

describe('RateLimiter', () => {
  it('locks out an IP after maxFailures within the sliding window and expires after lockoutMs', () => {
    let now = 1_000_000;
    const limiter = new RateLimiter({
      maxFailures: 3,
      windowMs: 10_000,
      lockoutMs: 30_000,
      now: () => now,
    });

    assert.equal(limiter.check('203.0.113.5').allowed, true);
    assert.equal(limiter.recordFailure('203.0.113.5').locked, false);
    assert.equal(limiter.recordFailure('203.0.113.5').locked, false);

    const third = limiter.recordFailure('203.0.113.5');
    assert.equal(third.locked, true);
    assert.equal(third.retryAfterSec, 30);

    const blocked = limiter.check('203.0.113.5');
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSec, 30);

    // Other IPs remain unaffected
    assert.equal(limiter.check('198.51.100.2').allowed, true);

    // Summary reports locked IP
    const summary = limiter.getSummary();
    assert.equal(summary.lockedIps.length, 1);
    assert.equal(summary.lockedIps[0].ip, '203.0.113.5');
    assert.equal(summary.totalBlockedResponses, 1);

    // Advance past lockout
    now += 31_000;
    assert.equal(limiter.check('203.0.113.5').allowed, true);
  });

  it('clears failure history on success and supports clearAll()', () => {
    const now = 5_000;
    const limiter = new RateLimiter({
      maxFailures: 2,
      windowMs: 60_000,
      lockoutMs: 60_000,
      now: () => now,
    });

    limiter.recordFailure('10.0.0.1');
    limiter.recordSuccess('10.0.0.1');
    assert.equal(limiter.recordFailure('10.0.0.1').locked, false);

    limiter.recordFailure('10.0.0.1');
    assert.equal(limiter.check('10.0.0.1').allowed, false);

    limiter.clearAll();
    assert.equal(limiter.check('10.0.0.1').allowed, true);
  });

  it('extracts rightmost X-Forwarded-For IP only when socket peer is loopback (blocks XFF spoofing)', () => {
    const viaFunnel = extractClientIp({
      headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.77' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    assert.equal(viaFunnel, '198.51.100.77');

    const directRemote = extractClientIp({
      headers: { 'x-forwarded-for': '1.2.3.4' },
      socket: { remoteAddress: '203.0.113.9' },
    });
    assert.equal(directRemote, '203.0.113.9');
  });

  it('evicts unlocked buckets before locked buckets under IP-spray load', () => {
    const limiter = new RateLimiter({
      maxFailures: 2,
      windowMs: 60_000,
      lockoutMs: 60_000,
      maxTrackedIps: 3,
      now: () => 10_000,
    });

    // Lock out attacker
    limiter.recordFailure('203.0.113.1');
    limiter.recordFailure('203.0.113.1');
    assert.equal(limiter.check('203.0.113.1').allowed, false);

    // Spray single failures from other IPs
    limiter.recordFailure('198.51.100.1');
    limiter.recordFailure('198.51.100.2');
    limiter.recordFailure('198.51.100.3');
    limiter.recordFailure('198.51.100.4');

    // Locked attacker MUST remain locked out
    assert.equal(limiter.check('203.0.113.1').allowed, false);
  });
});
