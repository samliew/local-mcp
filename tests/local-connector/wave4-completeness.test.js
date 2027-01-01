// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseOpenApiOperations } from '../../src/local-connector/openapi-ws-tools.js';
import { projectResponse } from '../../src/local-connector/http-client.js';

describe('local-connector wave4 completeness', () => {
  it('parses YAML OpenAPI specs with operationId, params, and requestBody', async () => {
    const yamlSpec = `
openapi: "3.0.3"
info:
  title: Sample YAML API
  version: "1.2.3"
paths:
  /items/{id}:
    get:
      operationId: getItem
      summary: Fetch one item
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
        - name: verbose
          in: query
          schema:
            type: boolean
    post:
      summary: Update item
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                name:
                  type: string
`;
    const parsed = await parseOpenApiOperations({ spec: yamlSpec });
    assert.equal(parsed.title, 'Sample YAML API');
    assert.equal(parsed.version, '1.2.3');
    assert.equal(parsed.actions.length, 2);
    assert.equal(parsed.actions[0].id, 'getItem');
    assert.equal(parsed.actions[0].method, 'GET');
    assert.ok(parsed.actions[0].pathParams);
    assert.ok(parsed.actions[0].queryParams);
    assert.equal(parsed.actions[1].method, 'POST');
    assert.ok(parsed.actions[1].requestBodySchema);
  });

  it('rejects non-object YAML OpenAPI documents', async () => {
    await assert.rejects(
      () => parseOpenApiOperations({ spec: '- just\n- a\n- list\n' }),
      /must parse to a JSON or YAML object/
    );
  });

  it('projects wildcard array paths like items.*.id and items.*.meta.name with maxItems cap', () => {
    const payload = {
      total: 3,
      items: [
        { id: 'a', secret: 'nope', meta: { name: 'Alpha', extra: 1 } },
        { id: 'b', secret: 'nope2', meta: { name: 'Beta', extra: 2 } },
        { id: 'c', secret: 'nope3', meta: { name: 'Gamma', extra: 3 } },
      ],
    };

    const projected = projectResponse(payload, ['total', 'items.*.id', 'items.*.meta.name'], 2);
    assert.deepEqual(projected, {
      total: 3,
      items: [
        { id: 'a', meta: { name: 'Alpha' } },
        { id: 'b', meta: { name: 'Beta' } },
      ],
    });
  });

  it('rejects forbidden prototype keys in wildcard projection paths', () => {
    assert.throws(() => projectResponse({ items: [{}] }, ['items.*.__proto__']), /Forbidden projection path segment/);
  });

  it('supports OpenAPI pathPrefix/tag/methods filters and resolves servers[0].url', async () => {
    const yamlSpec = `
openapi: "3.0.3"
info:
  title: Filtered API
  version: "2.0.0"
servers:
  - url: https://api.example.test/v2
paths:
  /v2/users:
    get:
      operationId: listUsers
      tags: [Users]
    post:
      operationId: createUser
      tags: [Users]
  /v2/admin/audit:
    get:
      operationId: listAudit
      tags: [Admin]
`;
    const parsed = await parseOpenApiOperations({
      spec: yamlSpec,
      pathPrefix: '/v2/users',
      tag: 'users',
      methods: ['GET'],
    });
    assert.equal(parsed.baseUrl, 'https://api.example.test/v2');
    assert.equal(parsed.actions.length, 1);
    assert.equal(parsed.actions[0].id, 'listUsers');
  });

  it('passes blockedLocalPorts from connection_ws_send and connection_ws_listen', async () => {
    const { createConnectorTools } = await import('../../src/local-connector/tools.js');
    const tools = createConnectorTools(
      /** @type {any} */ ({
        getStore: () => ({
          get: () => null,
          resolveEffective: (/** @type {any} */ c) => c,
        }),
        getHttpClient: () => ({}),
        getOAuth: () => ({}),
        getSettings: () => ({ readOnly: false, maxResponseBytes: 65_536 }),
        getReadOnly: () => false,
        getBlockedLocalPorts: () => [8933],
      })
    );
    const byName = new Map(tools.map((t) => [t.name, t]));
    const wsListen = byName.get('connection_ws_listen');
    const wsSend = byName.get('connection_ws_send');
    assert.ok(wsListen);
    assert.ok(wsSend);
    await assert.rejects(
      () => wsListen.handler({ url: 'ws://127.0.0.1:8933/ws' }, { isLocalhost: true }),
      /8933|blocked/i
    );
    await assert.rejects(
      () =>
        wsSend.handler(
          { url: 'ws://127.0.0.1:8933/ws', message: 'hi' },
          { isLocalhost: true, requestApproval: async () => ({ approved: true }) }
        ),
      /8933|blocked/i
    );
  });

  it('filters connection_action_list with ufuzzy and supports offset_limit/page_number in connection_paginate', async () => {
    const { createConnectorTools } = await import('../../src/local-connector/tools.js');
    /** @type {Array<Record<string, unknown>>} */
    const seenQueries = [];
    const mockConn = {
      id: 'demo',
      name: 'Demo',
      kind: 'http',
      enabled: true,
      baseUrl: 'https://api.example.test',
      auth: { type: 'none' },
      allowRemoteMcp: true,
      actions: [
        { id: 'list-invoices', name: 'List Invoices', method: 'GET', pathTemplate: '/invoices', readOnly: true },
        { id: 'create-user', name: 'Create User', method: 'POST', pathTemplate: '/users', readOnly: false },
      ],
    };
    const tools = createConnectorTools(
      /** @type {any} */ ({
        getStore: () => ({
          get: (/** @type {string} */ id) => (id === 'demo' ? mockConn : null),
          resolveEffective: (/** @type {any} */ c) => c,
        }),
        getHttpClient: () => ({
          executeRequest: async (/** @type {any} */ req) => {
            seenQueries.push({ ...req.query });
            const offset = Number(req.query?.offset ?? 0);
            const items = offset === 0 ? [{ id: 1 }, { id: 2 }] : [{ id: 3 }];
            return { ok: true, status: 200, bytes: 32, headers: {}, body: { items } };
          },
        }),
        getOAuth: () => ({}),
        getRateLimiter: () => ({ consume: () => ({ allowed: true }) }),
        getSettings: () => ({ readOnly: false, maxResponseBytes: 65_536 }),
        getReadOnly: () => false,
        getBlockedLocalPorts: () => [8933],
      })
    );
    const byName = new Map(tools.map((t) => [t.name, t]));
    const filtered = /** @type {any} */ (
      await byName
        .get('connection_action_list')
        ?.handler({ connection_id: 'demo', query: 'inv' }, { isLocalhost: true })
    );
    assert.equal(filtered.count, 1);
    assert.equal(filtered.actions[0].id, 'list-invoices');

    const paged = /** @type {any} */ (
      await byName.get('connection_paginate')?.handler(
        {
          connection_id: 'demo',
          path: '/items',
          next_mode: 'offset_limit',
          page_size: 2,
          items_field: 'items',
          max_pages: 3,
        },
        { isLocalhost: true }
      )
    );
    assert.equal(paged.pageCount, 2);
    assert.equal(paged.hasMore, false);
    assert.deepEqual(paged.items, [{ id: 1 }, { id: 2 }, { id: 3 }]);
    assert.deepEqual(seenQueries, [
      { offset: 0, limit: 2 },
      { offset: 2, limit: 2 },
    ]);
  });
});
