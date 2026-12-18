// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inspectRpcBatch,
  parseProxyPath,
  stripUnsupportedClientCapabilities,
} from '../../src/local-browser/browser-proxy.js';

test('browser-proxy helpers parseProxyPath, stripUnsupportedClientCapabilities, and inspectRpcBatch', () => {
  const parsed = parseProxyPath('/invalid-path');
  assert.equal(parsed, null);

  const stripped = stripUnsupportedClientCapabilities(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: { roots: {} } } })
  );
  assert.ok(stripped === null || stripped.includes('initialize'));

  const batch = inspectRpcBatch(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]));
  assert.equal(batch.hasToolsList, true);
  assert.equal(batch.isBatch, true);
});
