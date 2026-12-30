// @ts-check
import crypto from 'node:crypto';
import { sharedEventBus } from '../shared/internal-event-bus.js';

export const MAX_INBOUND_WEBHOOK_EVENTS = 2000;
export const MAX_INBOUND_WEBHOOK_BYTES = 64 * 1024;
export const INBOUND_WEBHOOK_RETENTION_DAYS = 14;
export const DEFAULT_WEBHOOK_MAX_RETRIES = 3;

export const INBOUND_WEBHOOK_HEADER_ALLOWLIST = new Set([
  'content-type',
  'user-agent',
  'x-github-event',
  'x-github-delivery',
  'x-event-type',
  'x-webhook-event',
  'x-webhook-id',
  'x-request-id',
  'x-correlation-id',
  'x-delivery-id',
]);

/**
 * @typedef {'pending' | 'dispatched' | 'failed' | 'dead_letter' | 'acked'} InboundWebhookStatus
 */

/**
 * @typedef {Object} InboundWebhookEvent
 * @property {string} id
 * @property {string} connectionId
 * @property {string} eventType
 * @property {string} receivedAt
 * @property {number} receivedAtMs
 * @property {string | null} processedAt
 * @property {Record<string, string>} headers
 * @property {unknown} payload
 * @property {number} bytes
 * @property {boolean} signatureValid
 * @property {InboundWebhookStatus} status
 * @property {number} attempts
 * @property {string | null} lastError
 */

/**
 * Filters inbound webhook HTTP headers down to a strict non-secret allowlist.
 *
 * @param {Record<string, unknown> | undefined | null} rawHeaders
 * @returns {Record<string, string>}
 */
export function sanitizeInboundWebhookHeaders(rawHeaders) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lk = String(k).toLowerCase().trim();
    if (!INBOUND_WEBHOOK_HEADER_ALLOWLIST.has(lk)) continue;
    const rawVal = Array.isArray(v) ? v.join(', ') : String(v ?? '');
    const cleaned = rawVal.replace(/[\r\n\0]/g, ' ').trim();
    if (cleaned) out[lk] = cleaned.slice(0, 256);
  }
  return out;
}

/**
 * Extracts a short event type label from explicit input, allowlisted headers, or JSON payload.
 *
 * @param {string | undefined} explicit
 * @param {Record<string, string>} headers
 * @param {unknown} payload
 * @returns {string}
 */
function resolveEventType(explicit, headers, payload) {
  const candidates = [
    explicit,
    headers['x-github-event'],
    headers['x-event-type'],
    headers['x-webhook-event'],
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? /** @type {Record<string, unknown>} */ (payload).type
      : undefined,
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? /** @type {Record<string, unknown>} */ (payload).event
      : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      return c
        .trim()
        .replace(/[\r\n\0]/g, ' ')
        .slice(0, 120);
    }
  }
  return '';
}

/**
 * Verifies an HMAC-SHA256 webhook signature in constant time (fail-closed).
 *
 * @param {string | Buffer} rawBody
 * @param {string | undefined | null} secret
 * @param {string | undefined | null} signatureHeader
 * @returns {boolean}
 */
