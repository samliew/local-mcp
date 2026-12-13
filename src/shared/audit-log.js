// @ts-check
import { EventEmitter } from 'node:events';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { redactToken } from './keyring-store.js';

/**
 * @typedef {'allowed' | 'denied' | 'rate_limited' | 'paused' | 'policy_blocked' | 'approval_denied' | 'error'} AuditOutcome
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

/**
 * @typedef {Object} AuditLogOptions
 * @property {number} [maxEntries]
 * @property {string | null} [logDir]
 * @property {number} [retentionDays]
 */

const SENSITIVE_KEY_PATTERN = /(?:pass|secret|token|auth|cookie|key|credential|bearer|session)/i;
const INLINE_CREDENTIAL_PATTERNS = [
  {
    re: /\b(password|passwd|pass|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token)\b(\s*(?:is|=|:)\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`|[^\s,;'"`]+)/gi,
    replace: '$1$2[REDACTED]',
  },
  {
    re: /\b(bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
    replace: '$1[REDACTED]',
  },
  {
    re: /\b((?:sk|rk|pk|AIza|ya29|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|github_pat|lmcp_at|lmcp_rt|lmcp_code)[-_A-Za-z0-9]{12,})\b/g,
    replace: '[REDACTED]',
  },
];
const MAX_ARGS_SUMMARY_LEN = 220;
const DAILY_LOG_PATTERN = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * Redacts inline credential patterns (e.g. `password is 123`, `api_key=abc`, `sk-...`) inside free-text strings.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactInlineCredentials(text) {
  let out = text;
  for (const pat of INLINE_CREDENTIAL_PATTERNS) {
    out = out.replace(pat.re, pat.replace);
  }
  return out;
}

/**
 * Recursively redacts sensitive keys, inline credentials, and active tokens before formatting an argument summary.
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
    const clean = redactInlineCredentials(redactToken(value, activeToken));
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
    const items = (Array.isArray(parsed) ? parsed : [parsed]).filter(
      (entry) => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
    );
    if (items.length === 0) {
      return { rpcMethod: null, toolName: null, argsSummary: null, rpcId: null };
    }
    const records = /** @type {Array<Record<string, unknown>>} */ (items);
    const toolCallRecords = records.filter((rec) => rec.method === 'tools/call');
    const record = toolCallRecords[0] ?? records[0];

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
          serialized.length > MAX_ARGS_SUMMARY_LEN ? `${serialized.slice(0, MAX_ARGS_SUMMARY_LEN - 3)}...` : serialized;
      }
    }

    if (toolCallRecords.length > 0) {
      /** @type {string[]} */
      const toolNames = [];
      for (const tc of toolCallRecords) {
        if (tc.params && typeof tc.params === 'object') {
          const name = /** @type {Record<string, unknown>} */ (tc.params).name;
          if (typeof name === 'string' && name) {
            toolNames.push(name);
          }
        }
      }
      if (toolNames.length > 1) {
        toolName = `${toolNames[0]} (+${toolNames.length - 1})`;
      } else if (toolNames.length === 1) {
        toolName = toolNames[0];
      }
    }

    return { rpcMethod, toolName, argsSummary, rpcId };
  } catch {
    return { rpcMethod: null, toolName: null, argsSummary: null, rpcId: null };
  }
}

/**
 * Escapes a single CSV cell safely and neutralizes spreadsheet formula injection
 * (leading `=`, `+`, `-`, `@`, `\t`, `\r`).
 *
 * @param {unknown} val
 * @returns {string}
 */
