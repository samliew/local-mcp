// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isCloudMetadataIp,
  isLocalHostIp,
  isPrivateIp,
  isPrivateIpAddress,
  isPrivateIpv4,
  isPrivateIpv6,
  validateOutboundUrl,
} from '../../src/shared/ssrf-guard.js';

describe('ssrf-guard branch coverage', () => {
  it('covers IPv4, IPv6, IPv4-mapped, cloud metadata, and local host IP classifications', () => {
    // IPv4 private / special ranges
    assert.equal(isPrivateIpv4('not-an-ip'), false);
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
    assert.equal(isCloudMetadataIp('100.100.100.200'), true);
    assert.equal(isCloudMetadataIp('fd00:ec2::254'), true);
    assert.equal(isCloudMetadataIp('::ffff:169.254.169.254'), true);
    assert.equal(isCloudMetadataIp('93.184.216.34'), false);

    // Local host IP checks
    const hostIps = new Set(['192.168.1.50', 'fe80::50']);
    assert.equal(isLocalHostIp('127.0.0.1', hostIps), true);
    assert.equal(isLocalHostIp('::1', hostIps), true);
    assert.equal(isLocalHostIp('192.168.1.50', hostIps), true);
    assert.equal(isLocalHostIp('::ffff:192.168.1.50', hostIps), true);
    assert.equal(isLocalHostIp('93.184.216.34', hostIps), false);
  });

  it('covers validateOutboundUrl protocol, credential, blocked host, DNS failure, and private/public IP branches', async () => {
    await assert.rejects(() => validateOutboundUrl('not a url'), /Invalid URL/i);
    await assert.rejects(() => validateOutboundUrl('ftp://example.com/a'), /Disallowed URL protocol|scheme/i);
    await assert.rejects(() => validateOutboundUrl('https://user:pass@example.com/a'), /credentials/i);
    await assert.rejects(() => validateOutboundUrl('http://localhost/a'), /private|loopback|blocked|local/i);
    await assert.rejects(() => validateOutboundUrl('http://169.254.169.254/latest'), /metadata|private|blocked/i);

    await assert.rejects(
      () =>
        validateOutboundUrl('https://empty.example.com', {
          lookupFn: /** @type {any} */ (async () => []),
        }),
      /DNS|resolve/i
    );

    await assert.rejects(
      () =>
        validateOutboundUrl('https://private.example.com', {
          lookupFn: /** @type {any} */ (async () => [{ address: '10.0.0.5', family: 4 }]),
        }),
      /private|blocked/i
    );

    const ok = await validateOutboundUrl('https://public.example.com/path', {
      lookupFn: /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
    });
    assert.equal(ok.pinned.address, '93.184.216.34');
  });
});
