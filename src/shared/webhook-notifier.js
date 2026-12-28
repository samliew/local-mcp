// @ts-check
import crypto from 'node:crypto';
import { pinnedFetch } from './ssrf-guard.js';

export const VALID_WEBHOOK_TYPES = /** @type {const} */ (['ntfy', 'discord', 'telegram', 'slack', 'generic']);
export const VALID_WEBHOOK_EVENTS = /** @type {const} */ ([
  'approval_requested',
  'tunnel_failed',
  'job_completed',
  'service_crashed',
  'rate_limited',
  'auth_failed',
  'token_rotated',
  'update_available',
]);

const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
const DEFAULT_WEBHOOK_COOLDOWN_MS = 10_000;
const MAX_WEBHOOK_RESPONSE_BYTES = 64 * 1024;

/**
 * @typedef {'ntfy' | 'discord' | 'telegram' | 'slack' | 'generic'} WebhookTargetType
 */

/**
 * @typedef {'approval_requested' | 'tunnel_failed' | 'job_completed' | 'service_crashed' | 'rate_limited' | 'auth_failed' | 'token_rotated' | 'update_available' | 'test'} WebhookEventName
 */

/**
 * @typedef {Object} WebhookTargetConfig
 * @property {string} id
 * @property {WebhookTargetType} type
 * @property {string} url
 * @property {string} [chatId]
 * @property {string} [secret]
 * @property {boolean} [enabled]
 */

/**
 * @typedef {Object} WebhookNotifierSettings
 * @property {boolean} enabled
 * @property {Array<(typeof VALID_WEBHOOK_EVENTS)[number]>} events
 * @property {WebhookTargetConfig[]} targets
 */

/**
 * Redacts embedded tokens, query strings, and Telegram bot tokens from a webhook URL or error string.
 *
 * @param {string} text
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function redactWebhookText(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 4) {
      out = out.split(s).join('[REDACTED]');
      const encoded = encodeURIComponent(s);
      if (encoded !== s) {
        out = out.split(encoded).join('[REDACTED]');
      }
    }
  }
  // Redact Telegram bot tokens in URLs (including percent-encoded tokens)
  out = out.replace(/\/bot(?:%[0-9A-Fa-f]{2}|[0-9A-Za-z:_-])+/g, '/bot[REDACTED]');
  // Redact Discord webhook tokens in URLs
  out = out.replace(/(\/api\/webhooks\/\d+\/)[^/\s?]+/g, '$1[REDACTED]');
  // Redact query strings / hashes
  out = out.replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, '$1?[REDACTED]');
  return out;
}

/**
 * Strips ASCII control characters (except newline for message body) and caps length.
 * When `asciiOnly` is true, strips characters outside printable ASCII (`0x20–0x7E`)
 * so HTTP header values never throw `TypeError: ByteString`.
 *
 * @param {string} value
 * @param {number} maxLen
 * @param {boolean} allowNewlines
 * @param {boolean} [asciiOnly]
 * @returns {string}
 */
function sanitizeAlertText(value, maxLen, allowNewlines, asciiOnly = false) {
  let out = '';
  const src = String(value ?? '');
  for (let i = 0; i < src.length && out.length < maxLen; i++) {
    const code = src.charCodeAt(i);
    if (code === 10 && allowNewlines) {
      out += '\n';
    } else if (code >= 32 && code !== 127 && (!asciiOnly || code <= 0x7e)) {
      out += src[i];
    }
  }
  return out.trim();
}

/**
 * Builds the outbound HTTP POST URL, headers, and body for a webhook target.
 *
 * @param {WebhookTargetConfig} target
 * @param {{ event: WebhookEventName, title: string, message: string, timestamp?: string }} alert
 * @returns {{ url: string, headers: Record<string, string>, body: string }}
 */
