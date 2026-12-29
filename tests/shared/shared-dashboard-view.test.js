// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { expandDashboardClientBundles } from '../helpers/dom-harness.js';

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
    const html = expandDashboardClientBundles(renderSharedDashboardView(makeState(false)));
    assert.match(html, /^<!doctype html>/i);
    assert.ok(html.includes('lmcp_1…'), 'Expected masked key preview in keyring table');
    assert.ok(html.includes('class="btn danger" data-action="rotate-key"'), 'Expected danger Rotate button');
    assert.ok(!html.includes('Copy JSON'), 'Expected Copy JSON button to be removed from services');
    assert.ok(html.includes('Clear Log'), 'Expected Clear Log button in audit section');

    // Token masking on Shared Connector URL in token linkMode while preserving full URL on copy button
    const tokenState = makeState(false);
    tokenState.linkMode = 'token';
    tokenState.urls = {
      sharedPublicMcp: 'https://demo.ts.net/mcp/tok_secret_123',
      sharedPublicSse: 'https://demo.ts.net/sse/tok_secret_123',
      sharedLocalMcp: 'http://127.0.0.1:8932/mcp/tok_secret_123',
    };
    const tokenHtml = renderSharedDashboardView(tokenState);
    assert.ok(
      tokenHtml.includes('https://demo.ts.net/mcp/••••••••••••••••'),
      'Expected token to be masked in Shared Connector URL'
    );
    assert.ok(
      tokenHtml.includes('id="sec-shared-connector"'),
      'Expected Shared Connector section to remain on Shared Dashboard'
    );

    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length >= 2, 'Expected shell and shared-view <script> blocks');
    for (let i = 0; i < scriptMatches.length; i++) {
      assert.doesNotThrow(() => {
        new vm.Script(scriptMatches[i][1], { filename: `shared-dashboard-view.inline.${i}.js` });
      });
    }

    // Setup Guide (#sec-setup) visible when not dismissed (6 steps, conservative autoDone)
    assert.match(html, /id="sec-setup" class="card setup-card" data-setup-page="shared"/);
    assert.match(html, /id="setup-progress"[^>]*>2 \/ 6</);
    const freshState = makeState(false);
    freshState.tunnel = { provider: 'tailscale', active: false, publicBaseUrl: null, lastError: null, details: {} };
    freshState.oauthClients = [];
    freshState.proxy = { paused: false, totalRequests: 0 };
    const freshHtml = renderSharedDashboardView(freshState);
    assert.match(freshHtml, /id="setup-progress"[^>]*>0 \/ 6</);
    assert.match(html, /1\. Tunnel Provider/);
    assert.match(html, /2\. Link Mode &amp; Master Keyring/);
    assert.match(html, /3\. Enable &amp; Configure Services/);
    assert.match(html, /4\. Connect AI Services/);
    assert.match(html, /5\. AI Providers/);
    assert.match(html, /6\. Global Security Defaults/);
    assert.match(html, /id="btn-dismiss-setup"/);
    assert.match(html, /id="btn-reopen-setup"/);
    assert.doesNotMatch(html, /id="btn-reopen-setup"[^>]*\bhidden\b/);
    assert.match(html, /<div id="sec-shared-connector" class="card section">/);
    assert.match(html, /dashboardSetupDismissedPages/);

    // Overview metrics (#sec-overview)
    assert.match(html, /id="sec-overview"/);
    assert.match(html, /<h2>[\s\S]*?Access Gateway[\s\S]*?id="overview-proxy-status"[\s\S]*?ACTIVE[\s\S]*?<\/h2>/);
    assert.match(html, /id="btn-global-pause"/);
    assert.match(html, /id="btn-restart-daemon"/);
    assert.match(html, /data-action="restart-daemon"/);
    assert.match(html, /Total requests: 42/);
    assert.match(html, /<h2>[\s\S]*?Tailscale Funnel[\s\S]*?id="overview-tunnel-status"[\s\S]*?ONLINE[\s\S]*?<\/h2>/);
    assert.match(html, /id="btn-funnel"/);
    assert.match(html, /data-action="toggle-funnel"/);
    assert.match(html, /https:\/\/demo\.ts\.net/);
    assert.match(html, /<h2>Master Controls<\/h2>/);
    assert.ok(
      html.indexOf('<h2>Master Controls</h2>') < html.indexOf('<h2>Active Services</h2>'),
      'Master Controls card should appear before Active Services'
    );
    assert.ok(
      html.indexOf('id="btn-restart-daemon"') > html.indexOf('<h2>Master Controls</h2>'),
      'Restart Local MCP button should be inside Master Controls'
    );
    assert.ok(
      html.indexOf('id="btn-run-self-repair"') > html.indexOf('<h2>Master Controls</h2>'),
      'Run Self-Repair button should be inside Master Controls'
    );
    assert.match(html, /id="overview-services-count">1 \/ 2</);
    assert.doesNotMatch(html, /Keyring Keys \/ OAuth Clients/);
    assert.doesNotMatch(html, /id="overview-auth-count"/);
    assert.doesNotMatch(html, /<h2>Extra Tools<\/h2>/);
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
    assert.match(html, /5 \* 1024 \* 1024/);
    assert.ok(!html.includes('id="setup-reopen-bar"'), 'Show Setup Guide should be in header topbar-actions');
    assert.match(html, /data-section-id="sec-overview"/);
    assert.match(html, /data-section-id="sec-shared-settings"/);
    assert.match(html, /id="sec-tunnel-link"/);
    assert.ok(!html.includes('id="sec-gateway-controls"'), 'Gateway Controls section should be removed');
    assert.match(html, /lmcpInitCollapsibleSections/);

    // Dismissed state hides #sec-setup (per-page isolation)
    const dismissedHtml = renderSharedDashboardView(makeState(true));
    assert.match(dismissedHtml, /id="sec-setup" class="card setup-card hidden"/);
    const otherPageDismissed = makeState(false);
    otherPageDismissed.settings = {
      ...otherPageDismissed.settings,
      dashboardSetupDismissedPages: { browser: true },
    };
    const stillVisibleHtml = renderSharedDashboardView(otherPageDismissed);
    assert.match(stillVisibleHtml, /id="sec-setup" class="card setup-card" data-setup-page="shared"/);
  });

  it('renders Browser, Folder, Terminal, and Desktop cards with URLs, Keyring checkboxes, and zero Save buttons', () => {
    const base = makeState(false);
    const html = expandDashboardClientBundles(
      renderSharedDashboardView({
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
      })
    );
    for (const id of ['browser', 'folder', 'terminal', 'desktop']) {
      assert.match(html, new RegExp(`data-service-card="${id}"`));
      assert.match(html, new RegExp(`href="/${id}"`));
      assert.doesNotMatch(html, new RegExp(`/${id}/mcp`));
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

    // Nav label renamed to Local MCP Dashboard
    assert.ok(html.includes('Local MCP Dashboard'));
    assert.ok(!html.includes('Local MCP (Shared)'));

    // Service telemetry rendered without Endpoint/Connector URL
    assert.match(html, /data-service-telemetry="browser"[^>]*>Total Requests: 0 • Active Sessions: 0</);

    // Connection section placed before OAuth Clients and Master Keyring,
    // with Tunnel & Auth (#sec-tunnel-link) at the start of Connection
    const connectorIdx = html.indexOf('id="sec-shared-connector"');
    const tunnelIdx = html.indexOf('id="sec-tunnel-link"');
    const publicMcpIdx = html.indexOf('id="shared-url-public"');
    const oauthIdx = html.indexOf('id="sec-oauth-clients"');
    const keyringIdx = html.indexOf('id="sec-keyring"');
    assert.ok(keyringIdx !== -1 && connectorIdx !== -1 && tunnelIdx !== -1 && publicMcpIdx !== -1 && oauthIdx !== -1);
    assert.ok(connectorIdx < tunnelIdx && tunnelIdx < publicMcpIdx && publicMcpIdx < oauthIdx && oauthIdx < keyringIdx);
    assert.ok(
      !html.includes('Tunnel inactive (local-only) —'),
      'Public MCP should not include Configure Tunnel text link'
    );

    // OAuth Clients table shows Last Used column
    assert.match(html, /<th\b[^>]*>Last Used<\/th>/);
    const oauthWithLastUsed = expandDashboardClientBundles(
      renderSharedDashboardView({
        ...base,
        oauthClients: [
          {
            clientId: 'lmcp_client_used',
            clientName: 'Claude Desktop',
            redirectUris: ['https://claude.ai/cb'],
            createdAt: '2026-01-01T00:00:00.000Z',
            lastUsedAt: '2026-02-03T14:25:00.000Z',
            activeTokens: 1,
          },
          {
            clientId: 'lmcp_client_unused',
            clientName: 'Unused Client',
            redirectUris: ['https://claude.ai/cb'],
            createdAt: '2026-01-01T00:00:00.000Z',
            lastUsedAt: null,
            activeTokens: 0,
          },
        ],
      })
    );
    assert.match(oauthWithLastUsed, /2026-02-03 14:25/);
    assert.match(oauthWithLastUsed, />Never</);
    assert.match(oauthWithLastUsed, /id="oauth-clients-count">2</);
    assert.match(oauthWithLastUsed, /function renderOAuthClients\(/);

    // Styled modal helpers & replaced native dialogs
    assert.match(html, /window\.lmcpConfirm\s*=/);
    assert.match(html, /window\.lmcpPrompt\s*=/);
    assert.match(html, /title:\s*'Rotate Master Key'/);
    assert.match(html, /checkboxLabel:\s*'Also revoke existing OAuth 2\.1 tokens during key rotation'/);
    assert.match(html, /title:\s*'Delete Key from Keyring'/);
    assert.doesNotMatch(html, /\bwindow\.(confirm|prompt|alert)\s*\(/);
  });
});

describe('Shared dashboard view branch coverage', () => {
  it('renders webhook targets, tunnel health states, multiple keys, and OAuth clients', () => {
    const html1 = renderSharedDashboardView(
      /** @type {any} */ ({
        settings: {
          readOnlyMode: true,
          notifyEnabled: false,
          trayEnabled: false,
          autoOpenDashboard: true,
          dashboardLanEnabled: true,
          dashboardLanAllowlist: '192.168.1.0/24',
          auditRetentionDays: 30,
          cloudflareHostname: 'mcp.example.com',
          tunnelSecrets: { cloudflareTokenConfigured: true },
          webhooks: {
            enabled: true,
            events: ['approval_requested', 'tunnel_failed'],
            targets: [
              { id: 'w-tg', type: 'telegram', url: '', chatId: '98765', secretConfigured: true },
              { id: 'w-sl', type: 'slack', url: 'https://hooks.slack.com/services/T/B/X', secretConfigured: false },
            ],
          },
          dashboardCollapsedSections: { 'sec-audit': true },
        },
        services: [
          {
            id: 'browser',
            name: 'Local Browser',
            enabled: true,
            state: 'running',
            dashboardPath: '/browser',
            trayEnabled: true,
            totalRequests: 14,
            activeSessions: 2,
          },
          {
            id: 'folder',
            name: 'Local Folder',
            enabled: false,
            state: 'stopped',
            dashboardPath: '/folder',
            trayEnabled: false,
          },
        ],
        tunnel: {
          provider: 'cloudflare-quick',
          active: false,
          lastError: 'DNS timeout',
          details: { health: { state: 'FAILED' } },
        },
        linkMode: 'token',
        keys: [
          { id: 'k1', name: 'Default Master Key', active: true, maskedKey: 'lmcp_***1', allowedServices: null },
          { id: 'k2', name: 'CI Key', active: false, fingerprint: 'fp_2', allowedServices: ['browser', 'folder'] },
        ],
        pendingOAuth: [],
        oauthClients: [
          {
            clientId: 'client-1',
            clientName: 'Claude Desktop',
            activeTokens: 2,
            lastUsedAt: '2026-12-20T00:00:00Z',
          },
        ],
        dashboardLanUrls: ['http://192.168.1.10:8933'],
        startup: { supported: true, enabled: true },
        proxy: { paused: true, totalRequests: 42 },
      })
    );

    assert.ok(html1.includes('chat:98765'));
    assert.ok(html1.includes('https://hooks.slack.com/services/T/B/X'));
    assert.ok(html1.includes('Claude Desktop'));
    assert.ok(html1.includes('Set Active'));
    assert.ok(html1.includes('OFFLINE'));

    const html2 = renderSharedDashboardView(
      /** @type {any} */ ({
        settings: {},
        services: [],
        tunnel: {
          provider: 'none',
          active: false,
          details: { health: { state: 'HEALTHY' } },
        },
        linkMode: 'oauth',
        keys: [],
        pendingOAuth: [],
        oauthClients: [],
      })
    );
    assert.ok(html2.includes('LOCAL-ONLY'));

    const html3 = renderSharedDashboardView(
      /** @type {any} */ ({
        settings: {},
        services: [],
        tunnel: {
          provider: 'tailscale',
          active: true,
          publicBaseUrl: 'https://host.ts.net',
          details: { health: { state: 'DEGRADED' } },
        },
        linkMode: 'oauth',
        keys: [],
        pendingOAuth: [],
        oauthClients: [],
      })
    );
    assert.ok(html3.includes('ONLINE'));
  });
});

describe('Shared dashboard loopback gating, maintenance flag, and backup modal a11y', () => {
  it('hides Tray toggle when isLoopback is false even if isSameMachine is true, and renders backup modal alert box', () => {
    const html = renderSharedDashboardView(
      /** @type {any} */ ({
        navItems: [{ id: 'shared', label: 'Shared', href: '/' }],
        services: [
          {
            id: 'folder',
            name: 'Local Folder',
            enabled: true,
            trayEnabled: true,
            readOnly: false,
            elevated: false,
            supportsElevation: true,
            totalRequests: 1,
            activeSessions: 0,
          },
        ],
        settings: {},
        tunnel: { active: false },
        keys: [],
        oauthClients: [],
        isSameMachine: true,
        isLoopback: false,
        canRunMaintenance: false,
        isWindows: true,
      })
    );
    assert.equal(
      /<button[^>]*data-action="toggle-tray"/.test(html),
      false,
      'Tray toggle must be hidden when isLoopback is false'
    );
    assert.equal(
      html.includes('id="shared-backup-error"'),
      true,
      'Backup modal must include inline role=alert error box'
    );
    assert.equal(html.includes('"canRunMaintenance":false'), true, 'canRunMaintenance=false must propagate to shell');
  });
});
