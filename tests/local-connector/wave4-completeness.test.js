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
});
