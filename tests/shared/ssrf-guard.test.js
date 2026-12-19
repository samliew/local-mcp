// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  closePinnedFetchAgent,
  isPrivateIp,
  isPrivateIpAddress,
  isPrivateIpv4,
  isPrivateIpv6,
  pinnedFetch,
  pinnedProbe,
  validateOutboundUrl,
} from '../../src/shared/ssrf-guard.js';

describe('ssrf-guard IPv4/IPv6/NAT64/6to4/Teredo/DNS & pinnedFetch', () => {
  it('detects private, loopback, CGNAT, multicast, IPv4-mapped IPv6, NAT64, 6to4, and Teredo addresses', () => {
    const blockedIps = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.5.4',
      '192.168.1.1',
      '100.64.0.1',
      '169.254.169.254',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::127.0.0.1',
      '64:ff9b::10.0.0.1',
      '2002:7f00:0001::1',
      '2001:db8::1',
    ];
    for (const ip of blockedIps) {
      assert.equal(isPrivateIpAddress(ip), true, `Expected ${ip} to be detected as private/reserved`);
    }

    const publicIps = ['93.184.216.34', '1.1.1.1', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946'];
    for (const ip of publicIps) {
      assert.equal(isPrivateIpAddress(ip), false, `Expected ${ip} to be public`);
    }
  });

  it('enforces async URL policy including .ts.net, .internal, trailing-dot, and DNS resolution', async () => {
    assert.equal((await validateOutboundUrl('http://127.0.0.1:8080')).ok, false);
    assert.equal((await validateOutboundUrl('https://mybox.pigeon.ts.net./mcp')).ok, false);
    assert.equal((await validateOutboundUrl('http://metadata.internal/latest')).ok, false);
    assert.equal((await validateOutboundUrl('//localhost/admin')).ok, false);
    assert.equal((await validateOutboundUrl('file:///etc/passwd')).ok, false);

    const dnsPrivate = await validateOutboundUrl('https://rebind.example.com', {
      lookupFn: /** @type {any} */ (async () => [{ address: '127.0.0.1', family: 4 }]),
    });
    assert.equal(dnsPrivate.ok, false);

    const dnsPublic = await validateOutboundUrl('https://example.com/page', {
      lookupFn: /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
    });
    assert.equal(dnsPublic.ok, true);
    if (dnsPublic.ok) {
      assert.equal(dnsPublic.url.hostname, 'example.com');
      assert.equal(dnsPublic.resolvedIps[0].address, '93.184.216.34');
    }
  });

  it('pinnedFetch rejects private IPs and internal hostnames before making network connections', async () => {
    await assert.rejects(() => pinnedFetch('http://127.0.0.1:1/secret'), /Blocked private/i);
    await assert.rejects(() => pinnedFetch('https://mybox.ts.net/mcp'), /Blocked internal hostname/i);
    await assert.rejects(
      () =>
        pinnedFetch('https://rebind.example.com/', {
          lookupFn: /** @type {any} */ (async () => [{ address: '169.254.169.254', family: 4 }]),
        }),
      /Blocked SSRF/i
    );
  });

  it('pinnedProbe follows validated redirects, strips cross-origin auth, falls back to Range GET, and blocks SSRF redirects', async () => {
    /** @type {Array<{ url: string, method: string, headers: Record<string, string> }>} */
    const seen = [];
    let destroyedCount = 0;

    const probeRes = await pinnedProbe('https://origin.example.com/start', {
      headers: { Authorization: 'Bearer topsecret', 'User-Agent': 'local-mcp-test' },
      lookupFn: /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
      requestFn: async (targetUrl, _pinned, opts) => {
        seen.push({ url: targetUrl.toString(), method: opts.method, headers: { ...opts.headers } });
        const body = {
          destroy: () => {
            destroyedCount++;
          },
        };
        if (targetUrl.hostname === 'origin.example.com') {
          return {
            statusCode: 302,
            headers: { location: 'https://cdn.example.net/files/archive.zip' },
            body,
          };
        }
        if (opts.method === 'HEAD') {
          return {
            statusCode: 405,
            headers: {},
            body,
          };
        }
        return {
          statusCode: 206,
          headers: {
            'content-type': 'application/zip',
            'content-disposition': 'attachment; filename="archive.zip"',
            'content-range': 'bytes 0-0/1048576',
            etag: '"abc123"',
          },
          body,
        };
      },
    });

    assert.equal(probeRes.finalUrl, 'https://cdn.example.net/files/archive.zip');
    assert.equal(probeRes.status, 206);
    assert.equal(probeRes.contentType, 'application/zip');
    assert.equal(probeRes.contentDisposition, 'attachment; filename="archive.zip"');
    assert.equal(probeRes.contentLength, 1048576);
    assert.equal(probeRes.acceptRanges, 'bytes');
    assert.equal(probeRes.etag, '"abc123"');
    assert.equal(destroyedCount, 3);
    // Cross-origin redirect must strip Authorization header.
    assert.equal(seen[1].headers.Authorization, undefined);
    assert.equal(seen[2].method, 'GET');
    assert.equal(seen[2].headers.range, 'bytes=0-0');

    // Redirecting to a loopback/private URL must be blocked.
    await assert.rejects(
      () =>
        pinnedProbe('https://origin.example.com/redir-internal', {
          lookupFn: /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
          requestFn: async () => ({
            statusCode: 302,
            headers: { location: 'http://127.0.0.1:8933/api/status' },
            body: { destroy: () => {} },
          }),
        }),
      /Blocked private/i
    );
  });

  it('checks isPrivateIpv4, isPrivateIpv6, isPrivateIp, validateOutboundUrl, and closePinnedFetchAgent', async () => {
    assert.equal(isPrivateIpv4('10.0.0.1'), true);
    assert.equal(isPrivateIpv4('8.8.8.8'), false);
    assert.equal(isPrivateIpv6('::1'), true);
    assert.equal(isPrivateIpv6('2001:4860:4860::8888'), false);
    assert.equal(isPrivateIp('127.0.0.1'), true);
    assert.equal(isPrivateIpAddress('192.168.1.1'), true);

    const r1 = await validateOutboundUrl('http://127.0.0.1:8932/test');
    assert.equal(r1.ok, false);
    const r2 = await validateOutboundUrl('ftp://example.com');
    assert.equal(r2.ok, false);
    await closePinnedFetchAgent();
  });
});
