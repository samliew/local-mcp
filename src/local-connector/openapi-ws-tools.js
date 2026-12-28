// @ts-check
import { pinnedFetch, validateOutboundUrl } from '../shared/ssrf-guard.js';

const MAX_OPENAPI_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_OPENAPI_ACTIONS = 100;
const MAX_WS_BYTES = 256 * 1024;
const MAX_WS_TIMEOUT_MS = 60_000;
const ALLOWED_METHODS = new Set(['get', 'head', 'options', 'post', 'put', 'patch', 'delete']);

/**
 * Checks whether an OpenAPI object contains circular `$ref` loops.
 *
 * @param {Record<string, unknown>} doc
 */
function assertNoRecursiveRefs(doc) {
  /** @type {Map<string, Set<string>>} */
  const graph = new Map();
  const schemas =
    doc.components && typeof doc.components === 'object' && /** @type {any} */ (doc.components).schemas
      ? /** @type {Record<string, unknown>} */ (/** @type {any} */ (doc.components).schemas)
      : {};
  const collectRefs = (/** @type {unknown} */ node, /** @type {Set<string>} */ out) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) collectRefs(item, out);
      return;
    }
    const rec = /** @type {Record<string, unknown>} */ (node);
    if (typeof rec.$ref === 'string' && rec.$ref.startsWith('#/components/schemas/')) {
      out.add(rec.$ref.slice('#/components/schemas/'.length));
    }
    for (const v of Object.values(rec)) collectRefs(v, out);
  };
  for (const [name, schema] of Object.entries(schemas)) {
    const refs = new Set();
    collectRefs(schema, refs);
    graph.set(name, refs);
  }
  const visiting = new Set();
  const visited = new Set();
  const dfs = (/** @type {string} */ node) => {
    if (visiting.has(node)) throw new Error(`Recursive OpenAPI $ref cycle detected at schema "${node}".`);
    if (visited.has(node)) return;
    visiting.add(node);
    for (const next of graph.get(node) ?? []) {
      if (graph.has(next)) dfs(next);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const name of graph.keys()) dfs(name);
}

/**
 * Parses an OpenAPI 3.x JSON document (or fetches from an `https://` URL via `pinnedFetch`)
 * and extracts up to 100 safe operation action definitions.
 *
 * @param {{ spec?: string | Record<string, unknown>, url?: string }} input
 * @returns {Promise<{ title: string, version: string, actionCount: number, truncated: boolean, actions: Array<{ id: string, method: string, path: string, summary: string }> }>}
 */
