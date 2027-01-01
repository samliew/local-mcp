// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { callTool, createSettingsStub, startMockConnectorServer } from './_connector-tools-helper.js';

describe('Local Connector MCP tools & service (policy & OAuth)', () => {
  /** @type {Awaited<ReturnType<typeof startMockConnectorServer>>} */
  let mockServer;

  before(async () => {
    mockServer = await startMockConnectorServer();
  });

  after(async () => {
    await mockServer.close();
  });

  it('covers policy edge cases, GraphQL Read-Only blocks, pagination caps, OAuth guards, and MCP App panel tools', async () => {
    const settingsStore = createSettingsStub();

    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/big')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ nextCursor: 'c2', data: 'x'.repeat(2500) }));
        return;
      }
      if (req.url?.startsWith('/loop')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ nextCursor: 'same-cursor', items: [1] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

    let globalReadOnly = false;
    const svc = new LocalConnectorService({
      enabled: true,
      settingsStore: /** @type {any} */ (settingsStore),
      isGlobalReadOnly: () => globalReadOnly,
      getBlockedLocalPorts: () => [8931, 8932, 8933, 4430],
    });
    await svc.start();

    try {
      const store = svc.getConnectionStore();
      await store.upsert({
        id: 'edge-api',
        name: 'Edge API',
        kind: 'rest',
        baseUrl: `http://127.0.0.1:${port}`,
        allowPrivate: true,
        auth: { type: 'bearer' },
        readOnly: true,
        pathAllowlist: ['/ok/**', '/big*', '/loop*', '/graphql'],
        rateLimitPerMin: 2,
        requireApproval: 'writes',
        actions: [
          {
            id: 'need-param',
            name: 'Need Param',
            method: 'GET',
            pathTemplate: '/ok/{itemId}',
          },
        ],
      });
      await store.setSecrets('edge-api', { apiKey: 'edge-secret-value-123456' });

      await store.upsert({
        id: 'edge-disabled',
        name: 'Edge Disabled',
        kind: 'rest',
        baseUrl: `http://127.0.0.1:${port}`,
        allowPrivate: true,
        enabled: false,
      });

      await store.upsert({
        id: 'edge-wh',
        name: 'Edge Webhook',
        kind: 'webhook',
      });

      // Disabled connection rejected
      const disRes = await callTool(svc, 'connection_call_api', {
        connection_id: 'edge-disabled',
        method: 'GET',
        path: '/ok/1',
      });
      assert.equal(disRes.res.isError, true);

      // Webhook connection rejected on connection_call_api
      const whApiRes = await callTool(svc, 'connection_call_api', {
        connection_id: 'edge-wh',
        method: 'GET',
        path: '/ok/1',
      });
      assert.equal(whApiRes.res.isError, true);

      // Write outside pathAllowlist on a readOnly connection is rejected
      const allowRes = await callTool(svc, 'connection_call_api', {
        connection_id: 'edge-api',
        method: 'POST',
        path: '/forbidden',
        body: { x: 1 },
      });
      assert.equal(allowRes.res.isError, true);

      // Path traversal rejected
      const travRes = await callTool(svc, 'connection_call_api', {
        connection_id: 'edge-api',
        method: 'GET',
        path: '/../etc/passwd',
      });
      assert.equal(travRes.res.isError, true);

      // Write matching pathAllowlist bypasses connection readOnly & approval (consumes token 1 of 2)
      const allowOk = await callTool(svc, 'connection_call_api', {
        connection_id: 'edge-api',
        method: 'POST',
        path: '/ok/allowed',
        body: { x: 1 },
      });
      assert.equal(allowOk.res.isError, false);

      // Read-Only blocks write & GraphQL mutation & malformed GraphQL
      globalReadOnly = true;
      const roWrite = await callTool(svc, 'connection_call_api', {
        connection_id: 'edge-api',
        method: 'POST',
        path: '/ok/create',
        body: { a: 1 },
      });
      assert.equal(roWrite.res.isError, true);

      const roGqlMut = await callTool(svc, 'connection_graphql', {
        connection_id: 'edge-api',
        query: 'mutation { updateThing { id } }',
      });
      assert.equal(roGqlMut.res.isError, true);

      const badGql = await callTool(svc, 'connection_graphql', {
        connection_id: 'edge-api',
        query: 'not valid graphql {{{',
      });
      assert.equal(badGql.res.isError, true);
      globalReadOnly = false;

      // Saved action missing required path param & unknown actionId
      const missParam = await callTool(svc, 'connection_action_run', {
        connection_id: 'edge-api',
        action_id: 'need-param',
        params: {},
      });
      assert.equal(missParam.res.isError, true);

      const unkAction = await callTool(svc, 'connection_action_run', {
        connection_id: 'edge-api',
        action_id: 'does-not-exist',
      });
      assert.equal(unkAction.res.isError, true);

      // OAuth status & start on non-OAuth connection
      const nonOauthStatus = await callTool(svc, 'connection_oauth_status', { connection_id: 'edge-api' });
      assert.equal(nonOauthStatus.res.isError, false);
      const nonOauthStart = await callTool(svc, 'connection_oauth_start', { connection_id: 'edge-api' });
      assert.equal(nonOauthStart.res.isError, true);

      // Pagination maxTotalBytes truncation + repeating cursor guard
      const bigPag = await callTool(svc, 'connection_paginate', {
        connection_id: 'edge-api',
        path: '/big',
        next_mode: 'json_cursor',
        cursor_field: 'nextCursor',
        cursor_param: 'cursor',
        max_pages: 5,
        max_total_bytes: 2048,
      });
      assert.equal(bigPag.res.isError, false);
      assert.equal(/** @type {any} */ (bigPag.parsed)?.truncated, true);

      // Rate limit exceeded (rateLimitPerMin: 2)
      const rlRes = await callTool(svc, 'connection_call_api', {
        connection_id: 'edge-api',
        method: 'GET',
        path: '/ok/rate',
      });
      assert.equal(rlRes.res.isError, true);

      // MCP App panel tools return redacted state with zero secret leakage
      const panelOpen = await callTool(svc, 'connector_open_panel', { tab: 'safety' });
      assert.equal(panelOpen.res.isError, false);
      assert.equal(/** @type {any} */ (panelOpen.parsed)?.activeTab, 'safety');
      assert.equal(JSON.stringify(panelOpen).includes('edge-secret-value-123456'), false);

      const panelState = await callTool(svc, 'connector_app_get_state', {});
      assert.equal(panelState.res.isError, false);
      assert.equal(Array.isArray(/** @type {any} */ (panelState.parsed)?.connections), true);
      assert.equal(JSON.stringify(panelState).includes('edge-secret-value-123456'), false);
    } finally {
      await svc.stop();
      await new Promise((r) => server.close(r));
    }
  });
});
