// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  NON_GRANTABLE_BROWSER_TOOLS,
  buildBrowserScopeKey,
  evaluateToolCallPolicy,
  extractToolCallItems,
} from '../../src/local-browser/policy-engine.js';
import { buildUpstreamHeaders } from '../../src/local-browser/browser-proxy.js';
import { isBlockedHotkey } from '../../src/local-desktop/input-adapter.js';
import { createDesktopInputTools } from '../../src/local-desktop/input-tools.js';
import { createDesktopTools } from '../../src/local-desktop/tools.js';
import { decide } from '../../src/local-connector/policy.js';
import { isPrivateLanIp } from '../../src/shared/dashboard-server.js';
import { LocalTerminalService } from '../../src/local-terminal/service.js';

describe('Wave 1 audit remediation regressions', () => {
  it('SH-17: isPrivateLanIp matches IPv6 ULA (fc00::/7) and link-local (fe80::/10) without over-matching', () => {
    assert.equal(isPrivateLanIp('fc00::1'), true);
    assert.equal(isPrivateLanIp('fd12:3456:789a::1'), true);
    assert.equal(isPrivateLanIp('fe80::1'), true);
    assert.equal(isPrivateLanIp('febf::1'), true);
    assert.equal(isPrivateLanIp('fec0::1'), false);
    assert.equal(isPrivateLanIp('ff02::1'), false);
    assert.equal(isPrivateLanIp('2001:4860:4860::8888'), false);
  });

  it('SC-01 / SC-31: browser approval policy uses per-item scope keys, non-grantable set, and strips Authorization', () => {
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_evaluate'), true);
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_run_code'), true);
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_file_upload'), true);
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_install'), true);
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_close'), true);

    assert.equal(
      buildBrowserScopeKey('browser_navigate', { url: 'https://Example.COM/login?token=1' }),
      'browser:browser_navigate@example.com'
    );
    assert.equal(buildBrowserScopeKey('browser_evaluate', { expression: '1+1' }), 'browser:browser_evaluate');

    const items = extractToolCallItems(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'browser_navigate', arguments: { url: 'https://example.com' } },
      })
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].toolName, 'browser_navigate');
    assert.equal(items[0].args?.url, 'https://example.com');

    const basePolicy = {
      readOnlyMode: false,
      blockInternalUrls: true,
      blockedDomains: /** @type {string[]} */ ([]),
      allowedDomains: /** @type {string[]} */ ([]),
      approvalEnabled: true,
      approvalTools: /** @type {string[]} */ ([]),
    };
    const disabledRes = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'Browser_Evaluate', arguments: {} },
      }),
      { ...basePolicy, disabledTools: ['browser_evaluate'] }
    );
    assert.equal(disabledRes.action, 'block');
    const approvalRes = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'Browser_Click', arguments: {} },
      }),
      { ...basePolicy, approvalTools: ['browser_click'] }
    );
    assert.equal(approvalRes.action, 'require_approval');

    const upstream = buildUpstreamHeaders(
      {
        authorization: 'Bearer secret-master-key',
        'content-type': 'application/json',
        accept: 'application/json',
      },
      9999,
      12,
      'sess-1'
    );
    assert.equal('authorization' in upstream, false);
    assert.equal(upstream['mcp-session-id'], 'sess-1');
  });

  it('SC-07 / SC-08: desktop hotkey blocklist is order-independent and input/window tools fail closed without approval queue', async () => {
    assert.equal(isBlockedHotkey(['alt', 'ctrl'], 'delete'), true);
    assert.equal(isBlockedHotkey(['ctrl', 'alt'], 'del'), true);
    assert.equal(isBlockedHotkey(['win'], 'l'), true);
    assert.equal(isBlockedHotkey(['l'], 'meta'), true);
    assert.equal(isBlockedHotkey(['ctrl'], 'c'), false);

    const inputTools = createDesktopInputTools({
      getAdapter: () =>
        /** @type {any} */ ({
          isElevated: false,
          mouse: async () => ({ ok: true }),
          keyboard: async () => ({ ok: true }),
        }),
    });
    const mouseTool = inputTools.find((t) => t.name === 'desktop_mouse');
    assert.ok(mouseTool);
    await assert.rejects(
      () =>
        mouseTool.handler(
          { action: 'click', x: 10, y: 10 },
          /** @type {any} */ ({
            getDesktopSecurity: () => ({ readOnly: false, allowDesktopInput: true }),
          })
        ),
      /approval queue is unavailable/i
    );

    const desktopTools = createDesktopTools({
      window: {
        list: async () => ({ supported: true, windows: [] }),
        focus: async () => ({ focused: true }),
        resize: async () => ({ resized: true }),
      },
    });
    const focusTool = desktopTools.find((t) => t.name === 'window_focus');
    assert.ok(focusTool);
    await assert.rejects(
      () =>
        focusTool.handler(
          { id: '1' },
          /** @type {any} */ ({
            getDesktopSecurity: () => ({ readOnly: false, allowWindowControl: true }),
          })
        ),
      /approval queue is unavailable/i
    );
  });

  it('SC-11: terminal_kill is blocked in Read-Only mode', async () => {
    const svc = new LocalTerminalService({ approvalRequired: false });
    svc.readOnly = true;
    await assert.rejects(
      () => svc.callTool('terminal_kill', { sessionId: 's1' }, { scopes: ['terminal:write'] }),
      /Read-Only/i
    );
    await svc.stop();
  });

  it('SE-01: REST POST with a query field is not classified as read-only GraphQL unless connection/content-type is GraphQL', () => {
    const restConn = /** @type {any} */ ({
      id: 'rest-api',
      name: 'REST API',
      kind: 'rest',
      enabled: true,
      baseUrl: 'https://api.example.com',
      allowedMethods: ['GET', 'POST'],
      writePolicy: 'deny',
    });
    const res = decide({
      conn: restConn,
      method: 'POST',
      path: '/items',
      body: { query: 'query { viewer { id } }' },
      contentType: 'application/json',
      globalReadOnly: true,
      serviceReadOnly: false,
    });
    assert.equal(res.allowed, false);
    assert.equal(res.isWrite, true);

    const gqlConn = /** @type {any} */ ({
      ...restConn,
      id: 'gql-api',
      kind: 'graphql',
    });
    const extraKeyRes = decide({
      conn: gqlConn,
      method: 'POST',
      path: '/graphql',
      body: { query: 'query { viewer { id } }', evilExtra: true },
      contentType: 'application/json',
      globalReadOnly: true,
      serviceReadOnly: false,
    });
    assert.equal(extraKeyRes.allowed, false);
    assert.equal(extraKeyRes.isWrite, true);

    const validGqlRes = decide({
      conn: gqlConn,
      method: 'POST',
      path: '/graphql',
      body: { query: 'query { viewer { id } }', variables: {} },
      contentType: 'application/json',
      globalReadOnly: true,
      serviceReadOnly: false,
    });
    assert.equal(validGqlRes.allowed, true);
    assert.equal(validGqlRes.isWrite, false);
  });
});
