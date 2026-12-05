// @ts-check
import { EventEmitter } from 'node:events';
import { redactToken } from './token-store.js';

/**
 * @typedef {'allowed' | 'denied' | 'rate_limited' | 'paused' | 'error'} AuditOutcome
 */

/**
 * @typedef {Object} ParsedRpcInfo
 * @property {string | null} rpcMethod
 * @property {string | null} toolName
 * @property {string | null} argsSummary
 * @property {string | number | null} rpcId
 */

/**
 * @typedef {Object} AuditEntry
 * @property {number} id
 * @property {string} timestamp
 * @property {string} clientIp
 * @property {string} httpMethod
 * @property {string} transport
 * @property {string} path
 * @property {string | null} rpcMethod
 * @property {string | null} toolName
 * @property {string | null} argsSummary
 * @property {number} statusCode
 * @property {number} durationMs
 * @property {AuditOutcome} outcome
 * @property {string | null} note
 */

const SENSITIVE_KEY_PATTERN = /(?:pass|secret|token|auth|cookie|key|credential|bearer|session)/i;
const MAX_ARGS_SUMMARY_LEN = 220;

/**
 * Recursively redacts sensitive keys and active tokens before formatting an argument summary.
 *
 * @param {unknown} value
 * @param {string} [activeToken]
 * @param {number} [depth]
 * @returns {unknown}
 */
function sanitizeValue(value, activeToken, depth = 0) {
  if (depth > 3) return '[...]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const clean = redactToken(value, activeToken);
    return clean.length > 100 ? `${clean.slice(0, 97)}...` : clean;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 5).map((item) => sanitizeValue(item, activeToken, depth + 1));
  }
  if (typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    const entries = Object.entries(/** @type {Record<string, unknown>} */ (value)).slice(0, 8);
    for (const [k, v] of entries) {
      out[k] = SENSITIVE_KEY_PATTERN.test(k) ? '[REDACTED]' : sanitizeValue(v, activeToken, depth + 1);
    }
    return out;
  }
  return String(value);
}

/**
 * Extracts MCP JSON-RPC metadata (method, tool name, sanitized args summary, and rpc id)
 * from a request body without ever throwing on malformed payloads.
 *
 * @param {string} bodyText
 * @param {string} [activeToken]
 * @returns {ParsedRpcInfo}
 */
export function parseMcpRpcSummary(bodyText, activeToken) {
  if (!bodyText || bodyText.trim().length === 0) {
    return { rpcMethod: null, toolName: null, argsSummary: null, rpcId: null };
  }
  try {
    const parsed = JSON.parse(bodyText);
    const item = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!item || typeof item !== 'object') {
      return { rpcMethod: null, toolName: null, argsSummary: null, rpcId: null };
    }
    const record = /** @type {Record<string, unknown>} */ (item);
    const rpcMethod = typeof record.method === 'string' ? record.method : null;
    const rawId = record.id;
    const rpcId = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;

    /** @type {string | null} */
    let toolName = null;
    /** @type {string | null} */
    let argsSummary = null;

    if (record.params && typeof record.params === 'object') {
      const params = /** @type {Record<string, unknown>} */ (record.params);
      if (typeof params.name === 'string') {
        toolName = params.name;
      }
      const argsSource = params.arguments !== undefined ? params.arguments : params;
      if (argsSource && typeof argsSource === 'object' && Object.keys(argsSource).length > 0) {
        const serialized = JSON.stringify(sanitizeValue(argsSource, activeToken));
        argsSummary =
          serialized.length > MAX_ARGS_SUMMARY_LEN
            ? `${serialized.slice(0, MAX_ARGS_SUMMARY_LEN - 3)}...`
            : serialized;
      }
    }

    return { rpcMethod, toolName, argsSummary, rpcId };
  } catch {
    return { rpcMethod: null, toolName: null, argsSummary: null, rpcId: null };
  }
}

/**
 * Bounded in-memory audit ring buffer with EventEmitter notifications for live dashboard streaming.
 */
export class AuditLog extends EventEmitter {
  /**
   * @param {number} [maxEntries]
   */
  constructor(maxEntries = 500) {
    super();
    this.maxEntries = maxEntries;
    /** @type {AuditEntry[]} */
    this._entries = [];
    this._nextId = 1;
  }

  /**
   * Appends a new redacted audit entry and broadcasts an `'entry'` event.
   *
   * @param {Omit<AuditEntry, 'id' | 'timestamp'>} data
   * @param {string} [activeToken]
   * @returns {AuditEntry}
   */
  record(data, activeToken) {
    /** @type {AuditEntry} */
    const entry = {
      id: this._nextId++,
      timestamp: new Date().toISOString(),
      clientIp: data.clientIp,
      httpMethod: data.httpMethod,
      transport: data.transport,
      path: redactToken(data.path, activeToken),
      rpcMethod: data.rpcMethod,
      toolName: data.toolName,
      argsSummary: data.argsSummary ? redactToken(data.argsSummary, activeToken) : null,
      statusCode: data.statusCode,
      durationMs: Math.max(0, Math.round(data.durationMs)),
      outcome: data.outcome,
      note: data.note ? redactToken(data.note, activeToken) : null,
    };

    this._entries.push(entry);
    if (this._entries.length > this.maxEntries) {
      this._entries.splice(0, this._entries.length - this.maxEntries);
    }

    this.emit('entry', entry);
    return entry;
  }

  /**
   * Returns recent audit entries (newest first).
   *
   * @param {number} [limit]
   * @returns {AuditEntry[]}
   */
  getRecent(limit = 100) {
    return this._entries.slice(-limit).reverse();
  }

  /**
   * Clears all stored audit entries and emits `'cleared'`.
   */
  clear() {
    this._entries = [];
    this.emit('cleared');
  }
}
