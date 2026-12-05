// @ts-check
import http from 'node:http';
import { renderDashboardHtml } from './dashboard-ui.js';

/**
 * @typedef {Object} DashboardController
 * @property {() => Promise<Record<string, unknown>>} getStatusSnapshot
 * @property {(paused?: boolean) => Promise<Record<string, unknown>>} setPaused
 * @property {(enabled: boolean) => Promise<Record<string, unknown>>} setFunnelEnabled
 * @property {() => Promise<Record<string, unknown>>} rotateToken
 * @property {() => Promise<Record<string, unknown>>} restartPlaywright
 * @property {() => Promise<Record<string, unknown>>} clearRateLimits
 * @property {() => Promise<Record<string, unknown>>} clearAuditLog
 * @property {() => Promise<void>} requestShutdown
 */

/**
 * @typedef {Object} DashboardServerOptions
 * @property {'127.0.0.1'} [host]
 * @property {number} listenPort - Loopback port (default 8933, 0 allowed in tests).
 * @property {import('./audit-log.js').AuditLog} auditLog
 * @property {DashboardController} controller
 */

/**
 * Validates that the HTTP `Host` header strictly targets loopback on the bound dashboard port,
 * defending against browser DNS rebinding attacks.
 *
 * @param {string | undefined} hostHeader
 * @param {number} boundPort
 * @returns {boolean}
 */
export function isAllowedDashboardHost(hostHeader, boundPort) {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`;
}

/**
 * Validates `Origin`, `Sec-Fetch-Site`, and (for POST mutations) `Content-Type: application/json`
 * headers to prevent cross-site data leaks and browser CSRF attacks.
 *
 * @param {http.IncomingHttpHeaders} headers
 * @param {number} boundPort
 * @param {boolean} [isMutation]
 * @returns {boolean}
 */
export function isAllowedMutationOrigin(headers, boundPort, isMutation = true) {
  const fetchSite = headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  const origin = headers.origin;
  if (typeof origin === 'string' && origin.length > 0) {
    const normalized = origin.trim().toLowerCase();
    if (normalized !== `http://127.0.0.1:${boundPort}` && normalized !== `http://localhost:${boundPort}`) {
      return false;
    }
  }
  if (isMutation) {
    const ct = String(headers['content-type'] ?? '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return false;
    }
  }
  return true;
}

/**
 * Reads a small JSON body from a dashboard POST request.
 *
 * @param {http.IncomingMessage} req
 * @returns {Promise<Record<string, unknown>>}
 */
async function readJsonBody(req) {
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 64 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  return parsed && typeof parsed === 'object' ? /** @type {Record<string, unknown>} */ (parsed) : {};
}

/**
 * Sends a JSON response with hardened loopback-only headers.
 *
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} data
 */
function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  });
  res.end(body);
}

/**
 * Loopback-only local control & live audit dashboard server (NEVER exposed via Tailscale Funnel).
 */
export class DashboardServer {
  /**
   * @param {DashboardServerOptions} options
   */
  constructor(options) {
    this.host = options.host ?? '127.0.0.1';
    this.listenPort = options.listenPort;
    this._auditLog = options.auditLog;
    this._controller = options.controller;
    /** @type {http.Server | null} */
    this._server = null;
    /** @type {Set<http.ServerResponse>} */
    this._sseClients = new Set();
    /** @type {Set<import('node:net').Socket>} */
    this._sockets = new Set();
    /** @type {ReturnType<typeof setInterval> | null} */
    this._keepaliveTimer = null;

    this._onAuditEntry = (/** @type {import('./audit-log.js').AuditEntry} */ entry) => {
      this._broadcast('entry', entry);
    };
    this._onAuditCleared = () => {
      this._broadcast('cleared', {});
    };
  }

  /**
   * Broadcasts an SSE event to all connected local dashboard tabs.
   *
   * @param {string} eventName
   * @param {unknown} payload
   */
  _broadcast(eventName, payload) {
    if (this._sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this._sseClients) {
      try {
        client.write(frame);
      } catch {
        this._sseClients.delete(client);
      }
    }
  }

