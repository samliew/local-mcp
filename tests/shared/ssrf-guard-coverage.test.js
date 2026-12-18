// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closePinnedFetchAgent,
  isPrivateIp,
  isPrivateIpAddress,
  isPrivateIpv4,
  isPrivateIpv6,
  validateOutboundUrl,
} from '../../src/shared/ssrf-guard.js';

test('ssrf-guard IPv4, IPv6, and validateOutboundUrl edge cases', async () => {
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
