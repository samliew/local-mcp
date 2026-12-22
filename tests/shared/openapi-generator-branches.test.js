// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderApiDocsView } from '../../src/shared/dashboard-api-docs.js';
import { generateOpenApiSpec, sanitizeOperationId } from '../../src/shared/openapi-generator.js';

describe('OpenAPI generator branch coverage', () => {
  it('sanitizes operation IDs with special characters', () => {
    assert.equal(sanitizeOperationId('local-folder', 'fs.read/file'), 'local_folder_fs_read_file');
  });

  it('handles schema normalization, readOnly filtering, disabledTools, and isToolAllowed', () => {
    const longDesc = 'First line ' + 'x'.repeat(150) + '\nSecond line details';
    const spec = /** @type {any} */ (
      generateOpenApiSpec({
        serviceId: 'demo',
        serviceName: 'Demo Service',
        serverUrl: 'https://example.ts.net///',
        disabledTools: ['disabled_tool'],
        readOnly: true,
        isToolAllowed: (tool) => tool.name !== 'policy_blocked',
        tools: [
          // Missing name -> skipped
          /** @type {any} */ ({ name: '' }),
          // Disabled -> skipped
          { name: 'disabled_tool', description: 'Skipped' },
          // Blocked by readOnly via readOnlyHint: false
          { name: 'write_hint_false', annotations: { readOnlyHint: false } },
          // Blocked by readOnly via category !== 'read' && !== 'web'
          { name: 'write_category', category: 'write' },
          // Blocked by isToolAllowed callback
          { name: 'policy_blocked', category: 'read' },
          // Allowed via readOnlyAllowed: true despite write category + non-object/array inputSchema
          {
            name: 'explicit_allowed',
            category: 'write',
            readOnlyAllowed: true,
            inputSchema: /** @type {any} */ (['not-an-object']),
          },
          // Allowed via category: 'web' + schema without type or properties + $schema
          {
            name: 'web_tool',
            category: 'web',
            description: longDesc,
            inputSchema: {
              $schema: 'https://json-schema.org/draft/2020-12/schema',
              required: ['url'],
            },
          },
          // Allowed with non-object schema type (e.g. string) and no description
          {
            name: 'string_schema_tool',
            category: 'read',
            inputSchema: {
              type: 'string',
            },
          },
        ],
      })
    );

    assert.equal(spec.openapi, '3.1.0');
    assert.equal(spec.info.version, '1.0.0');
    assert.equal(spec.servers[0].url, 'https://example.ts.net');

    const pathKeys = Object.keys(spec.paths);
    assert.deepEqual(pathKeys, ['/demo/call/explicit_allowed', '/demo/call/web_tool', '/demo/call/string_schema_tool']);

    const explicitOp = spec.paths['/demo/call/explicit_allowed'].post;
    assert.equal(explicitOp.summary, 'explicit_allowed');
    assert.equal(explicitOp.description, '');
    assert.equal(explicitOp.requestBody.required, false);
    assert.deepEqual(explicitOp.requestBody.content['application/json'].schema, {
      type: 'object',
      properties: {},
      additionalProperties: true,
    });

    const webOp = spec.paths['/demo/call/web_tool'].post;
    assert.equal(webOp.summary.length, 120);
    assert.equal(webOp.requestBody.required, true);
    const webSchema = webOp.requestBody.content['application/json'].schema;
    assert.equal(webSchema.$schema, undefined);
    assert.equal(webSchema.type, 'object');
    assert.deepEqual(webSchema.properties, {});

    const strOp = spec.paths['/demo/call/string_schema_tool'].post;
    assert.equal(strOp.requestBody.content['application/json'].schema.type, 'string');
    assert.equal(strOp.requestBody.content['application/json'].schema.properties, undefined);
  });
});

describe('Dashboard API Docs standalone view', () => {
  it('renders standalone API docs page with dashboard shell', () => {
    const html = renderApiDocsView({ services: [], proxy: { paused: true } });
    assert.ok(html.includes('Dashboard API'));
    assert.ok(html.includes('apidocs-search'));
  });
});