export async function parseOpenApiOperations(input) {
  /** @type {Record<string, unknown>} */
  let doc;
  if (input.url) {
    const u = String(input.url).trim();
    if (!u.startsWith('https://')) {
      throw new Error('OpenAPI spec URL must use https://.');
    }
    const res = await pinnedFetch(u, { maxBytes: MAX_OPENAPI_BYTES, timeoutMs: 10_000 });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Failed to fetch OpenAPI spec (HTTP ${res.status}).`);
    }
    const text = res.body.toString('utf8');
    if (Buffer.byteLength(text, 'utf8') > MAX_OPENAPI_BYTES) {
      throw new Error(`OpenAPI spec exceeds ${MAX_OPENAPI_BYTES} bytes cap.`);
    }
    doc = /** @type {Record<string, unknown>} */ (JSON.parse(text));
  } else if (typeof input.spec === 'string') {
    if (Buffer.byteLength(input.spec, 'utf8') > MAX_OPENAPI_BYTES) {
      throw new Error(`OpenAPI spec exceeds ${MAX_OPENAPI_BYTES} bytes cap.`);
    }
    doc = /** @type {Record<string, unknown>} */ (JSON.parse(input.spec));
  } else if (input.spec && typeof input.spec === 'object' && !Array.isArray(input.spec)) {
    const raw = JSON.stringify(input.spec);
    if (Buffer.byteLength(raw, 'utf8') > MAX_OPENAPI_BYTES) {
      throw new Error(`OpenAPI spec exceeds ${MAX_OPENAPI_BYTES} bytes cap.`);
    }
    doc = input.spec;
  } else {
    throw new Error('Either spec (JSON object/string) or https:// url is required.');
  }

  if (!doc || typeof doc !== 'object' || !doc.paths || typeof doc.paths !== 'object') {
    throw new Error('Invalid OpenAPI document: missing "paths" object.');
  }
  assertNoRecursiveRefs(doc);

  const info = /** @type {Record<string, unknown>} */ (doc.info && typeof doc.info === 'object' ? doc.info : {});
  /** @type {Array<{ id: string, method: string, path: string, summary: string }>} */
  const actions = [];
  let truncated = false;

  for (const [routePath, pathItem] of Object.entries(/** @type {Record<string, unknown>} */ (doc.paths))) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const [method, op] of Object.entries(/** @type {Record<string, unknown>} */ (pathItem))) {
      const m = method.toLowerCase();
      if (!ALLOWED_METHODS.has(m) || !op || typeof op !== 'object') continue;
      if (actions.length >= MAX_OPENAPI_ACTIONS) {
        truncated = true;
        break;
      }
      const opRec = /** @type {Record<string, unknown>} */ (op);
      const rawId =
        typeof opRec.operationId === 'string' && opRec.operationId.trim()
          ? opRec.operationId.trim()
          : `${m}_${routePath.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`;
      actions.push({
        id: rawId.slice(0, 80),
        method: m.toUpperCase(),
        path: routePath,
        summary: String(opRec.summary || opRec.description || '').slice(0, 200),
      });
    }
    if (truncated) break;
  }

  return {
    title: String(info.title || 'Untitled API'),
    version: String(info.version || '1.0.0'),
    actionCount: actions.length,
    truncated,
    actions,
  };
}

/**
 * Validates a `ws://` or `wss://` URL against SSRF guardrails.
 *
 * @param {string} rawUrl
 * @returns {Promise<URL>}
 */
export async function validateWebSocketUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid WebSocket URL "${rawUrl}".`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('WebSocket URL must use ws:// or wss://.');
  }
  const httpEquivalent = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}${parsed.pathname}${parsed.search}`;
  const verdict = await validateOutboundUrl(httpEquivalent);
  if (!verdict.ok) {
    throw new Error(verdict.reason || `WebSocket target "${rawUrl}" blocked by SSRF guard.`);
  }
  return parsed;
}

/**
 * Runs a bounded WebSocket exchange (send optional message and/or listen for up to `maxMessages`)
 * enforcing SSRF validation, byte cap (256 KiB), and timeout cap (≤ 60s).
 *
 * @param {{
 *   url: string,
 *   message?: string,
 *   maxMessages?: number,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 * }} opts
 * @returns {Promise<{ ok: boolean, url: string, messages: string[], totalBytes: number, timedOut: boolean }>}
 */
export async function runBoundedWebSocket(opts) {
  const parsed = await validateWebSocketUrl(opts.url);
  const timeoutMs = Math.min(MAX_WS_TIMEOUT_MS, Math.max(200, Math.floor(Number(opts.timeoutMs) || 5_000)));
  const maxMessages = Math.min(100, Math.max(1, Math.floor(Number(opts.maxMessages) || 10)));
  const maxBytes = Math.min(MAX_WS_BYTES, Math.max(256, Math.floor(Number(opts.maxBytes) || MAX_WS_BYTES)));

  if (typeof WebSocket !== 'function') {
    throw new Error('WebSocket client is not available in this Node.js runtime.');
  }

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(parsed.toString());
    /** @type {string[]} */
    const messages = [];
    let totalBytes = 0;
    let settled = false;
    let timedOut = false;

    const finish = (/** @type {Error | null} */ err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Ignore close error
      }
      if (err) reject(err);
      else resolve({ ok: true, url: parsed.toString(), messages, totalBytes, timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    ws.addEventListener('open', () => {
      if (typeof opts.message === 'string') {
        if (Buffer.byteLength(opts.message, 'utf8') > maxBytes) {
          finish(new Error(`Outbound WebSocket message exceeds ${maxBytes} byte cap.`));
          return;
        }
        ws.send(opts.message);
      }
    });

    ws.addEventListener('message', (evt) => {
      const text = typeof evt.data === 'string' ? evt.data : String(evt.data ?? '');
      const bytes = Buffer.byteLength(text, 'utf8');
      if (totalBytes + bytes > maxBytes) {
        finish(null);
        return;
      }
      totalBytes += bytes;
      messages.push(text);
      if (messages.length >= maxMessages) {
        finish(null);
      }
    });

    ws.addEventListener('error', () => {
      finish(new Error('WebSocket connection error.'));
    });

    ws.addEventListener('close', () => {
      finish(null);
    });
  });
}
