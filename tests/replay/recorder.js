// @ts-check
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * @typedef {{
 *   extraVolatileKeys?: string[],
 *   normalizeRequestIds?: boolean,
 * }} NormalizeOptions
 *
 * @typedef {{
 *   kind: 'mcp_exchange',
 *   seq: number,
 *   request: Record<string, unknown>,
 *   response: Record<string, unknown>,
 *   meta?: Record<string, unknown>,
 * }} McpExchangeEntry
 *
 * @typedef {{
 *   kind: 'mcp_notification',
 *   seq: number,
 *   notification: Record<string, unknown>,
 *   meta?: Record<string, unknown>,
 * }} McpNotificationEntry
 *
 * @typedef {{
 *   kind: 'task_agent_llm_turn',
 *   seq: number,
 *   serviceId: string,
 *   request: Record<string, unknown>,
 *   response: Record<string, unknown>,
 * }} TaskAgentLlmTurnEntry
 *
 * @typedef {{
 *   kind: 'task_agent_tool_call',
 *   seq: number,
 *   name: string,
 *   arguments: Record<string, unknown>,
 *   ok: boolean,
 *   result?: unknown,
 *   error?: string,
 * }} TaskAgentToolCallEntry
 *
 * @typedef {{
 *   kind: 'task_agent_summary',
 *   seq: number,
 *   summary: string,
 *   steps: number,
 *   toolCallsCount: number,
 * }} TaskAgentSummaryEntry
 *
 * @typedef {McpExchangeEntry | McpNotificationEntry | TaskAgentLlmTurnEntry | TaskAgentToolCallEntry | TaskAgentSummaryEntry} ReplayEntry
 */

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TIMESTAMP_KEYS = new Set([
  'timestamp',
  'createdAt',
  'updatedAt',
  'created_at',
  'updated_at',
  'startedAt',
  'finishedAt',
  'expiresAt',
  'expires_at',
  'ts',
]);

const DURATION_KEYS = new Set(['latencyMs', 'latency_ms', 'durationMs', 'duration_ms']);

const EPHEMERAL_ID_KEYS = new Set([
  'requestId',
  'request_id',
  'sessionId',
  'session_id',
  'runId',
  'run_id',
  'callId',
  'call_id',
]);

/**
 * Recursively normalizes volatile fields in JSON-serializable values so recorded
 * sessions and replayed responses can be compared deterministically.
 * Does not mutate the input value.
 *
 * @param {unknown} value
 * @param {NormalizeOptions} [opts]
 * @param {string} [currentKey]
 * @param {string} [parentKey]
 * @param {boolean} [isEnvelopeRoot]
 * @returns {unknown}
 */
export function normalizeForReplay(value, opts = {}, currentKey = '', parentKey = '', isEnvelopeRoot = true) {
  const extraKeys = opts.extraVolatileKeys ? new Set(opts.extraVolatileKeys) : null;
  const normalizeRequestIds = opts.normalizeRequestIds ?? true;

  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    if (parentKey === 'clientInfo' && currentKey === 'version') return '<client_version>';
    if (parentKey === 'serverInfo' && currentKey === 'version') return '<server_version>';
    if (TIMESTAMP_KEYS.has(currentKey) || extraKeys?.has(currentKey)) return '<timestamp>';
    if (EPHEMERAL_ID_KEYS.has(currentKey)) return '<id>';
    if (ISO_TIMESTAMP_RE.test(value)) return '<iso_timestamp>';
    if (UUID_RE.test(value)) return '<uuid>';
    return value;
  }

  if (typeof value === 'number') {
    if (DURATION_KEYS.has(currentKey)) return 0;
    if (TIMESTAMP_KEYS.has(currentKey)) return '<timestamp>';
    if (normalizeRequestIds && isEnvelopeRoot && currentKey === 'id') return '<request_id>';
    return value;
  }

  if (typeof value === 'boolean') return value;

  if (Array.isArray(value)) {
    return value.map((item) => normalizeForReplay(item, opts, '', currentKey, false));
  }

  if (typeof value === 'object') {
    const src = /** @type {Record<string, unknown>} */ (value);
    const hasJsonRpcEnvelope = typeof src.jsonrpc === 'string';
    /** @type {Record<string, unknown>} */
    const out = {};
    const keys = Object.keys(src).sort();
    for (const key of keys) {
      const val = src[key];
      if (val === undefined) continue;
      if (currentKey === 'clientInfo' && key === 'version') {
        out[key] = '<client_version>';
      } else if (currentKey === 'serverInfo' && key === 'version') {
        out[key] = '<server_version>';
      } else if (normalizeRequestIds && hasJsonRpcEnvelope && key === 'id' && val !== null) {
        out[key] = '<request_id>';
      } else if (extraKeys?.has(key)) {
        out[key] = '<volatile>';
      } else {
        out[key] = normalizeForReplay(val, opts, key, currentKey, false);
      }
    }
    return out;
  }

  return String(value);
}

