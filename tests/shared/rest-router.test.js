// @ts-check
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { RestRouter } from '../../src/shared/rest-router.js';

/**
 * Creates a minimal mock HTTP request with an optional body string.
 *
 * @param {string} method
 * @param {string} path
 * @param {string} [body]
 */
function makeReq(method, path, body = '') {
  const stream = Readable.from(body ? [Buffer.from(body, 'utf8')] : []);
  return Object.assign(stream, {
    method,
    url: path,
    headers: {
      host: '127.0.0.1:8765',
      'content-type': 'application/json',
    },
    socket: { remoteAddress: '127.0.0.1' },
  });
}

/**
 * Creates a minimal mock HTTP response that captures status and JSON body.
 */
function makeRes() {
  /** @type {{ statusCode: number, headers: Record<string, string>, raw: string }} */
  const state = { statusCode: 0, headers: {}, raw: '' };
  const res = {
    /** @param {number} status @param {Record<string, unknown>} [headers] */
    writeHead(status, headers = {}) {
      state.statusCode = status;
      for (const [k, v] of Object.entries(headers)) {
        state.headers[k.toLowerCase()] = String(v);
      }
      return res;
    },
    /** @param {unknown} [chunk] */
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        state.raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      }
      return res;
    },
    get statusCode() {
      return state.statusCode;
    },
    get json() {
      return state.raw ? JSON.parse(state.raw) : null;
    },
  };
  return res;
}

/**
 * Builds a RestRouter instance with injectable stubs.
 *
 * @param {Record<string, any>} [overrides]
 */
function makeRouter(overrides = {}) {
  /** @type {any[]} */
  const auditEntries = [];
  let activityCount = 0;

  const plugin = overrides.plugin ?? {
    id: 'demo',
    name: 'Demo Service',
    scopes: ['demo:read'],
    getStatus: () => ({
      enabled: overrides.pluginEnabled ?? true,
      state: overrides.pluginState ?? 'running',
      details: { readOnly: false },
    }),
  };

  const registry = new Map(overrides.omitPlugin ? [] : [[plugin.id, plugin]]);

  const unifiedMcp = {
    _isToolAllowedByProfile: overrides.isToolAllowedByProfile ?? (() => true),
    _invokePluginRpc:
      overrides.invokePluginRpc ??
      (async (/** @type {any} */ _plugin, /** @type {any} */ rpc) => {
        if (rpc.method === 'tools/list') {
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                {
                  name: 'echo_tool',
                  description: 'Echoes text',
                  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
                },
              ],
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: 'ok' }] },
        };
      }),
  };

  const router = new RestRouter({
    registry: /** @type {any} */ (registry),
    unifiedMcp: /** @type {any} */ (unifiedMcp),
    auditLog: /** @type {any} */ ({
      /** @param {any} entry */
      record(entry) {
        auditEntries.push(entry);
      },
    }),
    isPaused: () => Boolean(overrides.paused),
    isOpenApiEnabled: () => overrides.openApiEnabled ?? true,
    getPublicBaseUrl: () => overrides.publicBaseUrl ?? null,
    getProxyPort: () => overrides.proxyPort ?? 8765,
    authenticate:
      overrides.authenticate ??
      (() => ({
        method: 'token',
        scopes: ['demo:read'],
        keyId: 'key-1',
        toolProfile: overrides.toolProfile ?? 'full',
      })),
    getRedactSecrets: () => [],
    onActivity: () => {
      activityCount += 1;
    },
  });

  return {
    router,
    auditEntries,
    getActivityCount: () => activityCount,
  };
}

test('RestRouter returns false for non-matching paths and 405 for wrong HTTP methods', async () => {
  const { router } = makeRouter();

  const resOther = makeRes();
  const handledOther = await router.handleRequest(
    /** @type {any} */ (makeReq('GET', '/mcp')),
    /** @type {any} */ (resOther),
    new URL('http://127.0.0.1:8765/mcp')
  );
  assert.equal(handledOther, false);

  const resSpecMethod = makeRes();
  const handledSpecMethod = await router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/openapi.json')),
    /** @type {any} */ (resSpecMethod),
    new URL('http://127.0.0.1:8765/demo/openapi.json')
  );
  assert.equal(handledSpecMethod, true);
  assert.equal(resSpecMethod.statusCode, 405);

  const resCallMethod = makeRes();
  const handledCallMethod = await router.handleRequest(
    /** @type {any} */ (makeReq('GET', '/demo/call/echo_tool')),
    /** @type {any} */ (resCallMethod),
    new URL('http://127.0.0.1:8765/demo/call/echo_tool')
  );
  assert.equal(handledCallMethod, true);
  assert.equal(resCallMethod.statusCode, 405);
});