export function buildWebhookRequest(target, alert) {
  const title = sanitizeAlertText(alert.title || 'Local MCP Alert', 120, false);
  const message = sanitizeAlertText(alert.message || '', 500, true);
  const timestamp = alert.timestamp || new Date().toISOString();

  if (target.type === 'ntfy') {
    const url = String(target.url || '').trim();
    if (!url) throw new Error('ntfy target requires a topic URL.');
    /** @type {Record<string, string>} */
    const headers = {
      'content-type': 'text/plain; charset=utf-8',
      title: sanitizeAlertText(title, 120, false, true) || 'Local MCP Alert',
      priority: alert.event === 'approval_requested' ? '4' : alert.event === 'tunnel_failed' ? '4' : '3',
    };
    if (target.secret && target.secret.trim()) {
      headers.authorization = `Bearer ${target.secret.trim()}`;
    }
    return { url, headers, body: message || title };
  }

  if (target.type === 'slack') {
    const url = String(target.url || '').trim();
    if (!url) throw new Error('Slack target requires a webhook URL.');
    const body = JSON.stringify({
      text: message
        ? `*${title}*
${message}`
        : `*${title}*`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: message
              ? `*${title}*
${message}
_Event: \`${alert.event}\` • ${timestamp}_`
              : `*${title}*
_Event: \`${alert.event}\` • ${timestamp}_`,
          },
        },
      ],
    });
    return {
      url,
      headers: { 'content-type': 'application/json' },
      body,
    };
  }

  if (target.type === 'discord') {
    const url = String(target.url || '').trim();
    if (!url) throw new Error('Discord target requires a webhook URL.');
    const color =
      alert.event === 'tunnel_failed' ? 0xef4444 : alert.event === 'approval_requested' ? 0xf59e0b : 0x22c55e;
    const body = JSON.stringify({
      embeds: [
        {
          title,
          description: message || title,
          color,
          timestamp,
          footer: { text: `local-mcp • ${alert.event}` },
        },
      ],
    });
    return {
      url,
      headers: { 'content-type': 'application/json' },
      body,
    };
  }

  if (target.type === 'telegram') {
    const token = String(target.secret || '').trim();
    const chatId = String(target.chatId || '').trim();
    if (!token) throw new Error('Telegram target requires a bot token in secret.');
    if (!chatId) throw new Error('Telegram target requires a chatId.');
    if (target.url) {
      let parsedTg;
      try {
        parsedTg = new URL(String(target.url));
      } catch {
        throw new Error('Telegram target URL must be https://api.telegram.org.');
      }
      if (parsedTg.protocol !== 'https:' || parsedTg.hostname.toLowerCase() !== 'api.telegram.org') {
        throw new Error('Telegram target URL must be pinned to https://api.telegram.org.');
      }
    }
    const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
    const body = JSON.stringify({
      chat_id: chatId,
      text: message ? `${title}\n${message}` : title,
      disable_web_page_preview: true,
    });
    return {
      url,
      headers: { 'content-type': 'application/json' },
      body,
    };
  }

  // generic JSON webhook with optional HMAC-SHA256 signature
  const url = String(target.url || '').trim();
  if (!url) throw new Error('Generic webhook target requires a URL.');
  const body = JSON.stringify({
    event: alert.event,
    title,
    message,
    timestamp,
    source: 'local-mcp',
  });
  /** @type {Record<string, string>} */
  const headers = { 'content-type': 'application/json' };
  if (target.secret && target.secret.trim()) {
    const sig = crypto.createHmac('sha256', target.secret.trim()).update(body).digest('hex');
    headers['x-lmcp-signature'] = `sha256=${sig}`;
  }
  return { url, headers, body };
}

/**
 * Opt-in SSRF-hardened webhook alert dispatcher for `ntfy`, `discord`, `telegram`, and `generic` targets.
 * Uses `pinnedFetch` (`undici`) with zero redirects, 5s timeout, per-(target, eventKey) cooldown,
 * and fire-and-forget dispatch so MCP requests are never blocked.
 */
export class WebhookNotifier {
  /**
   * @param {{
   *   settings?: WebhookNotifierSettings,
   *   cooldownMs?: number,
   *   timeoutMs?: number,
   *   fetchFn?: typeof pinnedFetch,
   *   now?: () => number,
   *   log?: (msg: string) => void,
   * }} [options]
   */
  constructor(options = {}) {
    /** @type {WebhookNotifierSettings} */
    this._settings = options.settings ?? { enabled: false, events: [...VALID_WEBHOOK_EVENTS], targets: [] };
    this._cooldownMs = options.cooldownMs ?? DEFAULT_WEBHOOK_COOLDOWN_MS;
    this._timeoutMs = options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    this._fetchFn = options.fetchFn ?? pinnedFetch;
    this._now = options.now ?? (() => Date.now());
    this._log = options.log ?? (() => {});
    /** @type {Map<string, number>} */
    this._lastSentByKey = new Map();
  }

