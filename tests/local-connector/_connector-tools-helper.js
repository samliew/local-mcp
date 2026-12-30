// @ts-check
import http from 'node:http';
import { DEFAULT_CONNECTOR_SETTINGS, mergeConnectorSettings } from '../../src/shared/settings-store.js';

/**
 * Minimal in-memory SettingsStore stub compatible with LocalConnectorService.
 */
export function createSettingsStub(initial = {}) {
  let connector = mergeConnectorSettings({ enabled: true, ...initial }, DEFAULT_CONNECTOR_SETTINGS);
  return {
    get: () => ({
      globalReadOnly: false,
      services: { connector },
    }),
    update: async (/** @type {any} */ patch) => {
      if (patch?.services?.connector) {
        connector = mergeConnectorSettings(patch.services.connector, connector);
      }
      return { services: { connector } };
    },
    setConnectorSecrets: async (/** @type {string} */ id, /** @type {any} */ secrets) => {
      connector = {
        ...connector,
        connections: connector.connections.map((c) =>
          c.id === id ? { ...c, secrets: { ...(c.secrets ?? {}), ...secrets } } : c
        ),
      };
    },
  };
}

/**
 * Helper to invoke a tool on LocalConnectorService and parse JSON text result.
 *
 * @param {import('../../src/local-connector/service.js').LocalConnectorService} svc
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {{ signal?: AbortSignal }} [ctx]
 */
export async function callTool(svc, name, args = {}, ctx = {}) {
  try {
    const res = await svc.callTool(
      name,
      args,
      {
        scopes: ['connector:read', 'connector:write'],
      },
      { signal: ctx.signal }
    );
    const anyRes = /** @type {any} */ (res);
    let parsed = anyRes;
    if (anyRes && Array.isArray(anyRes.content) && typeof anyRes.content[0]?.text === 'string') {
      try {
        parsed = JSON.parse(anyRes.content[0].text);
      } catch {
        parsed = { raw: anyRes.content[0].text };
      }
    }
    return { res: { isError: Boolean(anyRes?.isError), data: res }, parsed };
  } catch (err) {
    return {
      res: { isError: true, error: err instanceof Error ? err.message : String(err) },
      parsed: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

/**
 * Starts the shared mock HTTP backend for LocalConnector tool tests.
 */
export async function startMockConnectorServer() {
  let port = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const chunks = /** @type {Buffer[]} */ ([]);
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (url.pathname === '/items') {
        const page = Number(url.searchParams.get('page') || '1');
        const nextCursor = page < 2 ? '2' : null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: [{ id: page, name: `item-${page}` }], nextCursor }));
        return;
      }
      if (url.pathname === '/link-items') {
        const page = Number(url.searchParams.get('page') || '1');
        /** @type {Record<string, string>} */
        const headers = { 'content-type': 'application/json' };
        if (page === 1) {
          headers.link = `<http://127.0.0.1:${port}/link-items?page=2>; rel="next"`;
        }
        res.writeHead(200, headers);
        res.end(JSON.stringify({ page }));
        return;
      }
      if (url.pathname === '/link-evil') {
        res.writeHead(200, {
          'content-type': 'application/json',
          link: '<https://evil.example.com/page=2>; rel="next"',
        });
        res.end(JSON.stringify({ page: 1 }));
        return;
      }
      if (url.pathname === '/next-url-items') {
        const page = Number(url.searchParams.get('page') || '1');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ page, next: page === 1 ? `/next-url-items?page=2` : null }));
        return;
      }
      if (url.pathname === '/next-url-evil') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ page: 1, next: 'https://evil.example.com/p2' }));
        return;
      }
      if (url.pathname === '/fail-500') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'server boom' }));
        return;
      }
      if (url.pathname.startsWith('/repos/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ path: url.pathname, method: req.method }));
        return;
      }
      if (url.pathname === '/graphql') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { ok: true, received: bodyStr } }));
        return;
      }
      if (url.pathname === '/hook') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ delivered: true }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: url.pathname, method: req.method }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = server.address();
  port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server,
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
