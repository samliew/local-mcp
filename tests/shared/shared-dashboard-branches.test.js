// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';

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
