// @ts-check
import crypto from 'node:crypto';
import { sharedEventBus } from '../shared/internal-event-bus.js';

export const MAX_INBOUND_WEBHOOK_EVENTS = 200;
export const MAX_INBOUND_WEBHOOK_BYTES = 64 * 1024;

/**
 * @typedef {Object} InboundWebhookEvent
 * @property {string} id
 * @property {string} connectionId
 * @property {string} receivedAt
 * @property {Record<string, string>} headers
 * @property {unknown} payload
 * @property {number} bytes
 */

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
 * Bounded ring buffer of HMAC-verified inbound webhook events for `local-connector`.
 */
export class InboundWebhookQueue {
  /**
   * @param {{ maxEvents?: number, eventBus?: import('../shared/internal-event-bus.js').InternalEventBus }} [options]
   */
  constructor(options = {}) {
    this.maxEvents = options.maxEvents ?? MAX_INBOUND_WEBHOOK_EVENTS;
    this._eventBus = options.eventBus ?? sharedEventBus;
    /** @type {InboundWebhookEvent[]} */
    this._events = [];
  }

  /**
   * Verifies HMAC signature, enforces 64 KiB payload cap, enqueues the event,
   * and emits `connector_webhook` on the internal event bus.
   *
   * @param {{
   *   connectionId: string,
   *   rawBody: string | Buffer,
   *   secret: string | null | undefined,
   *   signatureHeader: string | null | undefined,
   *   headers?: Record<string, string>,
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
    /** @type {InboundWebhookEvent} */
    const evt = {
      id: `wh_${crypto.randomBytes(6).toString('hex')}`,
      connectionId: input.connectionId,
      receivedAt: new Date().toISOString(),
      headers: input.headers ?? {},
      payload,
      bytes: buf.length,
    };
    this._events.unshift(evt);
    if (this._events.length > this.maxEvents) {
      this._events.length = this.maxEvents;
    }
    this._eventBus.publish('connector_webhook', {
      eventId: evt.id,
      connectionId: evt.connectionId,
      receivedAt: evt.receivedAt,
      bytes: evt.bytes,
      payload: evt.payload,
    });
    return evt;
  }

  /**
   * Lists recent inbound webhook events, optionally filtered by connectionId.
   *
   * @param {{ connectionId?: string, limit?: number }} [opts]
   * @returns {InboundWebhookEvent[]}
   */
  list(opts = {}) {
    const limit = Math.min(this.maxEvents, Math.max(1, Number(opts.limit) || 50));
    const connId = typeof opts.connectionId === 'string' ? opts.connectionId.trim() : '';
    return this._events.filter((e) => !connId || e.connectionId === connId).slice(0, limit);
  }
}
