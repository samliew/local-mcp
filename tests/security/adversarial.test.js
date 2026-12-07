// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { redactSecretsInValue } from '../../src/local-browser/browser-agent.js';
import { isAllowedDashboardHost, isAllowedMutationOrigin } from '../../src/shared/dashboard-server.js';
import { buildPlaywrightArgs, quoteWindowsCmdArg } from '../../src/local-browser/playwright-manager.js';
import { checkUrlPolicy, checkUrlPolicyAsync, evaluateToolCallPolicy } from '../../src/local-browser/policy-engine.js';
import { parseProxyPath } from '../../src/local-browser/browser-proxy.js';
import { extractClientIp } from '../../src/shared/rate-limiter.js';
import { buildStartupVbsContent } from '../../src/shared/startup-installer.js';
import { generateToken, redactToken, verifyToken } from '../../src/shared/token-store.js';

describe('Adversarial Security Suite', () => {
  it('blocks SSRF bypass vectors including protocol-relative, hex IPv6-mapped IPv4, trailing dot, multicast, and DNS SSRF', async () => {
    const policy = { blockInternalUrls: true, blockedDomains: ['*.internal.corp'], allowedDomains: [] };
    const vectors = [
      'http://127.0.0.1:8933/api/status',
      'http://0x7f000001:8933/',
      'http://2130706433:8933/',
      'http://[::1]:8933/',
      'http://[::ffff:127.0.0.1]:8933/',
      'http://[::ffff:7f00:1]:8933/',
      'http://localhost.:8933/',
      '//127.0.0.1:8933/',
      '//localhost/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://224.0.0.1/',
      'http://255.255.255.255/',
      'http://198.18.0.1/',
      'http://192.0.0.1/',
      'https://node.tail1234.ts.net/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'chrome://settings',
      'https://api.internal.corp/secret',
      'malformed-no-scheme',
    ];
    for (const url of vectors) {
      assert.ok(checkUrlPolicy(url, policy), `Expected SSRF/restricted vector "${url}" to be blocked`);
    }

    const dnsBlocked = await checkUrlPolicyAsync('https://rebind.attacker.test/', policy, async () => [
      { address: '::ffff:127.0.0.1', family: 6 },
    ]);
    assert.ok(dnsBlocked);
    assert.match(dnsBlocked, /DNS SSRF/);
  });

  it('enforces fail-closed path-token routing and constant-time token verification', () => {
    const token = generateToken();
    assert.equal(verifyToken(token, token), true);
    assert.equal(verifyToken(`${token}x`, token), false);
    assert.equal(verifyToken('', token), false);

    const invalidPaths = [
      '/',
      '/mcp',
      '/sse',
      '/messages',
      '/browser/mcp',
      `/browser/mcp/${token}/extra`,
      `/browser/mcp/${token}/../../etc`,
      '/api/status',
      '/browser/../mcp/' + token,
    ];
    for (const p of invalidPaths) {
      assert.equal(parseProxyPath(p, '/browser'), null, `Expected path "${p}" to fail closed`);
    }
  });

  it('blocks DNS rebinding, cross-site CSRF, and XFF IP spoofing', () => {
    assert.equal(isAllowedDashboardHost('127.0.0.1:8933', 8933), true);
    assert.equal(isAllowedDashboardHost('localhost:8933', 8933), true);
    assert.equal(isAllowedDashboardHost('127.0.0.1.evil.com:8933', 8933), false);
    assert.equal(isAllowedDashboardHost('127.0.0.1:9999', 8933), false);
    assert.equal(isAllowedDashboardHost(undefined, 8933), false);

    assert.equal(
      isAllowedMutationOrigin({ origin: 'http://evil.com', 'content-type': 'application/json' }, 8933, true),
      false
    );
    assert.equal(isAllowedMutationOrigin({ 'sec-fetch-site': 'cross-site' }, 8933, false), false);
    assert.equal(isAllowedMutationOrigin({ 'content-type': 'application/x-www-form-urlencoded' }, 8933, true), false);

    // Attacker spoofs leftmost XFF; rightmost (Tailscale hop) must be selected
    const ip = extractClientIp({
      headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.77' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    assert.equal(ip, '198.51.100.77');

    // Non-loopback peer cannot spoof XFF at all
    const directIp = extractClientIp({
      headers: { 'x-forwarded-for': '198.51.100.77' },
      socket: { remoteAddress: '203.0.113.5' },
    });
    assert.equal(directIp, '203.0.113.5');
  });

  it('neutralizes CSV formula injection, redacts secrets/tokens, and blocks batch policy bypasses', () => {
    const log = new AuditLog(20);
    const activeToken = generateToken();
    log.record(
      {
        clientIp: '198.51.100.1',
        httpMethod: 'POST',
        transport: 'mcp',
        path: `/browser/mcp/${activeToken}`,
        rpcMethod: 'tools/call',
        toolName: '=CMD|" /C calc"!A0',
        argsSummary: `+1+1 token=${activeToken}`,
        statusCode: 200,
        durationMs: 5,
        outcome: 'allowed',
        note: '@SUM(A1:A2)',
      },
      activeToken
    );

    const csv = log.exportEntries('csv');
    assert.equal(csv.includes(activeToken), false);
    assert.match(csv, /'=CMD/);
    assert.match(csv, /'\+1\+1/);
    assert.match(csv, /'@SUM/);

    assert.equal(redactToken(`/mcp/${activeToken}`, activeToken), '/mcp/[REDACTED]');
    const scrubbed = redactSecretsInValue(
      { a: 'val=MySecret123', nested: [{ b: 'MySecret123' }] },
      { s: 'MySecret123' },
      activeToken
    );
    assert.equal(JSON.stringify(scrubbed).includes('MySecret123'), false);

    const batchPayload = JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_evaluate', arguments: { fn: '1+1' } } },
    ]);
    const decision = evaluateToolCallPolicy(batchPayload, {
      readOnlyMode: true,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    });
    assert.equal(decision.action, 'block');
  });

  it('rejects command, VBS, and Playwright host-override injection vectors', () => {
    assert.throws(() => quoteWindowsCmdArg('ok\r\ncalc.exe'), /newline or NUL/i);
    assert.throws(
      () =>
        buildStartupVbsContent({
          nodeBin: 'node.exe',
          cliScript: 'cli.js',
          extraArgs: ['--no-funnel\nCreateObject("WScript.Shell").Run "calc"'],
        }),
      /newline or NUL/i
    );
    assert.throws(
      () =>
        buildPlaywrightArgs({
          port: 8931,
          browserMode: 'isolated',
          profileDir: '',
          headless: true,
          sharedBrowserContext: false,
          playwrightExtraArgs: ['--host', '0.0.0.0'],
        }),
      /forbidden/i
    );
    assert.throws(
      () =>
        buildPlaywrightArgs({
          port: 8931,
          browserMode: 'isolated',
          profileDir: '',
          headless: true,
          sharedBrowserContext: false,
          playwrightExtraArgs: ['--allowed-hosts', '*'],
        }),
      /forbidden/i
    );
  });
});
