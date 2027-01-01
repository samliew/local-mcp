// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  camelToSnakeKey,
  normalizeInputSchemaToSnakeCase,
  transformMcpResponsePayload,
  translateArgsToUpstreamCase,
} from '../../src/local-browser/mcp-transform.js';

describe('upstream @playwright/mcp snake_case normalization', () => {
  it('converts camelCase keys to snake_case and preserves snake_case keys', () => {
    assert.equal(camelToSnakeKey('fullPage'), 'full_page');
    assert.equal(camelToSnakeKey('doubleClick'), 'double_click');
    assert.equal(camelToSnakeKey('startRef'), 'start_ref');
    assert.equal(camelToSnakeKey('requestBody'), 'request_body');
    assert.equal(camelToSnakeKey('viewport_only'), 'viewport_only');
    assert.equal(camelToSnakeKey('url'), 'url');
  });

  it('rewrites inputSchema properties & required entries and translates args back on tools/call', () => {
    const schema = {
      type: 'object',
      properties: {
        startElement: { type: 'string' },
        startRef: { type: 'string' },
        endElement: { type: 'string' },
        endRef: { type: 'string' },
        doubleClick: { type: 'boolean' },
        button: { type: 'string' },
      },
      required: ['startElement', 'startRef', 'button'],
    };

    const { keyMap, changed } = normalizeInputSchemaToSnakeCase(schema);
    assert.equal(changed, true);
    assert.deepEqual(Object.keys(schema.properties), [
      'start_element',
      'start_ref',
      'end_element',
      'end_ref',
      'double_click',
      'button',
    ]);
    assert.deepEqual(schema.required, ['start_element', 'start_ref', 'button']);

    /** @type {Record<string, unknown>} */
    const args = {
      start_element: 'Source box',
      start_ref: 'e12',
      double_click: true,
      button: 'left',
    };
    const translated = translateArgsToUpstreamCase(args, keyMap);
    assert.equal(translated, true);
    assert.deepEqual(args, {
      startElement: 'Source box',
      startRef: 'e12',
      doubleClick: true,
      button: 'left',
    });
  });

  it('records per-tool key maps during tools/list transformation', async () => {
    /** @type {Map<string, Map<string, string>>} */
    const upstreamToolKeyMaps = new Map();
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        tools: [
          {
            name: 'browser_take_screenshot',
            description: 'Take a screenshot.',
            inputSchema: {
              type: 'object',
              properties: {
                fullPage: { type: 'boolean' },
                type: { type: 'string' },
              },
              required: ['fullPage'],
            },
          },
        ],
      },
    });

    const out = await transformMcpResponsePayload(payload, 'application/json', {
      readOnlyMode: false,
      rpcMethod: 'tools/list',
      toolName: null,
      screenshotOptions: { enabled: false, format: 'jpeg', maxWidth: 1280, quality: 75 },
      gallery: null,
      upstreamToolKeyMaps,
    });

    const parsed = JSON.parse(out.text);
    const tool = parsed.result.tools[0];
    assert.ok(tool.inputSchema.properties.full_page);
    assert.equal(tool.inputSchema.properties.fullPage, undefined);
    assert.deepEqual(tool.inputSchema.required, ['full_page']);

    const keyMap = upstreamToolKeyMaps.get('browser_take_screenshot');
    assert.ok(keyMap);
    assert.equal(keyMap.get('full_page'), 'fullPage');

    /** @type {Record<string, unknown>} */
    const callArgs = { full_page: true, type: 'png' };
    assert.equal(translateArgsToUpstreamCase(callArgs, keyMap), true);
    assert.deepEqual(callArgs, { fullPage: true, type: 'png' });
  });
});
