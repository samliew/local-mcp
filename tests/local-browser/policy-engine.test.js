// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkSelectorOraclePolicy,
  checkUrlPolicy,
  checkUrlPolicyAsync,
  evaluateToolCallPolicy,
  evaluateToolCallPolicyAsync,
  isPrivateIpAddress,
  isPrivateIpv6,
  isSelectorOracleBlocked,
  matchesDomainPattern,
  POLICY_BLOCKED_SELECTOR_ORACLE,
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

  it('enforces Read-Only Mode allowlist on browser_tabs actions', () => {
    const policy = {
      readOnlyMode: true,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    };

    for (const allowedAction of ['list', 'select', ' LIST ', 'Select']) {
      const res = evaluateToolCallPolicy(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_tabs', arguments: { action: allowedAction } },
        }),
        policy
      );
      assert.equal(res.action, 'allow', `Expected browser_tabs action "${allowedAction}" to be allowed`);
    }

    for (const args of [{ action: 'new' }, { action: 'close' }, { action: 'create' }, {}, undefined]) {
      const res = evaluateToolCallPolicy(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser_tabs', ...(args !== undefined ? { arguments: args } : {}) },
        }),
        policy
      );
      assert.equal(res.action, 'block');
      assert.equal(res.rpcErrorCode, -32001);
      assert.match(String(res.reason), /only permits "list" and "select"/);
    }

    // Batch containing mutating browser_tabs action must also be blocked
    const batchRes = evaluateToolCallPolicy(
      JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_tabs', arguments: { action: 'list' } },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser_tabs', arguments: { action: 'close' } },
        },
      ]),
      policy
    );
    assert.equal(batchRes.action, 'block');
    assert.equal(batchRes.rpcErrorCode, -32001);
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
      'file:///C:/Users/user/.local-mcp/token',
      'chrome://settings',
      'https://login.my.bank.com/account',
    ];
    for (const u of blockedUrls) {
      assert.ok(checkUrlPolicy(u, policy), `Expected "${u}" to be blocked`);
    }
    assert.equal(checkUrlPolicy('https://example.com/docs', policy), null);
  });

  it('blocks extended IPv6 private ranges, zone IDs, and embedded IPv4 transition addresses', async () => {
    const privateIpv6Addresses = [
      'fe80::1%eth0',
      '[fe80::1%25eth0]',
      '::1%lo0',
      'fe90::1',
      'febf::1',
      'fec0::1',
      'feff::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'ff02::1',
      '100::1',
      '2001:db8::1',
      '2001:0db8:85a3::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:127.0.0.1',
      '0:0:0:0:0:ffff:7f00:1',
      '::ffff:bad',
      '::ffff:0:127.0.0.1',
      '::ffff:0:7f00:1',
      '::127.0.0.1',
      '::7f00:1',
      '64:ff9b::127.0.0.1',
      '64:ff9b::7f00:1',
      '64:ff9b::1',
      '64:ff9b:1::8.8.8.8',
      '2002:7f00:1::1',
      '2002:0a00:0001::1',
      '2002:c0a8:0101::1',
      '2002:7f00::1',
      '2002::1',
    ];
    for (const addr of privateIpv6Addresses) {
      assert.equal(isPrivateIpv6(addr), true, `Expected isPrivateIpv6("${addr}") to be true`);
      assert.equal(isPrivateIpAddress(addr), true, `Expected isPrivateIpAddress("${addr}") to be true`);
    }

    const publicIpv6Addresses = [
      '2001:4860:4860::8888',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
      '::ffff:808:808',
      '::ffff:0:8.8.8.8',
      '::8.8.8.8',
      '::808:808',
      '64:ff9b::8.8.8.8',
      '64:ff9b::808:808',
      '2002:0808:0808::1',
    ];
    for (const addr of publicIpv6Addresses) {
      assert.equal(isPrivateIpv6(addr), false, `Expected isPrivateIpv6("${addr}") to be false`);
    }

    const policy = { blockInternalUrls: true, blockedDomains: [], allowedDomains: [] };
    for (const u of [
      'http://[fe90::1]/',
      'http://[fec0::1]/',
      'http://[100::1]/',
      'http://[2001:db8::1]/',
      'http://[::ffff:0:127.0.0.1]/',
      'http://[::127.0.0.1]/',
      'http://[64:ff9b::7f00:1]/',
      'http://[64:ff9b:1::8.8.8.8]/',
      'http://[2002:7f00:1::1]/',
    ]) {
      assert.ok(checkUrlPolicy(u, policy), `Expected "${u}" to be blocked`);
    }

    // DNS lookup returning link-local IPv6 with zone ID must be blocked
    const zoneDnsBlock = await checkUrlPolicyAsync('https://zone-rebind.example/', policy, async () => [
      { address: 'fe80::1%eth0', family: 6 },
    ]);
    assert.ok(zoneDnsBlock);
    assert.match(zoneDnsBlock, /DNS SSRF/);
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
      capabilities: { inspect: true, interact: true, eval: true, upload: true },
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

    // Per-Tool Access disabledTools blocks specific tools even when readOnlyMode is false
    const disabledDecision = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'browser_snapshot', arguments: {} },
      }),
      { ...policy, readOnlyMode: false, disabledTools: ['browser_snapshot'] }
    );
    assert.equal(disabledDecision.action, 'block');
    assert.match(String(disabledDecision.reason), /Per-Tool Access/);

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

  it('blocks CSS password/token selector oracles across single and batch tool calls without false positives', () => {
    const policy = {
      readOnlyMode: false,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    };

    const blockedCalls = [
      { name: 'browser_click', arguments: { selector: 'input[type="password"][value^="a"]' } },
      { name: 'browser_hover', arguments: { selector: "input[type='password'][value$='z']" } },
      { name: 'browser_wait_for', arguments: { selector: 'input[autocomplete*="current-password"][value*="s"]' } },
      {
        name: 'browser_extract',
        arguments: { selectors: { probe: 'input[autocomplete*="one-time-code"][value="123456"]' } },
      },
      { name: 'browser_extract', arguments: { waitForSelector: 'input[name="api_token"][value^="sk-"]' } },
      {
        name: 'browser_evaluate',
        arguments: { function: '() => document.querySelector(\'input[type="password"][value^="a"]\') !== null' },
      },
      { name: 'browser_click', arguments: { selector: 'input[type=password][\\76 alue^="p"]' } },
      {
        name: 'browser_batch_steps',
        arguments: {
          steps: [{ tool: 'browser_click', args: { selector: 'input[type="password"][value^="x"]' } }],
        },
      },
      {
        name: 'browser_batch_steps',
        arguments: {
          steps: [{ parallel: [{ tool: 'browser_hover', args: { selector: 'input[name="pin"][value^="4"]' } }] }],
        },
      },
    ];

    for (const params of blockedCalls) {
      const decision = evaluateToolCallPolicy(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
        policy
      );
      assert.equal(decision.action, 'block', `Expected blocked for ${JSON.stringify(params)}`);
      assert.equal(decision.rpcErrorCode, -32001);
      assert.equal(decision.errorCode, POLICY_BLOCKED_SELECTOR_ORACLE);
      assert.ok(decision.remediationHint && decision.remediationHint.length > 0);
    }

    assert.equal(isSelectorOracleBlocked('input[type="text"][value^="hello"]'), false);
    assert.equal(isSelectorOracleBlocked('input[name="shipping"][value="express"]'), false);
    assert.equal(isSelectorOracleBlocked('button[value="submit"]'), false);
    assert.equal(checkSelectorOraclePolicy('browser_click', { selector: 'input[type="text"][value^="ok"]' }), null);
  });

  it('enforces default-closed granular capability scopes and blocks credentialed URLs & internal schemes', () => {
    const defaultPolicy = {
      readOnlyMode: false,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    };

    // eval, storageWrite, upload fail closed by default with POLICY_SCOPE_REQUIRED
    for (const [toolName, scope] of [
      ['browser_evaluate', 'eval'],
      ['browser_run_code_unsafe', 'eval'],
      ['browser_file_upload', 'upload'],
      ['browser_drop', 'upload'],
      ['browser_cookie_set', 'storageWrite'],
    ]) {
      const dec = evaluateToolCallPolicy(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: {} } }),
        defaultPolicy
      );
      assert.equal(dec.action, 'block', `Expected ${toolName} to fail closed by default`);
      assert.equal(dec.errorCode, 'POLICY_SCOPE_REQUIRED');
      assert.match(String(dec.reason), new RegExp(`permission "${scope}" is not enabled`));
      assert.ok(dec.remediationHint);
    }

    // Opt-in eval allows browser_evaluate
    const evalOptIn = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'browser_evaluate', arguments: { function: '() => 1' } },
      }),
      { ...defaultPolicy, capabilities: { eval: true } }
    );
    assert.equal(evalOptIn.action, 'allow');

    // Credentialed URLs and internal schemes blocked even when blockInternalUrls is false
    const relaxedPolicy = { ...defaultPolicy, blockInternalUrls: false };
    assert.match(String(checkUrlPolicy('https://alice:secret@example.com/', relaxedPolicy)), /credentialed URL/i);
    assert.equal(String(checkUrlPolicy('https://alice:secret@example.com/', relaxedPolicy)).includes('secret'), false);
    assert.ok(checkUrlPolicy('https://alice@example.com/', relaxedPolicy));
    assert.ok(checkUrlPolicy('chrome://settings', relaxedPolicy));
    assert.ok(checkUrlPolicy('edge://settings', relaxedPolicy));
    assert.ok(checkUrlPolicy('view-source:https://example.com', relaxedPolicy));
    assert.ok(checkUrlPolicy('about:config', relaxedPolicy));
    assert.equal(checkUrlPolicy('about:blank', relaxedPolicy), null);

    // Blocked across browser_extract and browser_batch_steps too
    const batchInternal = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'browser_batch_steps',
          arguments: { steps: [{ tool: 'browser_navigate', args: { url: 'chrome://settings' } }] },
        },
      }),
      relaxedPolicy
    );
    assert.equal(batchInternal.action, 'block');
    const extractCred = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'browser_extract', arguments: { url: 'https://alice:secret@example.com/' } },
      }),
      relaxedPolicy
    );
    assert.equal(extractCred.action, 'block');
    assert.equal(String(extractCred.reason).includes('secret'), false);

    const uploadBlocked = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'browser_file_upload', arguments: { paths: ['/etc/passwd'] } },
      }),
      { ...defaultPolicy, capabilities: { upload: true }, uploadAllowlistDirs: ['/tmp/allowed-uploads'] }
    );
    assert.equal(uploadBlocked.action, 'block');
    assert.equal(uploadBlocked.errorCode, 'POLICY_UPLOAD_PATH_DENIED');

    const snakeWaitOracle = checkSelectorOraclePolicy('browser_wait_for', {
      wait_for_selector: 'input[type="password"][value^="a"]',
    });
    assert.equal(snakeWaitOracle?.code, 'POLICY_BLOCKED_SELECTOR_ORACLE');
    const bareBatchOracle = checkSelectorOraclePolicy('browser_batch_steps', {
      steps: [{ action: 'click', arguments: { selector: 'input[type="password"][value^="a"]' } }],
    });
    assert.equal(bareBatchOracle?.code, 'POLICY_BLOCKED_SELECTOR_ORACLE');
  });
});