function csvCell(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Bounded in-memory audit ring buffer with optional daily-rotated JSONL persistence
 * and EventEmitter notifications for live dashboard streaming.
 */
export class AuditLog extends EventEmitter {
  /**
   * @param {number | AuditLogOptions} [optionsOrMax]
   */
  constructor(optionsOrMax = 500) {
    super();
    const opts = typeof optionsOrMax === 'number' ? { maxEntries: optionsOrMax } : optionsOrMax;
    this.maxEntries = opts.maxEntries ?? 500;
    this.logDir = opts.logDir ?? null;
    this.retentionDays = opts.retentionDays ?? 14;
    /** @type {AuditEntry[]} */
    this._entries = [];
    this._nextId = 1;
    /** @type {Promise<void>} */
    this._writeQueue = Promise.resolve();
    this._dirEnsured = false;
  }

  /**
   * Initializes persistent log directory, prunes expired daily JSONL files, and hydrates
   * the most recent entries into memory so history survives restarts.
   *
   * @returns {Promise<void>}
   */
  async init() {
    if (!this.logDir) return;
    await mkdir(this.logDir, { recursive: true, mode: 0o700 });
    this._dirEnsured = true;

    const files = (await readdir(this.logDir)).filter((f) => DAILY_LOG_PATTERN.test(f)).sort();
    const cutoffMs = Date.now() - this.retentionDays * 86_400_000;

    /** @type {string[]} */
    const kept = [];
    for (const file of files) {
      const m = DAILY_LOG_PATTERN.exec(file);
      if (!m) continue;
      const fileDateMs = Date.parse(`${m[1]}T00:00:00Z`);
      if (Number.isFinite(fileDateMs) && fileDateMs < cutoffMs) {
        try {
          await unlink(path.join(this.logDir, file));
        } catch {
          // Ignore races on cleanup.
        }
      } else {
        kept.push(file);
      }
    }

    // Hydrate from the last 2 daily files using a bounded tail buffer
    const recentFiles = kept.slice(-2);
    /** @type {AuditEntry[]} */
    const tail = [];
    for (const file of recentFiles) {
      try {
        const rl = createInterface({
          input: createReadStream(path.join(this.logDir, file), { encoding: 'utf8' }),
          crlfDelay: Infinity,
        });
        for await (const rawLine of rl) {
          const line = rawLine.trim();
          if (!line) continue;
          try {
            const parsed = /** @type {AuditEntry} */ (JSON.parse(line));
            if (parsed && typeof parsed.timestamp === 'string') {
              tail.push(parsed);
              if (tail.length > this.maxEntries) {
                tail.shift();
              }
            }
          } catch {
            // Skip malformed JSONL lines.
          }
        }
      } catch {
        // Ignore unreadable file.
      }
    }

    this._entries = tail;
    let maxId = 0;
    for (const e of tail) {
      if (typeof e.id === 'number' && e.id > maxId) maxId = e.id;
    }
    this._nextId = maxId + 1;
  }

  /**
   * Appends a new redacted audit entry, queues async JSONL write (if enabled), and emits `'entry'`.
   *
   * @param {Omit<AuditEntry, 'id' | 'timestamp'>} data
   * @param {string | string[] | null} [activeToken]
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
      path: redactToken(data.path, activeToken ?? undefined),
      rpcMethod: data.rpcMethod,
      toolName: data.toolName,
      argsSummary: data.argsSummary
        ? redactInlineCredentials(redactToken(data.argsSummary, activeToken ?? undefined))
        : null,
      statusCode: data.statusCode,
      durationMs: Math.max(0, Math.round(data.durationMs)),
      outcome: data.outcome,
      note: data.note ? redactInlineCredentials(redactToken(data.note, activeToken ?? undefined)) : null,
    };

    this._entries.push(entry);
    if (this._entries.length > this.maxEntries) {
      this._entries.splice(0, this._entries.length - this.maxEntries);
    }

    if (this.logDir) {
      const logDir = this.logDir;
      const day = entry.timestamp.slice(0, 10);
      const filePath = path.join(logDir, `audit-${day}.jsonl`);
      const line = `${JSON.stringify(entry)}\n`;
      if (!this._pendingLines) this._pendingLines = new Map();
      this._pendingLines.set(filePath, (this._pendingLines.get(filePath) ?? '') + line);
      if (!this._flushScheduled) {
        this._flushScheduled = true;
        queueMicrotask(() => {
          this._flushScheduled = false;
          const batch = this._pendingLines;
          this._pendingLines = new Map();
          if (!batch || batch.size === 0) return;
          this._writeQueue = this._writeQueue
            .then(async () => {
              if (!this._dirEnsured) {
                await mkdir(logDir, { recursive: true, mode: 0o700 });
                this._dirEnsured = true;
              }
              for (const [targetPath, chunk] of batch.entries()) {
                try {
                  await appendFile(targetPath, chunk, { encoding: 'utf8', mode: 0o600 });
                } catch (err) {
                  if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') {
                    await mkdir(logDir, { recursive: true, mode: 0o700 });
                    this._dirEnsured = true;
                    await appendFile(targetPath, chunk, { encoding: 'utf8', mode: 0o600 });
                  } else {
                    throw err;
                  }
                }
              }
            })
            .catch(() => {});
        });
      }
    }

    this.emit('entry', entry);
    return entry;
  }

  /**
   * Flushes any pending disk JSONL writes (used in tests and graceful shutdown).
   *
   * @returns {Promise<void>}
   */
  async flush() {
    await this._writeQueue;
  }

  /**
   * Returns recent audit entries (newest first).
   *
   * @param {number} [limit]
   * @returns {AuditEntry[]}
   */
  getRecent(limit = 100) {
    if (!Number.isFinite(limit) || limit <= 0) {
      return [];
    }
    return this._entries.slice(-limit).reverse();
  }

  /**
   * Exports stored audit entries as JSONL or CSV for dashboard download.
   *
   * @param {'jsonl' | 'csv'} format
   * @returns {string}
   */
  exportEntries(format) {
    if (format === 'csv') {
      const header =
        'id,timestamp,outcome,statusCode,clientIp,httpMethod,transport,path,rpcMethod,toolName,argsSummary,durationMs,note';
      const rows = this._entries.map((e) =>
        [
          e.id,
          e.timestamp,
          e.outcome,
          e.statusCode,
          e.clientIp,
          e.httpMethod,
          e.transport,
          e.path,
          e.rpcMethod ?? '',
          e.toolName ?? '',
          e.argsSummary ?? '',
          e.durationMs,
          e.note ?? '',
        ]
          .map(csvCell)
          .join(',')
      );
      return rows.length ? `${header}\n${rows.join('\n')}\n` : `${header}\n`;
    }
    return `${this._entries.map((e) => JSON.stringify(e)).join('\n')}${this._entries.length ? '\n' : ''}`;
  }

  /**
   * Clears all in-memory audit entries and emits `'cleared'`.
   */
  clear() {
    this._entries = [];
    this.emit('cleared');
  }
}