  /**
   * Pushes a fresh full status snapshot to connected dashboard tabs.
   *
   * @param {Record<string, unknown>} snapshot
   */
  broadcastState(snapshot) {
    this._broadcast('state', snapshot);
  }

  /**
   * Starts listening strictly on `127.0.0.1:<listenPort>`.
   *
   * @returns {Promise<number>}
   */
  async start() {
    if (this._server) return this.getPort();

    this._auditLog.on('entry', this._onAuditEntry);
    this._auditLog.on('cleared', this._onAuditCleared);

    const server = http.createServer((req, res) => {
      void this._handleRequest(req, res);
    });
    // Prevent Node's default 5m requestTimeout from severing the dashboard SSE /api/events stream.
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;
    server.on('connection', (socket) => {
      this._sockets.add(socket);
      socket.on('close', () => {
        this._sockets.delete(socket);
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.listenPort, this.host, () => {
        server.off('error', reject);
        resolve(undefined);
      });
    });

    this._keepaliveTimer = setInterval(() => {
      for (const client of this._sseClients) {
        try {
          client.write(': keepalive\n\n');
        } catch {
          this._sseClients.delete(client);
        }
      }
    }, 20_000);
    if (typeof this._keepaliveTimer.unref === 'function') {
      this._keepaliveTimer.unref();
    }

    this._server = server;
    return this.getPort();
  }

  /**
   * Stops the dashboard server and closes SSE connections cleanly.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this._auditLog.off('entry', this._onAuditEntry);
    this._auditLog.off('cleared', this._onAuditCleared);

    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }

    for (const client of this._sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already closed streams.
      }
    }
    this._sseClients.clear();

    const server = this._server;
    this._server = null;
    if (!server) return;

    for (const socket of this._sockets) {
      socket.destroy();
    }
    this._sockets.clear();

    await new Promise((resolve) => {
      server.close(() => resolve(undefined));
    });
  }

  /**
   * Returns the bound TCP port.
   *
   * @returns {number}
   */
  getPort() {
    const addr = this._server?.address();
    if (addr && typeof addr === 'object') {
      return addr.port;
    }
    return this.listenPort;
  }

  /**
   * Routes a dashboard HTTP request with strict loopback Host and CSRF checks.
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @returns {Promise<void>}
   */
  async _handleRequest(req, res) {
    const boundPort = this.getPort();
    if (!isAllowedDashboardHost(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: 'Forbidden: invalid Host header for loopback dashboard.' });
      return;
    }

    const method = req.method || 'GET';
    const rawUrl = req.url || '/';
    const pathname = rawUrl.split('?')[0];

    if (pathname.startsWith('/api/')) {
      const isMutation = method !== 'GET' && method !== 'HEAD';
      if (!isAllowedMutationOrigin(req.headers, boundPort, isMutation)) {
        sendJson(res, 403, { error: 'Forbidden: cross-origin or non-JSON API request blocked.' });
        return;
      }
    }

    try {
      if (method === 'GET' && pathname === '/') {
        const html = renderDashboardHtml();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(Buffer.byteLength(html)),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
          'content-security-policy':
            "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        const status = await this._controller.getStatusSnapshot();
        sendJson(res, 200, status);
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.setTimeout(0);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-content-type-options': 'nosniff',
        });
        res.flushHeaders();
        res.write(': connected\n\n');
        this._sseClients.add(res);
        req.on('close', () => {
          this._sseClients.delete(res);
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/pause') {
        const body = await readJsonBody(req);
        const paused = typeof body.paused === 'boolean' ? body.paused : undefined;
        const status = await this._controller.setPaused(paused);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/funnel') {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
          return;
        }
        const status = await this._controller.setFunnelEnabled(body.enabled);
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/token/rotate') {
        const status = await this._controller.rotateToken();
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/playwright/restart') {
        const status = await this._controller.restartPlaywright();
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/rate-limit/clear') {
        const status = await this._controller.clearRateLimits();
        this.broadcastState(status);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/audit/clear') {
        const status = await this._controller.clearAuditLog();
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (method === 'POST' && pathname === '/api/shutdown') {
        sendJson(res, 200, { ok: true, message: 'Shutting down gracefully.' });
        setTimeout(() => {
          void this._controller.requestShutdown();
        }, 50).unref();
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  }
}
