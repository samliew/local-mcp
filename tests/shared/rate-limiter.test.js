// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractClientIp,
  getTrustCloudflareHeaders,
  isSameMachineRequest,
  RateLimiter,
  setTrustCloudflareHeaders,
} from '../../src/shared/rate-limiter.js';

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

  it('extracts rightmost X-Forwarded-For IP only when socket peer is loopback and normalizes brackets/case', () => {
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

    const ipv6Bracketed = extractClientIp({
      headers: { 'x-forwarded-for': '[2001:DB8::1]' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    assert.equal(ipv6Bracketed, '2001:db8::1');

    const mappedUpper = extractClientIp({
      headers: { 'x-forwarded-for': '[::FFFF:198.51.100.42]' },
      socket: { remoteAddress: '::1' },
    });
    assert.equal(mappedUpper, '198.51.100.42');

    const peerUpper = extractClientIp({
      headers: {},
      socket: { remoteAddress: '[2001:DB8::99]' },
    });
    assert.equal(peerUpper, '2001:db8::99');
  });

  it('evicts unlocked buckets before locked buckets under IP-spray load and never exceeds maxTrackedIps', () => {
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
    assert.ok(limiter.getSummary().trackedIps <= 3);

    // Spray single failures from other IPs
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4', '198.51.100.5']) {
      limiter.recordFailure(ip);
      assert.ok(limiter.getSummary().trackedIps <= 3, `trackedIps exceeded cap after ${ip}`);
    }

    // Locked attacker MUST remain locked out
    assert.equal(limiter.check('203.0.113.1').allowed, false);
    assert.equal(limiter.getSummary().trackedIps, 3);
  });

  it('ignores CF-Connecting-IP unless Cloudflare tunnel header trust is enabled and rejects duplicate X-Real-Ip', () => {
    const req = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        'cf-connecting-ip': '203.0.113.55',
        'x-forwarded-for': '198.51.100.10',
      },
    };
    const prev = getTrustCloudflareHeaders();
    try {
      setTrustCloudflareHeaders(false);
      assert.equal(extractClientIp(req), '198.51.100.10');
      assert.equal(extractClientIp(req, { trustCloudflareHeaders: true }), '203.0.113.55');

      setTrustCloudflareHeaders(true);
      assert.equal(extractClientIp(req), '203.0.113.55');
    } finally {
      setTrustCloudflareHeaders(prev);
    }

    assert.equal(
      isSameMachineRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8932', 'x-real-ip': ['127.0.0.1', '203.0.113.7'] },
      }),
      false
    );
  });
});
