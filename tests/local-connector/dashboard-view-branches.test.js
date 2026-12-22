// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderConnectorDashboardView } from '../../src/local-connector/dashboard-view.js';

/**
 * Minimal ServiceHealthStatus helper for Local Connector dashboard view tests.
 *
 * @param {Record<string, unknown>} [overrides]
 */
function makeConnSvc(overrides = {}) {
  return /** @type {any} */ ({
    id: 'connector',
    name: 'Local Connector',
    enabled: true,
    state: 'running',
    toolCount: 18,
    ...overrides,
  });
}

describe('LocalConnector dashboard-view branch coverage', () => {
  it('renders empty connections state and paused/disabled service status states', () => {
    const emptyHtml = renderConnectorDashboardView({
      services: [makeConnSvc()],
      readOnly: false,
      connections: [],
    });
    assert.ok(emptyHtml.includes('No connections configured yet.'));

    const pausedHtml = renderConnectorDashboardView({
      services: [makeConnSvc({ enabled: false, state: 'stopped' })],
      readOnly: true,
      globalReadOnly: true,
      proxy: { paused: true },
      connections: [],
    });
    assert.ok(pausedHtml.includes('STOPPED') || pausedHtml.includes('DISABLED'));
  });

  it('renders all connection kinds, auth states, health pills, OAuth buttons, and action counts', () => {
    const html = renderConnectorDashboardView({
      services: [makeConnSvc()],
      readOnly: false,
      connections: [
        {
          id: 'wh-set',
          name: 'Slack Hook',
          kind: 'webhook',
          presetId: 'slack',
          enabled: true,
          webhookUrlMasked: 'https://hooks.slack.com/***',
          health: { lastTestOk: true },
        },
        {
          id: 'wh-unset',
          name: 'Empty Hook',
          kind: 'webhook',
          enabled: false,
          health: { lastTestOk: false, lastError: 'HTTP 404' },
        },
        {
          id: 'oa-connected',
          name: 'OAuth Connected',
          kind: 'rest',
          baseUrl: 'https://api.example.com',
          auth: { type: 'oauth2', oauth2: { grant: 'authorization_code' } },
          oauthConnected: true,
          readOnly: true,
          requireApproval: 'always',
          actions: [{ id: 'a1' }, { id: 'a2' }],
          health: {},
        },
        {
          id: 'oa-ready',
          name: 'OAuth Ready',
          kind: 'rest',
          baseUrl: 'https://api2.example.com',
          auth: { type: 'oauth2', oauth2: { grant: 'authorization_code' } },
          secretsConfigured: { clientSecret: true },
          oauthConnected: false,
        },
        {
          id: 'oa-cc',
          name: 'OAuth Client Creds',
          kind: 'rest',
          baseUrl: 'https://api3.example.com',
          auth: { type: 'oauth2', oauth2: { grant: 'client_credentials' } },
        },
        {
          id: 'key-set',
          name: 'API Key Set',
          kind: 'graphql',
          baseUrl: 'https://gql.example.com',
          auth: { type: 'apiKey' },
          secretsConfigured: { apiKey: true },
          health: { lastTestOk: false },
        },
        {
          id: 'key-missing',
          name: 'API Key Missing',
          kind: 'rest',
          baseUrl: 'https://missing.example.com',
          auth: { type: 'bearer' },
        },
        {
          id: 'open-api',
          auth: { type: 'none' },
        },
      ],
      telemetry: { totalRequests: 10 },
      urls: { sharedLocalMcp: 'http://127.0.0.1:8932/mcp', openApiUrl: 'http://127.0.0.1:8932/connector/openapi.json' },
    });

    assert.ok(html.includes('webhook (https://hooks.slack.com/***)'));
    assert.ok(html.includes('webhook (not set)'));
    assert.ok(html.includes('oauth2 (connected)'));
    assert.ok(html.includes('oauth2 (ready)'));
    assert.ok(html.includes('oauth2 (no client secret)'));
    assert.ok(html.includes('apiKey (configured)'));
    assert.ok(html.includes('bearer (missing secret)'));
    assert.ok(html.includes('Healthy'));
    assert.ok(html.includes('Failing'));
    assert.ok(html.includes('Untested'));
    assert.ok(html.includes('Disconnect'));
    assert.ok(html.includes('Connect'));
    assert.ok(html.includes('2 act'));
    assert.ok(html.includes('Disabled'));
  });
});