test('RestRouter serves OpenAPI spec and enforces disabled/stopped states', async () => {
  const disabled = makeRouter({ openApiEnabled: false });
  const resDisabled = makeRes();
  await disabled.router.handleRequest(
    /** @type {any} */ (makeReq('GET', '/demo/openapi.json')),
    /** @type {any} */ (resDisabled),
    new URL('http://127.0.0.1:8765/demo/openapi.json')
  );
  assert.equal(resDisabled.statusCode, 404);

  const stopped = makeRouter({ pluginState: 'stopped' });
  const resStopped = makeRes();
  await stopped.router.handleRequest(
    /** @type {any} */ (makeReq('GET', '/demo/openapi.json')),
    /** @type {any} */ (resStopped),
    new URL('http://127.0.0.1:8765/demo/openapi.json')
  );
  assert.equal(resStopped.statusCode, 503);

  /** @type {Array<{ clientIp: string, authCtx: any }>} */
  const listCalls = [];
  const ok = makeRouter({
    publicBaseUrl: 'https://example.test',
    authenticate: () => ({
      method: 'token',
      scopes: ['demo:read'],
      keyId: 'key-1',
      isRemoteClient: true,
    }),
    invokePluginRpc: async (
      /** @type {any} */ _p,
      /** @type {any} */ rpc,
      /** @type {any} */ authCtx,
      /** @type {string} */ clientIp
    ) => {
      listCalls.push({ clientIp, authCtx });
      return {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [
            {
              name: 'echo_tool',
              description: 'Echoes text',
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            },
          ],
        },
      };
    },
  });
  const reqOk = makeReq('GET', '/demo/openapi.json');
  reqOk.socket.remoteAddress = '203.0.113.42';
  const resOk = makeRes();
  await ok.router.handleRequest(
    /** @type {any} */ (reqOk),
    /** @type {any} */ (resOk),
    new URL('http://127.0.0.1:8765/demo/openapi.json')
  );
  assert.equal(resOk.statusCode, 200);
  assert.equal(resOk.json.openapi, '3.1.0');
  assert.ok(resOk.json.paths['/demo/call/echo_tool']);
  assert.equal(listCalls[0]?.clientIp, '203.0.113.42');
  assert.equal(listCalls[0]?.authCtx.isLocalhost, false);
  assert.equal(listCalls[0]?.authCtx.isRemoteClient, true);
});

test('RestRouter rejects paused, stopped, invalid JSON, missing tool, and non-object arguments', async () => {
  const paused = makeRouter({ paused: true });
  const resPaused = makeRes();
  await paused.router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/call/echo_tool', '{}')),
    /** @type {any} */ (resPaused),
    new URL('http://127.0.0.1:8765/demo/call/echo_tool')
  );
  assert.equal(resPaused.statusCode, 503);
  assert.equal(paused.auditEntries[0]?.outcome, 'paused');

  const stopped = makeRouter({ pluginState: 'stopped' });
  const resStopped = makeRes();
  await stopped.router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/call/echo_tool', '{}')),
    /** @type {any} */ (resStopped),
    new URL('http://127.0.0.1:8765/demo/call/echo_tool')
  );
  assert.equal(resStopped.statusCode, 503);

  const ok = makeRouter();
  const resArrayBody = makeRes();
  await ok.router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/call/echo_tool', '[]')),
    /** @type {any} */ (resArrayBody),
    new URL('http://127.0.0.1:8765/demo/call/echo_tool')
  );
  assert.equal(resArrayBody.statusCode, 400);

  const resMissingTool = makeRes();
  await ok.router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/call', '{}')),
    /** @type {any} */ (resMissingTool),
    new URL('http://127.0.0.1:8765/demo/call')
  );
  assert.equal(resMissingTool.statusCode, 400);

  const resBadArgs = makeRes();
  await ok.router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/call', JSON.stringify({ tool: 'echo_tool', arguments: [] }))),
    /** @type {any} */ (resBadArgs),
    new URL('http://127.0.0.1:8765/demo/call')
  );
  assert.equal(resBadArgs.statusCode, 400);
});

