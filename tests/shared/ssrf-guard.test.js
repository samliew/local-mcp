// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  closePinnedFetchAgent,
  isPrivateIpAddress,
  pinnedFetch,
  pinnedFetchStream,
  pinnedProbe,
  validateOutboundUrl,
  isCloudMetadataIp,
  isLocalHostIp,
  isPrivateIp,
  isPrivateIpv4,
  isPrivateIpv6,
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

  it('pinnedFetch strips custom stripAuthHeaders on cross-origin redirect and enforces maxBytes without retrying', async () => {
    const http = await import('node:http');
    /** @type {Record<string, string | string[] | undefined>} */
    let seenTargetHeaders = {};
    let targetHits = 0;
    const targetServer = http.createServer((req, res) => {
      targetHits += 1;
      seenTargetHeaders = req.headers;
      if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(2048));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve(undefined)));
    const targetPort = /** @type {import('node:net').AddressInfo} */ (targetServer.address()).port;

    const originServer = http.createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/dest` });
      res.end();
    });
    await new Promise((resolve) => originServer.listen(0, '127.0.0.1', () => resolve(undefined)));
    const originPort = /** @type {import('node:net').AddressInfo} */ (originServer.address()).port;

    try {
      const res = await pinnedFetch(`http://127.0.0.1:${originPort}/start`, {
        allowPrivate: true,
        headers: { 'X-API-Key': 'secret-key-123', 'X-Custom-Safe': 'keep-me' },
        stripAuthHeaders: ['X-API-Key'],
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.toString('utf8'), 'ok');
      assert.equal(seenTargetHeaders['x-api-key'], undefined);
      assert.equal(seenTargetHeaders['x-custom-safe'], 'keep-me');

      targetHits = 0;
      await assert.rejects(
        () =>
          pinnedFetch(`http://127.0.0.1:${targetPort}/big`, {
            allowPrivate: true,
            maxBytes: 64,
            lookupFn: /** @type {any} */ (
              async () => [
                { address: '127.0.0.1', family: 4 },
                { address: '127.0.0.1', family: 4 },
              ]
            ),
          }),
        /exceeded/i
      );
      assert.equal(targetHits, 1, 'maxBytes overflow should not retry subsequent resolved IPs');

      /** @type {Record<string, string>} */
      let probeTargetHeaders = {};
      const probeRes = await pinnedProbe('https://origin.example.com/start', {
        headers: { 'X-API-Key': 'secret-probe-key', 'X-Custom-Safe': 'keep-probe' },
        stripAuthHeaders: ['X-API-Key'],
        lookupFn: /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
        requestFn: async (reqUrl, _pinned, opts) => {
          if (String(reqUrl).includes('origin.example.com')) {
            return {
              statusCode: 302,
              headers: { location: 'https://target.example.com/dest' },
              body: { destroy: () => {} },
            };
          }
          const hdrs = opts?.headers || {};
          probeTargetHeaders = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), String(v)]));
          return {
            statusCode: 200,
            headers: { 'content-length': '42' },
            body: { destroy: () => {} },
          };
        },
      });
      assert.equal(probeRes.status, 200);
      assert.equal(probeTargetHeaders['x-api-key'], undefined);
      assert.equal(probeTargetHeaders['x-custom-safe'], 'keep-probe');

      let postAttempts = 0;
      const resetServer = http.createServer((req, res) => {
        postAttempts += 1;
        req.socket.destroy();
        res.destroy();
      });
      await new Promise((resolve) => resetServer.listen(0, '127.0.0.1', () => resolve(undefined)));
      const resetPort = /** @type {import('node:net').AddressInfo} */ (resetServer.address()).port;
      try {
        await assert.rejects(() =>
          pinnedFetch(`http://127.0.0.1:${resetPort}/submit`, {
            allowPrivate: true,
            method: 'POST',
            body: '{}',
            lookupFn: /** @type {any} */ (
              async () => [
                { address: '127.0.0.1', family: 4 },
                { address: '127.0.0.1', family: 4 },
              ]
            ),
          })
        );
        assert.equal(postAttempts, 1, 'non-idempotent POST must not retry on socket reset');
      } finally {
        resetServer.close();
      }
    } finally {
      originServer.close();
      targetServer.close();
      await closePinnedFetchAgent();
    }
  });
});

