// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createSseEndpointRewriter,
  inspectRpcBatch,
  parseProxyPath,
  stripUnsupportedClientCapabilities,
} from '../../src/local-browser/browser-proxy.js';

describe('browser-proxy pure helpers branch coverage', () => {
  it('covers parseProxyPath with/without funnel prefix, query strings, and invalid routes', () => {
    assert.deepEqual(parseProxyPath('/mcp/tok_1?a=1'), {
      endpoint: 'mcp',
      token: 'tok_1',
      search: '?a=1',
      hadMountPrefix: false,
    });
    assert.deepEqual(parseProxyPath('/browser/sse/tok_2', '/browser'), {
      endpoint: 'sse',
      token: 'tok_2',
      search: '',
      hadMountPrefix: true,
    });
    assert.equal(parseProxyPath('/browser', '/browser'), null);
    assert.equal(parseProxyPath('/unknown/tok'), null);
  });

  it('covers stripUnsupportedClientCapabilities on single, batch, unchanged, and invalid JSON', () => {
    const single = JSON.stringify({ method: 'initialize', params: { capabilities: { roots: {}, sampling: {} } } });
    const stripped = stripUnsupportedClientCapabilities(single);
    assert.ok(stripped);
    assert.equal(JSON.parse(stripped).params.capabilities.roots, undefined);

    const batch = JSON.stringify([
      null,
      { method: 'tools/list' },
      { method: 'initialize', params: { capabilities: { roots: {} } } },
    ]);
    assert.ok(stripUnsupportedClientCapabilities(batch));
    assert.equal(stripUnsupportedClientCapabilities(JSON.stringify({ method: 'tools/list' })), null);
    assert.equal(stripUnsupportedClientCapabilities('{bad json'), null);
  });

  it('covers inspectRpcBatch across single, batch, resource methods, empty, and malformed payloads', () => {
    assert.equal(inspectRpcBatch('').isBatch, false);
    assert.equal(inspectRpcBatch('{invalid').hasInitialize, false);
    const batchRes = inspectRpcBatch(
      JSON.stringify([
        null,
        { method: 'initialize' },
        { method: 'tools/list' },
        { method: 'tools/call' },
        { method: 'resources/read' },
      ])
    );
    assert.deepEqual(batchRes, {
      hasInitialize: true,
      hasToolsList: true,
      hasToolsCall: true,
      hasResourceMethod: true,
      isBatch: true,
    });
  });

  it('covers createSseEndpointRewriter across CRLF, LF, chunk splits, tokenless, and flush tail', async () => {
    /** @type {string[]} */
    const seenSessions = [];
    const rw = createSseEndpointRewriter('/browser', 'tok123', (sid) => seenSessions.push(sid));
    let out = '';
    rw.on('data', (chunk) => {
      out += String(chunk);
    });
    const done = new Promise((resolve) => rw.on('end', resolve));

    rw.write('event: endpoint\r\n');
    rw.write(Buffer.from('data: http://127.0.0.1:8931/messages?sessionId=s1\r\n\r\n'));
    rw.write('event: message\ndata: {"ok":true}\n');
    // Unterminated final line to exercise flush()
    rw.end('event: endpoint\ndata: /sse');
    await done;

    assert.deepEqual(seenSessions, ['s1']);
    assert.match(out, /data: \/browser\/messages\/tok123\?sessionId=s1/);
    assert.match(out, /data: \/browser\/sse\/tok123/);
  });
});