test('RestRouter enforces profile blocking, maps empty reply to 502, and handles happy paths', async () => {
  const blocked = makeRouter({ isToolAllowedByProfile: () => false });
  const resBlocked = makeRes();
  await blocked.router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/call/echo_tool', '{}')),
    /** @type {any} */ (resBlocked),
    new URL('http://127.0.0.1:8765/demo/call/echo_tool')
  );
  assert.equal(resBlocked.statusCode, 403);
  assert.equal(blocked.auditEntries[0]?.outcome, 'policy_blocked');

  const empty = makeRouter({ invokePluginRpc: async () => null });
  const resEmpty = makeRes();
  await empty.router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/call/echo_tool', '{}')),
    /** @type {any} */ (resEmpty),
    new URL('http://127.0.0.1:8765/demo/call/echo_tool')
  );
  assert.equal(resEmpty.statusCode, 502);

  /** @type {any[]} */
  const seenRpcs = [];
  const ok = makeRouter({
    invokePluginRpc: async (/** @type {any} */ _p, /** @type {any} */ rpc) => {
      seenRpcs.push(rpc);
      return { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'done' }] } };
    },
  });

  const resPath = makeRes();
  await ok.router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/call/echo_tool', JSON.stringify({ text: 'hi' }))),
    /** @type {any} */ (resPath),
    new URL('http://127.0.0.1:8765/demo/call/echo_tool')
  );
  assert.equal(resPath.statusCode, 200);
  assert.equal(resPath.json.ok, true);
  assert.equal(resPath.json.tool, 'echo_tool');
  assert.deepEqual(seenRpcs[0].params, { name: 'echo_tool', arguments: { text: 'hi' } });

  const resBody = makeRes();
  await ok.router.handleRequest(
    /** @type {any} */ (
      makeReq('POST', '/demo/call', JSON.stringify({ tool: 'echo_tool', arguments: { text: 'yo' } }))
    ),
    /** @type {any} */ (resBody),
    new URL('http://127.0.0.1:8765/demo/call')
  );
  assert.equal(resBody.statusCode, 200);
  assert.equal(resBody.json.ok, true);
  assert.deepEqual(seenRpcs[1].params, { name: 'echo_tool', arguments: { text: 'yo' } });
  assert.equal(ok.getActivityCount(), 2);
});

test('RestRouter classifies RPC errors and isError tool results to HTTP status codes', async () => {
  const cases = [
    { rpcError: { code: -32000, message: 'Approval timed out' }, expected: 504, outcome: 'approval_denied' },
    { rpcError: { code: -32000, message: 'Approval denied by operator' }, expected: 403, outcome: 'approval_denied' },
    { rpcError: { code: -32001, message: 'Blocked' }, expected: 403, outcome: 'policy_blocked' },
    { rpcError: { code: -32601, message: 'Unknown tool' }, expected: 404, outcome: 'error' },
    { rpcError: { code: -32602, message: 'Invalid params' }, expected: 400, outcome: 'error' },
  ];

  for (const tc of cases) {
    const mock = makeRouter({
      invokePluginRpc: async (/** @type {any} */ _p, /** @type {any} */ rpc) => ({
        jsonrpc: '2.0',
        id: rpc.id,
        error: tc.rpcError,
      }),
    });
    const res = makeRes();
    await mock.router.handleRequest(
      /** @type {any} */ (makeReq('POST', '/demo/call/echo_tool', '{}')),
      /** @type {any} */ (res),
      new URL('http://127.0.0.1:8765/demo/call/echo_tool')
    );
    assert.equal(res.statusCode, tc.expected);
    assert.equal(res.json.ok, false);
    assert.equal(mock.auditEntries[0]?.outcome, tc.outcome);
  }

  const isErr = makeRouter({
    invokePluginRpc: async (/** @type {any} */ _p, /** @type {any} */ rpc) => ({
      jsonrpc: '2.0',
      id: rpc.id,
      result: { isError: true, content: [{ type: 'text', text: 'File not found' }] },
    }),
  });
  const resIsErr = makeRes();
  await isErr.router.handleRequest(
    /** @type {any} */ (makeReq('POST', '/demo/call/echo_tool', '{}')),
    /** @type {any} */ (resIsErr),
    new URL('http://127.0.0.1:8765/demo/call/echo_tool')
  );
  assert.equal(resIsErr.statusCode, 404);
  assert.equal(resIsErr.json.ok, false);
  assert.equal(resIsErr.json.error, 'File not found');
});
