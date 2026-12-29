// @ts-check
import zlib from 'node:zlib';

/** Whether native Zstandard compression is available in this Node.js runtime (Node >= 22.15). */
export const HAS_ZSTD = typeof zlib.zstdCompress === 'function' && typeof zlib.zstdCompressSync === 'function';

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
 * Selects the best supported compression encoding (`zstd`, `br`, or `gzip`) from `Accept-Encoding`.
 *
 * @param {string | string[] | undefined} acceptEncoding
 * @returns {'zstd' | 'br' | 'gzip' | null}
 */
export function selectResponseEncoding(acceptEncoding) {
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : String(acceptEncoding ?? '');
  let zstdQ = 0;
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
    if (token === 'zstd' && HAS_ZSTD) zstdQ = Math.max(zstdQ, q);
    else if (token === 'br') brQ = Math.max(brQ, q);
    else if (token === 'gzip') gzipQ = Math.max(gzipQ, q);
  }
  if (zstdQ === 0 && brQ === 0 && gzipQ === 0) return null;
  if (zstdQ >= brQ && zstdQ >= gzipQ && zstdQ > 0) return 'zstd';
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
/**
 * Bounded per-session SSE event ring buffer supporting `Last-Event-ID` resumption
 * with fail-closed caller ownership retention across temporary disconnects.
 */
export class SseEventStore {
  /**
   * @param {{ maxEventsPerSession?: number, maxSessions?: number, ttlMs?: number }} [opts]
   */
  constructor(opts = {}) {
    this.maxEventsPerSession = Math.max(1, opts.maxEventsPerSession ?? 200);
    this.maxSessions = Math.max(1, opts.maxSessions ?? 256);
    this.ttlMs = Math.max(1_000, opts.ttlMs ?? 15 * 60_000);
    /** @type {Map<string, { owner: string | null, seq: number, updatedAt: number, events: Array<{ id: string, frame: string, at: number }> }>} */
    this._sessions = new Map();
  }

  /**
   * Prunes expired sessions and enforces the global `maxSessions` cap (oldest-updated evicted first).
   *
   * @param {number} [now]
   */
  prune(now = Date.now()) {
    for (const [sid, entry] of this._sessions.entries()) {
      if (now - entry.updatedAt > this.ttlMs) {
        this._sessions.delete(sid);
      }
    }
    while (this._sessions.size > this.maxSessions) {
      const oldestKey = this._sessions.keys().next().value;
      if (oldestKey === undefined) break;
      this._sessions.delete(oldestKey);
    }
  }

  /**
   * Registers or refreshes a session's owner in the store.
   *
   * @param {string} sessionId
   * @param {string | null} [owner]
   */
  registerSession(sessionId, owner = null) {
    const now = Date.now();
    this.prune(now);
    const existing = this._sessions.get(sessionId);
    if (existing) {
      if (owner !== null && existing.owner !== null && existing.owner !== owner) {
        return { ok: false, conflict: true };
      }
      if (owner !== null && existing.owner === null) existing.owner = owner;
      existing.updatedAt = now;
      this._sessions.delete(sessionId);
      this._sessions.set(sessionId, existing);
      return { ok: true };
    }
    this._sessions.set(sessionId, { owner, seq: 0, updatedAt: now, events: [] });
    this.prune(now);
    return { ok: true };
  }

  /**
   * Returns the retained caller owner for a session (even while disconnected until TTL or deletion).
   *
   * @param {string} sessionId
   * @returns {string | null | undefined}
   */
  getOwner(sessionId) {
    this.prune();
    return this._sessions.get(sessionId)?.owner;
  }

  /**
   * Returns `true` if `sessionId` is currently tracked in the event store.
   *
   * @param {string} sessionId
   * @returns {boolean}
   */
  hasSession(sessionId) {
    this.prune();
    return this._sessions.has(sessionId);
  }

  /**
   * Lists all non-expired session IDs currently retained in the event store.
   *
   * @returns {string[]}
   */
  listSessionIds() {
    this.prune();
    return [...this._sessions.keys()];
  }