describe('ssrf-guard branch coverage', () => {
  it('covers IPv4, IPv6, IPv4-mapped, cloud metadata, and local host IP classifications', () => {
    // IPv4 private / special ranges
    assert.equal(isPrivateIpv4('not-an-ip'), true);
    assert.equal(isPrivateIpv4('0.0.0.1'), true);
    assert.equal(isPrivateIpv4('10.1.2.3'), true);
    assert.equal(isPrivateIpv4('100.64.0.1'), true);
    assert.equal(isPrivateIpv4('127.0.0.1'), true);
    assert.equal(isPrivateIpv4('169.254.169.254'), true);
    assert.equal(isPrivateIpv4('172.16.0.1'), true);
    assert.equal(isPrivateIpv4('192.0.0.1'), true);
    assert.equal(isPrivateIpv4('192.0.2.1'), true);
    assert.equal(isPrivateIpv4('192.168.1.1'), true);
    assert.equal(isPrivateIpv4('198.18.0.1'), true);
    assert.equal(isPrivateIpv4('198.51.100.1'), true);
    assert.equal(isPrivateIpv4('203.0.113.1'), true);
    assert.equal(isPrivateIpv4('224.0.0.1'), true);
    assert.equal(isPrivateIpv4('240.0.0.1'), true);
    assert.equal(isPrivateIpv4('93.184.216.34'), false);

    // IPv6 private / special ranges
    assert.equal(isPrivateIpv6('::'), true);
    assert.equal(isPrivateIpv6('::1'), true);
    assert.equal(isPrivateIpv6('[fe80::1%eth0]'), true);
    assert.equal(isPrivateIpv6('fc00::1'), true);
    assert.equal(isPrivateIpv6('fd12::1'), true);
    assert.equal(isPrivateIpv6('ff02::1'), true);
    assert.equal(isPrivateIpv6('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateIpv6('::ffff:7f00:0001'), true);
    assert.equal(isPrivateIpv6('::ffff:93.184.216.34'), false);
    assert.equal(isPrivateIpv6('2001:db8::1'), true);
    assert.equal(isPrivateIpv6('2606:2800:220:1:248:1893:25c8:1946'), false);

    // Unified wrappers
    assert.equal(isPrivateIp('127.0.0.1'), true);
    assert.equal(isPrivateIp('::1'), true);
    assert.equal(isPrivateIp('93.184.216.34'), false);
    assert.equal(isPrivateIpAddress('10.0.0.1'), true);
    assert.equal(isPrivateIpAddress('93.184.216.34'), false);

    // Cloud metadata IPs
    assert.equal(isCloudMetadataIp('169.254.169.254'), true);
    assert.equal(isCloudMetadataIp('100.100.100.200'), false);
    assert.equal(isCloudMetadataIp('fd00:ec2::254'), true);
    assert.equal(isCloudMetadataIp('::ffff:169.254.169.254'), true);
    assert.equal(isCloudMetadataIp('64:ff9b::169.254.169.254'), true);
    assert.equal(isCloudMetadataIp('64:ff9b::a9fe:a9fe'), true);
    assert.equal(isCloudMetadataIp('64:ff9b::93.184.216.34'), false);
    assert.equal(isCloudMetadataIp('2002:a9fe:a9fe::'), true);
    assert.equal(isCloudMetadataIp('2002:5db8:d822::'), false);
    assert.equal(isCloudMetadataIp('93.184.216.34'), false);

    // Local host IP checks
    const hostIps = new Set(['192.168.1.50', 'fe80::50']);
    assert.equal(isLocalHostIp('127.0.0.1', hostIps), true);
    assert.equal(isLocalHostIp('::1', hostIps), true);
    assert.equal(isLocalHostIp('192.168.1.50', hostIps), true);
    assert.equal(isLocalHostIp('::ffff:192.168.1.50', hostIps), true);
    assert.equal(isLocalHostIp('64:ff9b::127.0.0.1', hostIps), true);
    assert.equal(isLocalHostIp('64:ff9b::192.168.1.50', hostIps), true);
    assert.equal(isLocalHostIp('64:ff9b::93.184.216.34', hostIps), false);
    assert.equal(isLocalHostIp('2002:7f00:0001::', hostIps), true);
    assert.equal(isLocalHostIp('2002:5db8:d822::', hostIps), false);
    assert.equal(isLocalHostIp('93.184.216.34', hostIps), false);
  });

  it('covers validateOutboundUrl protocol, credential, blocked host, DNS failure, and private/public IP branches', async () => {
    assert.equal((await validateOutboundUrl('not a url')).ok, false);
    assert.equal((await validateOutboundUrl('ftp://example.com/a')).ok, false);
    assert.equal((await validateOutboundUrl('https://user:pass@example.com/a')).ok, false);
    assert.equal((await validateOutboundUrl('http://localhost/a')).ok, false);
    assert.equal((await validateOutboundUrl('http://169.254.169.254/latest')).ok, false);

    assert.equal(
      (
        await validateOutboundUrl('https://empty.example.com', {
          lookupFn: /** @type {any} */ (async () => []),
        })
      ).ok,
      false
    );

    assert.equal(
      (
        await validateOutboundUrl('https://private.example.com', {
          lookupFn: /** @type {any} */ (async () => [{ address: '10.0.0.5', family: 4 }]),
        })
      ).ok,
      false
    );

    const ok = await validateOutboundUrl('https://public.example.com/path', {
      lookupFn: /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.resolvedIps[0].address, '93.184.216.34');
    }
  });
});

describe('pinnedFetch method validation (CODE-14)', () => {
  it('rejects unknown HTTP methods instead of downgrading to GET', async () => {
    await assert.rejects(
      () => pinnedFetch('https://example.com/', { method: /** @type {any} */ ('CONNECT') }),
      /Unsupported HTTP method/i
    );
  });

  it('strips body framing headers on 301/302/303 POST->GET redirect and restricts IP failover to connect errors', async () => {
    const http = await import('node:http');
    /** @type {Record<string, string | string[] | undefined>} */
    let seenHeaders = {};
    let seenMethod = '';
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        req.resume();
        res.writeHead(303, { location: '/landing' });
        res.end();
        return;
      }
      seenMethod = req.method || '';
      seenHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('landed');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

    let getResetHits = 0;
    const resetServer = http.createServer((req, res) => {
      getResetHits += 1;
      req.socket.destroy();
      res.destroy();
    });
    await new Promise((resolve) => resetServer.listen(0, '127.0.0.1', () => resolve(undefined)));
    const resetPort = /** @type {import('node:net').AddressInfo} */ (resetServer.address()).port;

    try {
      const res = await pinnedFetch(`http://127.0.0.1:${port}/redirect`, {
        allowPrivate: true,
        method: 'POST',
        maxRedirects: 2,
        headers: {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'X-Keep': 'yes',
        },
        body: '{}',
      });
      assert.equal(res.status, 200);
      assert.equal(seenMethod, 'GET');
      assert.equal(seenHeaders['content-type'], undefined);
      assert.equal(seenHeaders['content-length'], undefined);
      assert.equal(seenHeaders['content-encoding'], undefined);
      assert.equal(seenHeaders['transfer-encoding'], undefined);
      assert.equal(seenHeaders['x-keep'], 'yes');

      await assert.rejects(() =>
        pinnedFetch(`http://127.0.0.1:${resetPort}/drop`, {
          allowPrivate: true,
          method: 'GET',
          lookupFn: /** @type {any} */ (
            async () => [
              { address: '127.0.0.1', family: 4 },
              { address: '127.0.0.1', family: 4 },
            ]
          ),
        })
      );
      assert.equal(getResetHits, 1, 'GET must not fail over to another IP on ECONNRESET');

      for (const code of ['ETIMEDOUT', 'ECONNRESET']) {
        let attempts = 0;
        await assert.rejects(
          () =>
            pinnedProbe('https://multi.example.com/file', {
              lookupFn: /** @type {any} */ (
                async () => [
                  { address: '93.184.216.34', family: 4 },
                  { address: '93.184.216.35', family: 4 },
                ]
              ),
              requestFn: async () => {
                attempts += 1;
                throw Object.assign(new Error(code), { code });
              },
            }),
          new RegExp(code)
        );
        assert.equal(attempts, 1, `pinnedProbe must not fail over on ${code}`);
      }

      let timeoutConnectAttempts = 0;
      const okProbe = await pinnedProbe('https://multi.example.com/file', {
        lookupFn: /** @type {any} */ (
          async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '93.184.216.35', family: 4 },
          ]
        ),
        requestFn: async () => {
          timeoutConnectAttempts += 1;
          if (timeoutConnectAttempts === 1) {
            throw Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
          }
          return {
            statusCode: 200,
            headers: { 'content-length': '12' },
            body: { destroy: () => {} },
          };
        },
      });
      assert.equal(timeoutConnectAttempts, 2);
      assert.equal(okProbe.status, 200);
    } finally {
      server.close();
      resetServer.close();
      await closePinnedFetchAgent();
    }
  });

  it('pinnedFetchStream releases unconsumed response streams on return and on thrown error', async () => {
    const http = await import('node:http');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(4096, 0x41);
      res.write(chunk);
      const timer = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) res.write(chunk);
      }, 20);
      res.on('close', () => clearInterval(timer));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

    try {
      // Normal early return without consuming stream
      const res = await pinnedFetchStream(`http://127.0.0.1:${port}/stream`, {
        allowPrivate: true,
        onResponseStream: async (meta) => {
          assert.equal(meta.status, 200);
          return 'ignored';
        },
      });
      assert.equal(res.result, 'ignored');

      // Thrown error without consuming stream
      await assert.rejects(
        () =>
          pinnedFetchStream(`http://127.0.0.1:${port}/stream`, {
            allowPrivate: true,
            onResponseStream: async () => {
              throw new Error('consumer failed');
            },
          }),
        /consumer failed/
      );
    } finally {
      server.close();
      await closePinnedFetchAgent();
    }
  });
});