  /**
   * Updates live webhook settings without restarting the daemon.
   *
   * @param {WebhookNotifierSettings | undefined} settings
   */
  updateSettings(settings) {
    this._settings = settings ?? { enabled: false, events: [...VALID_WEBHOOK_EVENTS], targets: [] };
  }

  /**
   * Dispatches an alert asynchronously (fire-and-forget) to all enabled targets subscribed to `event`.
   *
   * @param {'approval_requested' | 'tunnel_failed' | 'job_completed'} event
   * @param {string} eventKey
   * @param {string} title
   * @param {string} message
   */
  notify(event, eventKey, title, message) {
    if (!this._settings.enabled) return;
    if (!Array.isArray(this._settings.events) || !this._settings.events.includes(event)) return;
    const targets = (this._settings.targets ?? []).filter((t) => t && t.enabled !== false);
    if (targets.length === 0) return;

    const now = this._now();
    for (const target of targets) {
      const throttleKey = `${target.id}:${eventKey}`;
      const last = this._lastSentByKey.get(throttleKey) ?? 0;
      if (now - last < this._cooldownMs) continue;
      this._recordThrottle(throttleKey, now);

      void this._deliver(target, { event, title, message, timestamp: new Date(now).toISOString() }).then((res) => {
        if (!res.ok) {
          this._log(`[webhooks] Failed to deliver ${event} to ${target.type} (${target.id}): ${res.error}`);
        }
      });
    }
  }

  /**
   * Sends a test alert to a specific target (by `targetId` or ad-hoc target object) or all enabled targets.
   *
   * @param {{ targetId?: string, target?: WebhookTargetConfig }} [opts]
   * @returns {Promise<{ ok: boolean, results: Array<{ id: string, type: string, ok: boolean, status?: number, error?: string }> }>}
   */
  async sendTest(opts = {}) {
    /** @type {WebhookTargetConfig[]} */
    let targets;
    if (opts.target) {
      targets = [opts.target];
    } else if (opts.targetId) {
      const found = (this._settings.targets ?? []).find((t) => t.id === opts.targetId);
      if (!found) {
        return {
          ok: false,
          results: [{ id: opts.targetId, type: 'unknown', ok: false, error: 'Webhook target not found.' }],
        };
      }
      targets = [found];
    } else {
      targets = (this._settings.targets ?? []).filter((t) => t && t.enabled !== false);
    }

    if (targets.length === 0) {
      return {
        ok: false,
        results: [{ id: 'none', type: 'none', ok: false, error: 'No enabled webhook targets configured.' }],
      };
    }

    const timestamp = new Date(this._now()).toISOString();
    const results = await Promise.all(
      targets.map((target) =>
        this._deliver(target, {
          event: 'test',
          title: 'Local MCP Test Alert',
          message: 'Webhook alert delivery is configured and working.',
          timestamp,
        })
      )
    );
    return {
      ok: results.every((r) => r.ok),
      results,
    };
  }

  /**
   * @param {WebhookTargetConfig} target
   * @param {{ event: WebhookEventName, title: string, message: string, timestamp: string }} alert
   * @returns {Promise<{ id: string, type: string, ok: boolean, status?: number, error?: string }>}
   */
  async _deliver(target, alert) {
    const secrets = target.secret ? [target.secret] : [];
    try {
      const req = buildWebhookRequest(target, alert);
      const res = await this._fetchFn(req.url, {
        method: 'POST',
        headers: req.headers,
        body: req.body,
        timeoutMs: this._timeoutMs,
        maxBytes: MAX_WEBHOOK_RESPONSE_BYTES,
        maxRedirects: 0,
      });
      const ok = res.status >= 200 && res.status < 300;
      return {
        id: target.id,
        type: target.type,
        ok,
        status: res.status,
        ...(!ok ? { error: `HTTP ${res.status}` } : {}),
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      return {
        id: target.id,
        type: target.type,
        ok: false,
        error: redactWebhookText(rawMsg, secrets),
      };
    }
  }

  /**
   * @param {string} key
   * @param {number} now
   */
  _recordThrottle(key, now) {
    if (this._lastSentByKey.size >= 128) {
      for (const [k, ts] of this._lastSentByKey) {
        if (now - ts >= this._cooldownMs) {
          this._lastSentByKey.delete(k);
        }
      }
      while (this._lastSentByKey.size >= 128) {
        const oldest = this._lastSentByKey.keys().next().value;
        if (oldest === undefined) break;
        this._lastSentByKey.delete(oldest);
      }
    }
    this._lastSentByKey.set(key, now);
  }
}
