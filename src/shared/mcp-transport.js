// @ts-check

/** MCP protocol revisions supported across services, newest first. */
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);

/**
 * Negotiates the MCP protocol version against `SUPPORTED_PROTOCOL_VERSIONS`.
 *
 * @param {unknown} requested
 * @returns {string}
 */
export function negotiateProtocolVersion(requested) {
  const v = typeof requested === 'string' ? requested : '';
  return SUPPORTED_PROTOCOL_VERSIONS.includes(v) ? v : SUPPORTED_PROTOCOL_VERSIONS[0];
}

/**
 * Selects the best supported compression encoding (`br` or `gzip`) from `Accept-Encoding`.
 *
 * @param {string | string[] | undefined} acceptEncoding
 * @returns {'br' | 'gzip' | null}
 */
export function selectResponseEncoding(acceptEncoding) {
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : String(acceptEncoding ?? '');
  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [token, ...params] = trimmed.split(';').map((s) => s.trim().toLowerCase());
    let q = 1;
    for (const p of params) {
      if (p.startsWith('q=')) {
        const parsed = Number.parseFloat(p.slice(2));
        if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed));
      }
    }
    if (q <= 0) continue;
    if (token === 'br') brQ = Math.max(brQ, q);
    else if (token === 'gzip') gzipQ = Math.max(gzipQ, q);
  }
  if (brQ === 0 && gzipQ === 0) return null;
  return brQ >= gzipQ ? 'br' : 'gzip';
}

/**
 * Formats a standard JSON-RPC 2.0 error object.
 *
 * @param {unknown} id
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 * @returns {{ jsonrpc: '2.0', id: unknown, error: { code: number, message: string, data?: unknown } }}
 */
export function formatJsonRpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

/**
 * Manages active Server-Sent Events (SSE) / Streamable HTTP GET connections,
 * session ownership, keepalive heartbeats, and safe backpressure/closed-stream writes.
 */
export class McpSseSessionManager {
  /**
   * @param {{ keepaliveIntervalMs?: number }} [opts]
   */
  constructor(opts = {}) {
    this.keepaliveIntervalMs = opts.keepaliveIntervalMs ?? 25_000;
    /** @type {Map<string, import('node:http').ServerResponse>} */
    this._clients = new Map();
    /** @type {Map<string, string>} */
    this._owners = new Map();
    /** @type {Map<string, ReturnType<typeof setInterval>>} */
    this._timers = new Map();
  }

  /** @returns {number} */
  get size() {
    return this._clients.size;
  }

  /**
   * @param {string} sessionId
   * @returns {boolean}
   */
  has(sessionId) {
    return this._clients.has(sessionId);
  }

  /**
   * @param {string} sessionId
   * @returns {import('node:http').ServerResponse | undefined}
   */
  get(sessionId) {
    return this._clients.get(sessionId);
  }

  /**
   * @returns {Array<[string, import('node:http').ServerResponse]>}
   */
  entries() {
    return [...this._clients.entries()];
  }

  /**
   * @param {string} sessionId
   * @returns {string | undefined}
   */
  getOwner(sessionId) {
    return this._owners.get(sessionId);
  }

  /**
   * Registers an SSE response stream and starts its keepalive heartbeat timer.
   *
   * @param {string} sessionId
   * @param {import('node:http').ServerResponse} res
   * @param {import('node:http').IncomingMessage} [req]
   * @param {{ owner?: string, onClose?: () => void }} [opts]
   */
  add(sessionId, res, req, opts = {}) {
    const prevRes = this._clients.get(sessionId);
    this.remove(sessionId);
    if (prevRes && prevRes !== res && !prevRes.writableEnded && !prevRes.destroyed) {
      try {
        if (typeof prevRes.destroy === 'function') prevRes.destroy();
        else prevRes.end();
      } catch {
        // Ignore close errors.
      }
    }
    this._clients.set(sessionId, res);
    if (opts.owner !== undefined) {
      this._owners.set(sessionId, opts.owner);
    }

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      res.off('error', cleanup);
      res.off('close', cleanup);
      req?.off('close', cleanup);
      if (this._clients.get(sessionId) === res) {
        this.remove(sessionId);
      }
      opts.onClose?.();
    };

    const timer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        cleanup();
      }
    }, this.keepaliveIntervalMs);
    timer.unref?.();
    this._timers.set(sessionId, timer);

    res.on('error', cleanup);
    res.on('close', cleanup);
    req?.on('close', cleanup);
  }

  /**
   * Removes a session stream and clears its keepalive timer.
   *
   * @param {string} sessionId
   */
  remove(sessionId) {
    const timer = this._timers.get(sessionId);
    if (timer !== undefined) {
      clearInterval(timer);
      this._timers.delete(sessionId);
    }
    this._clients.delete(sessionId);
    this._owners.delete(sessionId);
  }

  /**
   * Writes a raw frame to a single session if open; returns `true` when written.
   *
   * @param {string} sessionId
   * @param {string} rawFrame
   * @returns {boolean}
   */
  sendFrame(sessionId, rawFrame) {
    const res = this._clients.get(sessionId);
    if (!res || res.writableEnded || res.destroyed || (res.writableLength ?? 0) > 1024 * 1024) {
      this.remove(sessionId);
      if (res && !res.writableEnded && !res.destroyed) {
        try {
          if (typeof res.destroy === 'function') res.destroy();
          else res.end();
        } catch {
          // Ignore close errors.
        }
      }
      return false;
    }
    try {
      res.write(rawFrame);
      return true;
    } catch {
      this.remove(sessionId);
      return false;
    }
  }

  /**
   * Broadcasts an SSE `message` event across all connected streams.
   *
   * @param {unknown} payload
   */
  broadcastMessage(payload) {
    const frame = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const [sessionId, res] of [...this._clients.entries()]) {
      if (res.writableEnded || res.destroyed || (res.writableLength ?? 0) > 1024 * 1024) {
        this.remove(sessionId);
        if (!res.writableEnded && !res.destroyed) {
          try {
            if (typeof res.destroy === 'function') res.destroy();
            else res.end();
          } catch {
            // Ignore close errors.
          }
        }
        continue;
      }
      try {
        res.write(frame);
      } catch {
        this.remove(sessionId);
      }
    }
  }

  /**
   * Closes and clears all tracked SSE streams.
   */
  closeAll() {
    for (const sessionId of [...this._clients.keys()]) {
      const res = this._clients.get(sessionId);
      this.remove(sessionId);
      if (res && !res.writableEnded && !res.destroyed) {
        try {
          if (typeof res.destroy === 'function') res.destroy();
          else res.end();
        } catch {
          // Ignore close errors.
        }
      }
    }
  }
}
