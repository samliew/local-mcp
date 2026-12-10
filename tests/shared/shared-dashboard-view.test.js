// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';

describe('Shared Dashboard View', () => {
  /** @returns {Parameters<typeof renderSharedDashboardView>[0]} */
  function makeState(dismissed = false) {
    return {
      settings: {
        readOnlyMode: false,
        notifyEnabled: true,
        linkMode: 'oauth',
        dashboardSetupDismissed: dismissed,
      },
      services: [
        {
          id: 'browser',
          name: 'Local Browser',
          enabled: true,
          state: 'running',
          port: 8931,
          routePrefix: '/browser',
          dashboardPath: '/browser',
          trayEnabled: true,
          lastError: null,
        },
        {
          id: 'folder',
          name: 'Local Folder',
          enabled: true,
          state: 'stopped',
          port: null,
          routePrefix: '/folder',
          dashboardPath: '/folder',
          trayEnabled: false,
          lastError: null,
        },
      ],
      tunnel: {
        provider: 'tailscale',
        active: true,
        publicBaseUrl: 'https://demo.ts.net',
        lastError: null,
        details: {},
      },
      linkMode: 'oauth',
      keys: [
        {
          id: 'k1',
          name: 'Default Key',
          fingerprint: 'sha256:abcd',
          maskedKey: 'lmcp_1…',
          active: true,
          createdAt: '2026-01-01T00:00:00Z',
          lastUsedAt: null,
          allowedServices: null,
          allowedScopes: null,
        },
      ],
      pendingOAuth: [],
      oauthClients: [
        {
          clientId: 'c1',
          clientName: 'Claude Desktop',
          redirectUris: ['http://127.0.0.1/cb'],
          createdAt: '2026-01-01T00:00:00Z',
          activeTokens: 2,
        },
      ],
      urls: {
        browser: { oauthUrl: 'https://demo.ts.net/browser/mcp', localUrl: 'http://127.0.0.1:8932/browser/mcp' },
      },
      startup: { supported: true, enabled: false },
      proxy: { paused: false, totalRequests: 42 },
      audit: [],
    };
  }

  it('renders Setup Guide, Overview metrics, Export/Import card, and valid inline scripts', () => {
    const html = renderSharedDashboardView(makeState(false));
    assert.match(html, /^<!doctype html>/i);
    assert.ok(html.includes('lmcp_1…'), 'Expected masked key preview in keyring table');
    assert.ok(html.includes('class="btn danger" data-action="rotate-key"'), 'Expected danger Rotate button');
    assert.ok(!html.includes('Copy JSON'), 'Expected Copy JSON button to be removed from services');
    assert.ok(html.includes('Clear Log'), 'Expected Clear Log button in audit section');

    // Token masking on Connector URL in token linkMode while preserving full URL on copy button
    const tokenState = makeState(false);
    tokenState.linkMode = 'token';
    tokenState.urls = {
      browser: {
        oauthUrl: 'https://demo.ts.net/browser/mcp',
        tokenUrl: 'https://demo.ts.net/browser/mcp/tok_secret_123',
        localUrl: 'http://127.0.0.1:8932/browser/mcp',
      },
    };
    const tokenHtml = renderSharedDashboardView(tokenState);
    assert.ok(
      tokenHtml.includes('value="https://demo.ts.net/browser/mcp/••••••••••••••••"'),
      'Expected token to be masked in Connector URL input'
    );
    assert.ok(
      tokenHtml.includes('data-copy="https://demo.ts.net/browser/mcp/tok_secret_123"'),
      'Expected full unmasked URL on copy button'
    );

    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length >= 2, 'Expected shell and shared-view <script> blocks');
    for (let i = 0; i < scriptMatches.length; i++) {
      assert.doesNotThrow(() => {
        new vm.Script(scriptMatches[i][1], { filename: `shared-dashboard-view.inline.${i}.js` });
      });
    }

    // Setup Guide (#sec-setup) visible when not dismissed
    assert.match(html, /id="sec-setup" class="card setup-card"/);
    assert.match(html, /1\. Tunnel Provider/);
    assert.match(html, /2\. Link Mode &amp; Master Keyring/);
    assert.match(html, /3\. Enable\/Configure Services/);
    assert.match(html, /4\. Connect MCP Client/);
    assert.match(html, /5\. Global Security Defaults/);
    assert.match(html, /id="btn-dismiss-setup"/);
    assert.match(html, /id="btn-reopen-setup"/);
    assert.match(html, /dashboardSetupDismissed/);

    // Overview metrics (#sec-overview)
    assert.match(html, /id="sec-overview"/);
    assert.match(html, /<h2>[\s\S]*?Auth Reverse Proxy[\s\S]*?id="overview-proxy-status"[\s\S]*?ACTIVE[\s\S]*?<\/h2>/);
    assert.match(html, /id="btn-global-pause"/);
    assert.match(html, /id="btn-restart-daemon"/);
    assert.match(html, /data-action="restart-daemon"/);
    assert.match(html, /Total requests: 42/);
    assert.match(html, /<h2>[\s\S]*?Tailscale Funnel[\s\S]*?id="overview-tunnel-status"[\s\S]*?ONLINE[\s\S]*?<\/h2>/);
    assert.match(html, /id="btn-funnel"/);
    assert.match(html, /data-action="toggle-funnel"/);
    assert.match(html, /https:\/\/demo\.ts\.net/);
    assert.match(html, /id="overview-services-count">1 \/ 2</);
    assert.match(html, /id="overview-auth-count">1 \/ 1</);
    assert.ok(
      html.indexOf('id="sec-settings-io"') > html.indexOf('id="sec-shared-audit"'),
      'Export/Import settings section should be at the bottom'
    );

    // Export / Import Settings (#sec-settings-io)
    assert.match(html, /id="sec-settings-io"/);
    assert.match(html, /id="export-include-secrets"/);
    assert.match(html, /id="btn-export-settings"/);
    assert.match(html, /id="import-settings-file"/);
    assert.match(html, /id="settings-io-status"/);
    assert.match(html, /\/api\/settings\/export\?includeSecrets=/);
    assert.match(html, /\/api\/settings\/import/);
    assert.match(html, /64 \* 1024/);
    assert.ok(!html.includes('id="setup-reopen-bar"'), 'Show Setup Guide should be in header topbar-actions');
    assert.match(html, /data-section-id="sec-overview"/);
    assert.match(html, /data-section-id="sec-shared-settings"/);
    assert.match(html, /id="sec-tunnel-link"/);
    assert.ok(!html.includes('id="sec-gateway-controls"'), 'Gateway Controls section should be removed');
    assert.match(html, /lmcpInitCollapsibleSections/);

    // Dismissed state hides #sec-setup
    const dismissedHtml = renderSharedDashboardView(makeState(true));
    assert.match(dismissedHtml, /id="sec-setup" class="card setup-card hidden"/);
  });

  it('renders Browser, Folder, Terminal, and Desktop cards with URLs, Keyring checkboxes, and zero Save buttons', () => {
    const base = makeState(false);
    const html = renderSharedDashboardView({
      ...base,
      services: [
        {
          id: 'browser',
          name: 'Local Browser',
          enabled: true,
          state: 'running',
          port: 4100,
          routePrefix: '/browser',
          dashboardPath: '/browser',
          trayEnabled: true,
        },
        {
          id: 'folder',
          name: 'Local Folder',
          enabled: true,
          state: 'running',
          port: null,
          routePrefix: '/folder',
          dashboardPath: '/folder',
          trayEnabled: true,
        },
        {
          id: 'terminal',
          name: 'Local Terminal',
          enabled: true,
          state: 'running',
          port: null,
          routePrefix: '/terminal',
          dashboardPath: '/terminal',
          trayEnabled: false,
        },
        {
          id: 'desktop',
          name: 'Local Desktop',
          enabled: true,
          state: 'running',
          port: null,
          routePrefix: '/desktop',
          dashboardPath: '/desktop',
          trayEnabled: false,
        },
      ],
      urls: {
        browser: { localUrl: 'http://127.0.0.1:4000/browser/mcp/tok' },
        folder: { localUrl: 'http://127.0.0.1:4000/folder/mcp/tok' },
        terminal: { localUrl: 'http://127.0.0.1:4000/terminal/mcp/tok' },
        desktop: { localUrl: 'http://127.0.0.1:4000/desktop/mcp/tok' },
      },
    });
    for (const id of ['browser', 'folder', 'terminal', 'desktop']) {
      assert.match(html, new RegExp(`data-service-card="${id}"`));
      assert.match(html, new RegExp(`href="/${id}"`));
      assert.match(html, new RegExp(`http://127\\.0\\.0\\.1:4000/${id}/mcp/tok`));
      assert.match(html, new RegExp(`class="new-key-svc w-auto" value="${id}"`));
    }
    assert.equal(/>Save Tunnel</i.test(html), false);
    assert.match(html, /id="sec-shared-settings"/);
    assert.match(html, /id="sec-shared-providers"/);
    assert.match(html, /id="local-runners-grid"/);
    assert.match(html, /id="cloud-providers-grid"/);
    assert.match(html, /id="btn-probe-agent"/);
    assert.match(html, /id="btn-test-agent"/);
    assert.match(html, /data-select-model/);
    assert.match(html, /data-cloud-model/);
    assert.match(html, /data-toggle-provider/);
    assert.match(html, /data-secret-provider=/);
    assert.match(html, /activeEl\.type !== 'checkbox'/);
    assert.match(html, /item\.enabled = enabled;\s*\}\s*renderSharedProviderGrids\(\);/);
    assert.match(html, /id="set-startup"/);
    assert.match(html, /id="set-shared-notify"/);
    assert.match(html, /id="set-shared-tray"/);
    assert.match(html, /id="set-shared-auto-open"/);
    assert.match(html, /id="set-shared-retention"/);
    assert.doesNotMatch(html, /id="btn-startup"/);
    assert.doesNotMatch(html, /id="btn-global-notify"/);
  });
});
