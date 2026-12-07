// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkUrlPolicy,
  checkUrlPolicyAsync,
  evaluateToolCallPolicy,
  evaluateToolCallPolicyAsync,
  matchesDomainPattern,
} from '../../src/local-browser/policy-engine.js';

describe('PolicyEngine', () => {
  it('enforces Read-Only Mode by allowing inspection tools and blocking mutating or unknown tools', () => {
    const policy = {
      readOnlyMode: true,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    };

    const allowed = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'browser_snapshot', arguments: {} },
      }),
      policy
    );
    assert.equal(allowed.action, 'allow');

    const blocked = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { ref: 'e1' } },
      }),
      policy
    );
    assert.equal(blocked.action, 'block');
    assert.equal(blocked.rpcErrorCode, -32001);
    assert.match(String(blocked.reason), /Read-Only/);

    const unknownBlocked = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'custom_mutator', arguments: {} },
      }),
      policy
    );
    assert.equal(unknownBlocked.action, 'block');
  });

  it('blocks SSRF internal IPs, localhost, tailnet hosts, and dangerous schemes when blockInternalUrls is enabled', () => {
    const policy = { blockInternalUrls: true, blockedDomains: ['*.bank.com'], allowedDomains: [] };
    const blockedUrls = [
      'http://127.0.0.1:8933/',
      'http://localhost:8931/mcp',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/admin',
      'http://192.168.1.1/',
      'http://[::1]:8933/',
      'http://[::ffff:127.0.0.1]:8933/',
      'http://[::ffff:7f00:1]:8933/',
      'http://localhost.:8933/',
      'https://sam-pc.pigeon-adelie.ts.net/',
      'file:///C:/Users/samliew/.local-browser-mcp/token',
      'chrome://settings',
      'https://login.my.bank.com/account',
    ];
    for (const u of blockedUrls) {
      assert.ok(checkUrlPolicy(u, policy), `Expected "${u}" to be blocked`);
    }
    assert.equal(checkUrlPolicy('https://example.com/docs', policy), null);
  });

  it('supports allowedDomains allowlist and wildcard matching', () => {
    assert.equal(matchesDomainPattern('sub.github.com', '*.github.com'), true);
    assert.equal(matchesDomainPattern('github.com', '*.github.com'), true);
    assert.equal(matchesDomainPattern('evilgithub.com', '*.github.com'), false);

    const policy = { blockInternalUrls: true, blockedDomains: [], allowedDomains: ['example.com', '*.github.com'] };
    assert.equal(checkUrlPolicy('https://docs.github.com/en', policy), null);
    assert.ok(checkUrlPolicy('https://evil.org/', policy));
  });

  it('routes high-risk tools to require_approval when approvalEnabled is true', () => {
    const policy = {
      readOnlyMode: false,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: true,
      approvalTools: ['browser_evaluate', 'browser_file_upload'],
    };
    const decision = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'browser_evaluate', arguments: { fn: '1+1' } },
      }),
      policy
    );
    assert.equal(decision.action, 'require_approval');
  });

  it('blocks JSON-RPC batch array bypasses and DNS-based SSRF', async () => {
    const policy = {
      readOnlyMode: true,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    };

    // Benign call at index 0 + mutating call at index 1 must still be blocked
    const batchMutate = JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_click', arguments: { ref: 'e1' } } },
    ]);
    assert.equal(evaluateToolCallPolicy(batchMutate, policy).action, 'block');

    // DNS-based SSRF (e.g. localtest.me resolving to 127.0.0.1)
    const dnsBlock = await checkUrlPolicyAsync('https://localtest.me/admin', policy, async () => [
      { address: '127.0.0.1', family: 4 },
    ]);
    assert.ok(dnsBlock);
    assert.match(dnsBlock, /DNS SSRF/);

    const batchDns = JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'browser_navigate', arguments: { url: 'https://localtest.me/' } },
      },
    ]);
    const batchDecision = await evaluateToolCallPolicyAsync(batchDns, policy, async () => [
      { address: '127.0.0.1', family: 4 },
    ]);
    assert.equal(batchDecision.action, 'block');
    assert.match(String(batchDecision.reason), /DNS SSRF/);
  });

  it('blocks protocol-relative URLs, malformed URLs under SSRF/allowlist policy, and multicast/reserved IPv4', () => {
    const policy = { blockInternalUrls: true, blockedDomains: [], allowedDomains: [] };
    const extraBlocked = [
      '//127.0.0.1:8933/',
      '//localhost/admin',
      'http://224.0.0.1/',
      'http://255.255.255.255/',
      'http://198.18.0.1/',
      'http://192.0.0.1/',
      'not a valid url',
    ];
    for (const u of extraBlocked) {
      assert.ok(checkUrlPolicy(u, policy), `Expected "${u}" to be blocked`);
    }
  });
});