/**
 * Serializes replay entries as deterministic JSONL (one JSON object per line, trailing newline).
 *
 * @param {ReplayEntry[]} entries
 * @returns {string}
 */
export function serializeJsonl(entries) {
  if (entries.length === 0) return '';
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

/**
 * Parses a JSONL string into replay entries, throwing with line context on invalid JSON.
 *
 * @param {string} text
 * @returns {ReplayEntry[]}
 */
export function parseJsonl(text) {
  /** @type {ReplayEntry[]} */
  const entries = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected a JSON object');
      }
      entries.push(/** @type {ReplayEntry} */ (parsed));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSONL at line ${i + 1}: ${msg}`);
    }
  }
  return entries;
}

/**
 * Writes replay entries to disk as JSONL, creating parent directories if needed.
 *
 * @param {string} filePath
 * @param {ReplayEntry[]} entries
 * @returns {Promise<void>}
 */
export async function writeJsonlFile(filePath, entries) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, serializeJsonl(entries), 'utf8');
}

/**
 * Lightweight JSONL transport recorder for MCP JSON-RPC sessions.
 */
export class McpTransportRecorder {
  /**
   * @param {NormalizeOptions} [normalizeOpts]
   */
  constructor(normalizeOpts = {}) {
    /** @type {NormalizeOptions} */
    this._normalizeOpts = normalizeOpts;
    /** @type {Array<McpExchangeEntry | McpNotificationEntry>} */
    this._entries = [];
    this._seq = 0;
  }

  /**
   * Records a normalized MCP JSON-RPC request/response exchange.
   *
   * @param {{
   *   request: Record<string, unknown>,
   *   response: Record<string, unknown>,
   *   meta?: Record<string, unknown>,
   * }} exchange
   * @returns {McpExchangeEntry}
   */
  recordExchange(exchange) {
    this._seq += 1;
    /** @type {McpExchangeEntry} */
    const entry = {
      kind: 'mcp_exchange',
      seq: this._seq,
      request: /** @type {Record<string, unknown>} */ (normalizeForReplay(exchange.request, this._normalizeOpts)),
      response: /** @type {Record<string, unknown>} */ (normalizeForReplay(exchange.response, this._normalizeOpts)),
      ...(exchange.meta
        ? { meta: /** @type {Record<string, unknown>} */ (normalizeForReplay(exchange.meta, this._normalizeOpts)) }
        : {}),
    };
    this._entries.push(entry);
    return entry;
  }

  /**
   * Records a normalized MCP JSON-RPC notification.
   *
   * @param {{
   *   notification: Record<string, unknown>,
   *   meta?: Record<string, unknown>,
   * }} item
   * @returns {McpNotificationEntry}
   */
  recordNotification(item) {
    this._seq += 1;
    /** @type {McpNotificationEntry} */
    const entry = {
      kind: 'mcp_notification',
      seq: this._seq,
      notification: /** @type {Record<string, unknown>} */ (normalizeForReplay(item.notification, this._normalizeOpts)),
      ...(item.meta
        ? { meta: /** @type {Record<string, unknown>} */ (normalizeForReplay(item.meta, this._normalizeOpts)) }
        : {}),
    };
    this._entries.push(entry);
    return entry;
  }

  /**
   * Wraps a JSON-RPC request handler so every call is recorded transparently.
   *
   * @param {(request: Record<string, unknown>) => Promise<Record<string, unknown> | null>} handler
   * @returns {(request: Record<string, unknown>) => Promise<Record<string, unknown> | null>}
   */
  wrapHandler(handler) {
    return async (request) => {
      const response = await handler(request);
      if (response === null) {
        this.recordNotification({ notification: request });
      } else {
        this.recordExchange({ request, response });
      }
      return response;
    };
  }

  /**
   * @returns {Array<McpExchangeEntry | McpNotificationEntry>}
   */
  getEntries() {
    return [...this._entries];
  }

  /**
   * @returns {string}
   */
  toJsonl() {
    return serializeJsonl(this._entries);
  }

  /**
   * @param {string} filePath
   * @returns {Promise<void>}
   */
  async save(filePath) {
    await writeJsonlFile(filePath, this._entries);
  }
}

/**
 * Lightweight JSONL recorder for `*_run_task` Task Agent loops backed by `LlmProviderRouter`.
 */
export class TaskAgentRecorder {
  /**
   * @param {NormalizeOptions} [normalizeOpts]
   */
  constructor(normalizeOpts = {}) {
    /** @type {NormalizeOptions} */
    this._normalizeOpts = normalizeOpts;
    /** @type {Array<TaskAgentLlmTurnEntry | TaskAgentToolCallEntry | TaskAgentSummaryEntry>} */
    this._entries = [];
    this._seq = 0;
  }

  /**
   * Wraps an `LlmProviderRouter`-compatible object to record every `completeWithFallback` call.
   *
   * @param {{ completeWithFallback: (req: any, signal?: AbortSignal, opts?: any) => Promise<any> }} router
   * @returns {{ completeWithFallback: (req: any, signal?: AbortSignal, opts?: any) => Promise<any> }}
   */
  wrapLlmRouter(router) {
    return {
      completeWithFallback: async (req, signal, opts) => {
        const response = await router.completeWithFallback(req, signal, opts);
        this._seq += 1;
        /** @type {TaskAgentLlmTurnEntry} */
        const entry = {
          kind: 'task_agent_llm_turn',
          seq: this._seq,
          serviceId: typeof opts?.serviceId === 'string' ? opts.serviceId : 'unknown',
          request: /** @type {Record<string, unknown>} */ (normalizeForReplay(req, this._normalizeOpts)),
          response: /** @type {Record<string, unknown>} */ (normalizeForReplay(response, this._normalizeOpts)),
        };
        this._entries.push(entry);
        return response;
      },
    };
  }

  /**
   * Wraps a Task Agent `executeTool` callback to record tool inputs and outputs/errors.
   *
   * @param {(name: string, args: Record<string, unknown>) => Promise<unknown>} executor
   * @returns {(name: string, args: Record<string, unknown>) => Promise<unknown>}
   */
  wrapToolExecutor(executor) {
    return async (name, args) => {
      const normalizedArgs = /** @type {Record<string, unknown>} */ (normalizeForReplay(args, this._normalizeOpts));
      try {
        const result = await executor(name, args);
        this._seq += 1;
        this._entries.push({
          kind: 'task_agent_tool_call',
          seq: this._seq,
          name,
          arguments: normalizedArgs,
          ok: true,
          result: normalizeForReplay(result, this._normalizeOpts),
        });
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this._seq += 1;
        this._entries.push({
          kind: 'task_agent_tool_call',
          seq: this._seq,
          name,
          arguments: normalizedArgs,
          ok: false,
          error: message,
        });
        throw err;
      }
    };
  }

  /**
   * Records the final summary produced by `runLlmToolLoop`.
   *
   * @param {{ summary: string, steps: number, toolCalls: Array<unknown> }} result
   * @returns {TaskAgentSummaryEntry}
   */
  recordSummary(result) {
    this._seq += 1;
    /** @type {TaskAgentSummaryEntry} */
    const entry = {
      kind: 'task_agent_summary',
      seq: this._seq,
      summary: result.summary,
      steps: result.steps,
      toolCallsCount: result.toolCalls.length,
    };
    this._entries.push(entry);
    return entry;
  }

  /**
   * @returns {Array<TaskAgentLlmTurnEntry | TaskAgentToolCallEntry | TaskAgentSummaryEntry>}
   */
  getEntries() {
    return [...this._entries];
  }

  /**
   * @returns {string}
   */
  toJsonl() {
    return serializeJsonl(this._entries);
  }

  /**
   * @param {string} filePath
   * @returns {Promise<void>}
   */
  async save(filePath) {
    await writeJsonlFile(filePath, this._entries);
  }
}