  /**
   * Appends a structured SSE event to a session's ring buffer and returns the `id:`-tagged frame.
   *
   * @param {string} sessionId
   * @param {string} eventName
   * @param {unknown} payload
   * @param {string | null} [owner]
   * @returns {{ eventId: string, frame: string }}
   */
  append(sessionId, eventName, payload, owner = null) {
    const dataStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const rawBody = `event: ${eventName}\ndata: ${dataStr}\n\n`;
    return this.appendRawFrame(sessionId, rawBody, owner, true);
  }

  /**
   * Tags an existing raw SSE frame with a monotonic `id:` line (if not already tagged) and buffers it.
   *
   * @param {string} sessionId
   * @param {string} rawFrame
   * @param {string | null} [owner]
   * @param {boolean} [skipIdStrip]
   * @returns {{ eventId: string, frame: string }}
   */
  appendRawFrame(sessionId, rawFrame, owner = null, skipIdStrip = false) {
    const now = Date.now();
    let entry = this._sessions.get(sessionId);
    if (!entry) {
      entry = { owner, seq: 0, updatedAt: now, events: [] };
      this._sessions.set(sessionId, entry);
      this.prune(now);
    } else {
      if (owner !== null && entry.owner === null) entry.owner = owner;
      entry.updatedAt = now;
      this._sessions.delete(sessionId);
      this._sessions.set(sessionId, entry);
    }
    entry.seq += 1;
    const eventId = `${sessionId}:${entry.seq}`;
    const bodyWithoutId = skipIdStrip ? rawFrame : rawFrame.replace(/^id:[^\r\n]*\r?\n/gim, '');
    const frame = `id: ${eventId}\n${bodyWithoutId}`;
    entry.events.push({ id: eventId, frame, at: now });
    if (entry.events.length > this.maxEventsPerSession) {
      entry.events.splice(0, entry.events.length - this.maxEventsPerSession);
    }
    return { eventId, frame };
  }

  /**
   * Returns ordered buffered frames strictly after `lastEventId` for `sessionId`,
   * enforcing strict session-prefix matching and optional caller-owner verification.
   * Returns `null` when the session or `lastEventId` is unknown, evicted, or cross-session/cross-owner.
   *
   * @param {string} sessionId
   * @param {string} lastEventId
   * @param {string | null} [callerOwner]
   * @returns {string[] | null}
   */
  getEventsAfter(sessionId, lastEventId, callerOwner = null) {
    this.prune();
    if (!sessionId || !lastEventId || !lastEventId.startsWith(`${sessionId}:`)) {
      return null;
    }
    const entry = this._sessions.get(sessionId);
    if (!entry) return null;
    if (entry.owner !== null && entry.owner !== callerOwner) {
      return null;
    }
    const idx = entry.events.findIndex((ev) => ev.id === lastEventId);
    if (idx === -1) return null;
    entry.updatedAt = Date.now();
    return entry.events.slice(idx + 1).map((ev) => ev.frame);
  }

  /**
   * Deletes all buffered events and ownership state for a session (e.g. on `DELETE /mcp`).
   *
   * @param {string} sessionId
   */
  deleteSession(sessionId) {
    this._sessions.delete(sessionId);
  }

  /** @returns {number} */
  get sessionCount() {
    this.prune();
    return this._sessions.size;
  }
}