export function verifyWebhookHmacSha256(rawBody, secret, signatureHeader) {
  if (!secret || typeof secret !== 'string' || !secret.trim()) return false;
  if (!signatureHeader || typeof signatureHeader !== 'string' || !signatureHeader.trim()) return false;
  const cleaned = signatureHeader.trim().replace(/^sha256=/i, '');
  if (!/^[0-9a-f]{64}$/i.test(cleaned)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(cleaned.toLowerCase(), 'hex');
  const b = Buffer.from(expected.toLowerCase(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Converts a SQLite `inbound_webhook_events` row into an `InboundWebhookEvent`.
 *
 * @param {Record<string, unknown>} row
 * @returns {InboundWebhookEvent}
 */
function rowToEvent(row) {
  let headers = /** @type {Record<string, string>} */ ({});
  try {
    const parsed = JSON.parse(String(row.headers_json || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      headers = /** @type {Record<string, string>} */ (parsed);
    }
  } catch {
    headers = {};
  }
  const payloadRaw = String(row.payload_json ?? '');
  /** @type {unknown} */
  let payload = payloadRaw;
  try {
    payload = JSON.parse(payloadRaw);
  } catch {
    // Keep UTF-8 string
  }
  const receivedAtMs = Number(row.received_at) || 0;
  const processedAtMs = row.processed_at !== null && row.processed_at !== undefined ? Number(row.processed_at) : null;
  const status = /** @type {InboundWebhookStatus} */ (String(row.status || 'pending'));
  return {
    id: String(row.id),
    connectionId: String(row.connection_id),
    eventType: String(row.event_type || ''),
    receivedAt: new Date(receivedAtMs).toISOString(),
    receivedAtMs,
    processedAt:
      processedAtMs !== null && Number.isFinite(processedAtMs) ? new Date(processedAtMs).toISOString() : null,
    headers,
    payload,
    bytes: Buffer.byteLength(payloadRaw, 'utf8'),
    signatureValid: Number(row.signature_valid) !== 0,
    status,
    attempts: Number(row.attempts) || 0,
    lastError: row.last_error ? String(row.last_error) : null,
  };
}

/**
 * Durable SQLite-backed (with in-memory fallback) queue of HMAC-verified inbound
 * webhook events for `local-connector`.
 */
export class InboundWebhookQueue {
  /**
   * @param {{
   *   maxEvents?: number,
   *   retentionDays?: number,
   *   eventBus?: import('../shared/internal-event-bus.js').InternalEventBus,
   *   auditStore?: import('../shared/audit-store.js').AuditStore | null,
   *   getAuditStore?: () => import('../shared/audit-store.js').AuditStore | null,
   * }} [options]
   */
  constructor(options = {}) {
    this.maxEvents = options.maxEvents ?? MAX_INBOUND_WEBHOOK_EVENTS;
    this.retentionDays = options.retentionDays ?? INBOUND_WEBHOOK_RETENTION_DAYS;
    this._eventBus = options.eventBus ?? sharedEventBus;
    this._auditStore = options.auditStore ?? null;
    this._getAuditStore = options.getAuditStore ?? null;
    /** @type {InboundWebhookEvent[]} */
    this._events = [];
    this._ingestCount = 0;

    this._unsubResult = this._eventBus.subscribe('connector_webhook_result', (evt) => {
      const p = evt.payload || {};
      const eventId = typeof p.eventId === 'string' ? p.eventId : '';
      if (!eventId) return;
      if (p.ok === true) {
        this.markDispatched(eventId);
      } else if (p.ok === false) {
        const errMsg = typeof p.error === 'string' ? p.error : 'Workflow dispatch failed.';
        const maxRetries = Number.isFinite(Number(p.maxRetries))
          ? Math.max(1, Math.floor(Number(p.maxRetries)))
          : DEFAULT_WEBHOOK_MAX_RETRIES;
        this.markFailed(eventId, errMsg, maxRetries);
      }
    });
  }

  /**
   * Returns the active SQLite `AuditStore`, if configured.
   *
   * @returns {import('../shared/audit-store.js').AuditStore | null}
   */
  _store() {
    if (this._getAuditStore) return this._getAuditStore() ?? this._auditStore;
    return this._auditStore;
  }

  /** Unsubscribes from the internal event bus. */
  dispose() {
    this._unsubResult?.();
    this._unsubResult = () => {};
  }

  /**
   * Verifies HMAC signature, enforces 64 KiB payload cap, persists the event,
   * and emits `connector_webhook` on the internal event bus.
   *
   * @param {{
   *   connectionId: string,
   *   rawBody: string | Buffer,
   *   secret: string | null | undefined,
   *   signatureHeader: string | null | undefined,
   *   headers?: Record<string, unknown>,
   *   eventType?: string,
   * }} input
   * @returns {InboundWebhookEvent}
   */
  ingest(input) {
    const buf = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(String(input.rawBody ?? ''), 'utf8');
    if (buf.length > MAX_INBOUND_WEBHOOK_BYTES) {
      throw new Error(`Inbound webhook payload exceeds ${MAX_INBOUND_WEBHOOK_BYTES} bytes cap.`);
    }
    if (!verifyWebhookHmacSha256(buf, input.secret, input.signatureHeader)) {
      throw new Error('Inbound webhook signature verification failed (missing secret or invalid HMAC-SHA256).');
    }
    const rawText = buf.toString('utf8');
    /** @type {unknown} */
    let payload = rawText;
    try {
      payload = JSON.parse(rawText);
    } catch {
      // Keep raw UTF-8 text if non-JSON
    }
    const headers = sanitizeInboundWebhookHeaders(input.headers);
    const eventType = resolveEventType(input.eventType, headers, payload);
    const receivedAtMs = Date.now();
    /** @type {InboundWebhookEvent} */
    const evt = {
      id: `wh_${crypto.randomBytes(6).toString('hex')}`,
      connectionId: input.connectionId,
      eventType,
      receivedAt: new Date(receivedAtMs).toISOString(),
      receivedAtMs,
      processedAt: null,
      headers,
      payload,
      bytes: buf.length,
      signatureValid: true,
      status: 'pending',
      attempts: 0,
      lastError: null,
    };

    const store = this._store();
    if (store) {
      store.insertInboundWebhookEvent({
        id: evt.id,
        connectionId: evt.connectionId,
        eventType: evt.eventType,
        headersJson: JSON.stringify(evt.headers),
        payloadJson: rawText,
        signatureValid: true,
        status: 'pending',
        attempts: 0,
        lastError: null,
        receivedAtMs,
        processedAtMs: null,
      });
      this._ingestCount += 1;
      if (this._ingestCount % 25 === 0) {
        store.pruneInboundWebhookEvents({ maxRows: this.maxEvents, retentionDays: this.retentionDays });
      }
    } else {
      this._events.unshift(evt);
      if (this._events.length > this.maxEvents) {
        this._events.length = this.maxEvents;
      }
    }

    this._eventBus.publish('connector_webhook', {
      eventId: evt.id,
      connectionId: evt.connectionId,
      eventType: evt.eventType,
      receivedAt: evt.receivedAt,
      bytes: evt.bytes,
      headers: evt.headers,
      payload: evt.payload,
    });
    return evt;
  }

  /**
   * Retrieves a single event by id.
   *
   * @param {string} id
   * @returns {InboundWebhookEvent | null}
   */
  get(id) {
    const safeId = String(id ?? '').trim();
    if (!safeId) return null;
    const store = this._store();
    if (store) {
      const row = store.getInboundWebhookEvent(safeId);
      return row ? rowToEvent(row) : null;
    }
    return this._events.find((e) => e.id === safeId) ?? null;
  }

  /**
   * Lists inbound webhook events with optional filtering.
   *
   * @param {{
   *   connectionId?: string,
   *   status?: InboundWebhookStatus | string,
   *   eventType?: string,
   *   sinceMs?: number,
   *   limit?: number,
   * }} [opts]
   * @returns {InboundWebhookEvent[]}
   */
  list(opts = {}) {
    const limit = Math.min(this.maxEvents, Math.max(1, Number(opts.limit) || 50));
    const connId = typeof opts.connectionId === 'string' ? opts.connectionId.trim() : '';
    const status = typeof opts.status === 'string' ? opts.status.trim() : '';
    const eventType = typeof opts.eventType === 'string' ? opts.eventType.trim() : '';
    const sinceMs =
      opts.sinceMs !== null && opts.sinceMs !== undefined && Number.isFinite(Number(opts.sinceMs))
        ? Math.floor(Number(opts.sinceMs))
        : null;

    const store = this._store();
    if (store) {
      return store
        .listInboundWebhookEvents({
          connectionId: connId || undefined,
          status: status || undefined,
          eventType: eventType || undefined,
          sinceMs: sinceMs ?? undefined,
          limit,
        })
        .map(rowToEvent);
    }

    return this._events
      .filter((e) => {
        if (connId && e.connectionId !== connId) return false;
        if (status && e.status !== status) return false;
        if (eventType && e.eventType !== eventType) return false;
        if (sinceMs !== null && e.receivedAtMs < sinceMs) return false;
        return true;
      })
      .slice(0, limit);
  }

  /**
   * Marks an event as acknowledged (`acked`).
   *
   * @param {string} id
   * @returns {InboundWebhookEvent | null}
   */
  ack(id) {
    const existing = this.get(id);
    if (!existing) return null;
    const processedAtMs = Date.now();
    const store = this._store();
    if (store) {
      store.updateInboundWebhookEventStatus(existing.id, {
        status: 'acked',
        attempts: existing.attempts,
        lastError: existing.lastError,
        processedAtMs,
      });
      return this.get(existing.id);
    }
    existing.status = 'acked';
    existing.processedAt = new Date(processedAtMs).toISOString();
    return existing;
  }

  /**
   * Marks an event as successfully dispatched to automation workflows.
   *
   * @param {string} id
   * @returns {InboundWebhookEvent | null}
   */
  markDispatched(id) {
    const existing = this.get(id);
    if (!existing) return null;
    const processedAtMs = Date.now();
    const attempts = existing.attempts + 1;
    const store = this._store();
    if (store) {
      store.updateInboundWebhookEventStatus(existing.id, {
        status: 'dispatched',
        attempts,
        lastError: null,
        processedAtMs,
      });
      return this.get(existing.id);
    }
    existing.status = 'dispatched';
    existing.attempts = attempts;
    existing.lastError = null;
    existing.processedAt = new Date(processedAtMs).toISOString();
    return existing;
  }

  /**
   * Marks an event as failed (or `dead_letter` once `attempts >= maxRetries`).
   *
   * @param {string} id
   * @param {string} err
   * @param {number} [maxRetries]
   * @returns {InboundWebhookEvent | null}
   */
  markFailed(id, err, maxRetries = DEFAULT_WEBHOOK_MAX_RETRIES) {
    const existing = this.get(id);
    if (!existing) return null;
    const processedAtMs = Date.now();
    const attempts = existing.attempts + 1;
    const limit = Math.max(1, Math.floor(Number(maxRetries) || DEFAULT_WEBHOOK_MAX_RETRIES));
    /** @type {InboundWebhookStatus} */
    const status = attempts >= limit ? 'dead_letter' : 'failed';
    const lastError = String(err || 'Dispatch failed').slice(0, 1000);
    const store = this._store();
    if (store) {
      store.updateInboundWebhookEventStatus(existing.id, {
        status,
        attempts,
        lastError,
        processedAtMs,
      });
      return this.get(existing.id);
    }
    existing.status = status;
    existing.attempts = attempts;
    existing.lastError = lastError;
    existing.processedAt = new Date(processedAtMs).toISOString();
    return existing;
  }

  /**
   * Re-emits a stored webhook event onto `sharedEventBus` for reprocessing.
   *
   * @param {string} id
   * @returns {InboundWebhookEvent | null}
   */
  replay(id) {
    const existing = this.get(id);
    if (!existing) return null;
    const store = this._store();
    if (store) {
      store.updateInboundWebhookEventStatus(existing.id, {
        status: 'pending',
        attempts: existing.attempts,
        lastError: null,
        processedAtMs: null,
      });
    } else {
      existing.status = 'pending';
      existing.lastError = null;
      existing.processedAt = null;
    }
    this._eventBus.publish('connector_webhook', {
      eventId: existing.id,
      connectionId: existing.connectionId,
      eventType: existing.eventType,
      receivedAt: existing.receivedAt,
      bytes: existing.bytes,
      headers: existing.headers,
      payload: existing.payload,
      replayed: true,
    });
    return this.get(existing.id);
  }

  /**
   * Prunes expired or excess persisted webhook events.
   *
   * @param {{ maxRows?: number, retentionDays?: number, nowMs?: number }} [opts]
   * @returns {number}
   */
  prune(opts = {}) {
    const store = this._store();
    if (store) {
      return store.pruneInboundWebhookEvents({
        maxRows: opts.maxRows ?? this.maxEvents,
        retentionDays: opts.retentionDays ?? this.retentionDays,
        nowMs: opts.nowMs,
      });
    }
    const maxRows = Math.max(1, Number(opts.maxRows ?? this.maxEvents));
    const before = this._events.length;
    if (this._events.length > maxRows) this._events.length = maxRows;
    return before - this._events.length;
  }
}