export class McpSseSessionManager {
  /**
   * @param {{ keepaliveIntervalMs?: number, eventStore?: SseEventStore | null }} [opts]
   */
  constructor(opts = {}) {
    this.keepaliveIntervalMs = opts.keepaliveIntervalMs ?? 25_000;
    /** @type {Map<string, import('node:http').ServerResponse>} */
    this._clients = new Map();
    /** @type {Map<string, string>} */
    this._owners = new Map();
    /** @type {Map<string, ReturnType<typeof setInterval>>} */
    this._timers = new Map();
    /** @type {SseEventStore} */
    this.eventStore = opts.eventStore ?? new SseEventStore();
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
    this.eventStore.registerSession(sessionId, opts.owner ?? null);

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
      if (res.writableEnded || res.destroyed || (res.writableLength ?? 0) > 1024 * 1024) {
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
   * Returns the owner for an active or recently disconnected (buffered) session.
   *
   * @param {string} sessionId
   * @returns {string | null | undefined}
   */
  getRetainedOwner(sessionId) {
    return this._owners.get(sessionId) ?? this.eventStore.getOwner(sessionId);
  }

  /**
   * Closes an active stream (if any) and clears its resumable `SseEventStore` buffer.
   *
   * @param {string} sessionId
   */
  deleteSession(sessionId) {
    const res = this._clients.get(sessionId);
    this.remove(sessionId);
    this.eventStore.deleteSession(sessionId);
    if (res && !res.writableEnded && !res.destroyed) {
      try {
        if (typeof res.destroy === 'function') res.destroy();
        else res.end();
      } catch {
        // Ignore close errors.
      }
    }
  }

  /**
   * Records a structured SSE event in `SseEventStore` and writes the `id:`-tagged frame to the session.
   *
   * @param {string} sessionId
   * @param {unknown} payload
   * @param {string} [eventName='message']
   * @returns {boolean}
   */
  sendMessage(sessionId, payload, eventName = 'message') {
    if (!this._clients.has(sessionId) && !this.eventStore.hasSession(sessionId)) {
      return false;
    }
    const owner = this._owners.get(sessionId) ?? this.eventStore.getOwner(sessionId) ?? null;
    const { frame } = this.eventStore.append(sessionId, eventName, payload, owner);
    return this._writePreparedFrame(sessionId, frame);
  }

  /**
   * Writes a raw frame to a single session (buffering non-comment frames in `SseEventStore` with a monotonic `id:`).
   *
   * @param {string} sessionId
   * @param {string} rawFrame
   * @returns {boolean}
   */
  sendFrame(sessionId, rawFrame) {
    if (!this._clients.has(sessionId) && !this.eventStore.hasSession(sessionId)) {
      return false;
    }
    const owner = this._owners.get(sessionId) ?? this.eventStore.getOwner(sessionId) ?? null;
    const frame = rawFrame.startsWith(':')
      ? rawFrame
      : this.eventStore.appendRawFrame(sessionId, rawFrame, owner).frame;
    return this._writePreparedFrame(sessionId, frame);
  }

  /**
   * Writes an already-prepared SSE frame to an active stream without double-buffering.
   *
   * @param {string} sessionId
   * @param {string} frame
   * @returns {boolean}
   */
  _writePreparedFrame(sessionId, frame) {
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
      res.write(frame);
      return true;
    } catch {
      this.remove(sessionId);
      return false;
    }
  }

  /**
   * Replays buffered SSE frames strictly after `lastEventId` onto `res` upon reconnect.
   *
   * @param {string} sessionId
   * @param {string} lastEventId
   * @param {import('node:http').ServerResponse} res
   * @param {string | null} [callerOwner]
   * @returns {number}
   */
  replaySince(sessionId, lastEventId, res, callerOwner = null) {
    const frames = this.eventStore.getEventsAfter(sessionId, lastEventId, callerOwner);
    if (!frames || frames.length === 0) return 0;
    let replayed = 0;
    for (const frame of frames) {
      if (res.writableEnded || res.destroyed || (res.writableLength ?? 0) > 1024 * 1024) break;
      try {
        res.write(frame);
        replayed += 1;
      } catch {
        break;
      }
    }
    return replayed;
  }

  /**
   * Broadcasts an SSE `message` event across all connected streams (assigning per-session IDs for replay).
   *
   * @param {unknown} payload
   */
  broadcastMessage(payload) {
    const targets = new Set([...this._clients.keys(), ...this.eventStore.listSessionIds()]);
    if (targets.size === 0) return;
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const sessionId of targets) {
      if (this._clients.has(sessionId)) {
        this.sendMessage(sessionId, serialized, 'message');
      } else {
        this.eventStore.append(sessionId, 'message', serialized, this.eventStore.getOwner(sessionId) ?? null);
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
