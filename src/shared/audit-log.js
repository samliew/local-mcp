// @ts-check
import { EventEmitter } from 'node:events';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { AuditStore, inferService } from './audit-store.js';
import { redactToken } from './keyring-store.js';

/**
 * @typedef {'allowed' | 'denied' | 'rate_limited' | 'paused' | 'policy_blocked' | 'approval_denied' | 'error'} AuditOutcome
 */

/**
 * @typedef {Object} ParsedRpcInfo
 * @property {string | null} rpcMethod
 * @property {string | null} toolName
 * @property {string | null} argsSummary
 * @property {string | null} [argsPayload]
 * @property {string | number | null} rpcId
 */

/**
 * @typedef {Object} AuditEntry
 * @property {number} id
 * @property {string} timestamp
 * @property {string} clientIp
 * @property {boolean} [remote]
 * @property {string} httpMethod
 * @property {string} transport
 * @property {string} path
 * @property {string | null} rpcMethod
 * @property {string | null} toolName
 * @property {string | null} argsSummary
 * @property {string | null} [argsPayload]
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
 * @property {string | null} [dbPath]
 * @property {boolean} [sqlite]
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
    re: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
    replace: '$1[REDACTED]@',
  },
  {
    re: /\b((?:https?|ftp|wss?|socks[45]?):\/\/)[^:@/\s]+@/gi,
    replace: '$1[REDACTED]@',
  },
  {
    re: /\b((?:sk|rk|pk|AIza|ya29|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|github_pat|lmcp_at|lmcp_rt|lmcp_code)[-_A-Za-z0-9]{12,})\b/g,
    replace: '[REDACTED]',
  },
  {
    re: /([?&](?:share|c|login|loginkey|token|access_token|refresh_token|apikey|api_key|auth|secret|password|passwd|code|key|sig|signature|x-amz-signature|x-amz-security-token|x-goog-signature)=)([^&#\s"'<>]+)/gi,
    replace: '$1[REDACTED]',
  },
  {
    re: /(https?:\/\/[^\s"'<>#]+)#[^\s"'<>]+/gi,
    replace: '$1#[REDACTED]',
  },
  {
    re: /(--loginkeyfile(?:=|\s+))(?:"[^"]+"|'[^']+'|\S+)/gi,
    replace: '$1[REDACTED]',
  },
];
const MAX_ARGS_SUMMARY_LEN = 220;
const MAX_ARGS_PAYLOAD_LEN = 16_384;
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

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_APPROVAL_ARGS_MAX_LEN = 200;

/**
 * Builds a deduplicated, longest-first list of literal secret needles (including URL-encoded variants).
 *
 * @param {Iterable<unknown> | null | undefined} secrets
 * @param {number} minLen
 * @returns {string[]}
 */
function buildSecretNeedles(secrets, minLen) {
  if (!secrets) return [];
  /** @type {Set<string>} */
  const set = new Set();
  for (const raw of secrets) {
    if (typeof raw !== 'string' || raw.length < minLen) continue;
    set.add(raw);
    try {
      const encoded = encodeURIComponent(raw);
      if (encoded !== raw && encoded.length >= minLen) {
        set.add(encoded);
      }
    } catch {
      // Ignore malformed lone surrogates that encodeURIComponent rejects.
    }
  }
  return [...set].sort((a, b) => b.length - a.length);
}

/**
 * Replaces every secret needle in `text` and optionally applies `redactInlineCredentials()`.
 *
 * @param {string} text
 * @param {string[]} needles
 * @param {boolean} redactInline
 * @returns {string}
 */
function scrubString(text, needles, redactInline) {
  let out = text;
  for (const needle of needles) {
    if (out.includes(needle)) {
      out = out.split(needle).join('[REDACTED]');
    }
  }
  return redactInline ? redactInlineCredentials(out) : out;
}

/**
 * Deeply scrubs secret strings (and optionally their URL-encoded forms, object keys,
 * and inline credentials) from primitives, arrays, and plain objects.
 *
 * Enforces `maxDepth` (returning `'[TRUNCATED]'` past `maxDepth`), guards against circular
 * references, and skips `__proto__`, `constructor`, and `prototype` keys.
 *
 * @param {unknown} value
 * @param {Iterable<unknown> | null | undefined} secrets
 * @param {{ minLen?: number, maxDepth?: number, scrubKeys?: boolean, redactInline?: boolean }} [options]
 * @returns {unknown}
 */
export function scrubSecretsDeep(
  value,
  secrets,
  { minLen = 4, maxDepth = 16, scrubKeys = true, redactInline = true } = {}
) {
  const effectiveMinLen = Number.isFinite(minLen) && minLen > 0 ? Math.floor(minLen) : 4;
  const effectiveMaxDepth = Number.isFinite(maxDepth) && maxDepth >= 0 ? Math.floor(maxDepth) : 16;
  const needles = buildSecretNeedles(secrets, effectiveMinLen);
  /** @type {WeakSet<object>} */
  const seen = new WeakSet();

  /**
   * @param {unknown} node
   * @param {number} depth
   * @returns {unknown}
   */
  const walk = (node, depth) => {
    if (depth > effectiveMaxDepth) return '[TRUNCATED]';
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') return scrubString(node, needles, redactInline);
    if (typeof node !== 'object') return node;
    if (node instanceof Date || node instanceof RegExp) return node;
    if (seen.has(node)) return '[CIRCULAR]';
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item) => walk(item, depth + 1));
      }
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [rawKey, rawVal] of Object.entries(/** @type {Record<string, unknown>} */ (node))) {
        if (UNSAFE_OBJECT_KEYS.has(rawKey)) continue;
        const key = scrubKeys ? scrubString(rawKey, needles, redactInline) : rawKey;
        if (UNSAFE_OBJECT_KEYS.has(key)) continue;
        out[key] = walk(rawVal, depth + 1);
      }
      return out;
    } finally {
      seen.delete(node);
    }
  };

  return walk(value, 0);
}

/**
 * Formats tool call arguments into a compact, inline-credential-redacted JSON summary
 * for approval prompts, placing `priorityKeys` first so critical short fields (e.g.
 * `maxSteps`, `screen`, `elevated`, `action`, `host`) are never truncated away by long fields.
 *
 * @param {unknown} args
 * @param {{ priorityKeys?: string[], maxLen?: number }} [options]
 * @returns {string}
 */
export function formatApprovalArgsSummary(args, { priorityKeys = [], maxLen = DEFAULT_APPROVAL_ARGS_MAX_LEN } = {}) {
  const limit = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : DEFAULT_APPROVAL_ARGS_MAX_LEN;
  /** @param {string} text */
  const cap = (text) => {
    if (text.length <= limit) return text;
    return limit <= 3 ? text.slice(0, limit) : `${text.slice(0, limit - 3)}...`;
  };

  if (args === null || args === undefined) return '{}';
  if (typeof args !== 'object') {
    return cap(redactInlineCredentials(String(args)));
  }

  /**
   * @param {unknown} node
   * @param {number} depth
   * @returns {unknown}
   */
  const sanitizeApprovalValue = (node, depth) => {
    if (depth > 4) return '[...]';
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') return redactInlineCredentials(node);
    if (typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((item) => sanitizeApprovalValue(item, depth + 1));
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (node))) {
      if (UNSAFE_OBJECT_KEYS.has(k)) continue;
      out[k] = SENSITIVE_KEY_PATTERN.test(k) ? '[REDACTED]' : sanitizeApprovalValue(v, depth + 1);
    }
    return out;
  };

  try {
    /** @type {unknown} */
    let ordered;
    if (Array.isArray(args)) {
      ordered = sanitizeApprovalValue(args, 0);
    } else {
      const record = /** @type {Record<string, unknown>} */ (args);
      /** @type {Record<string, unknown>} */
      const prioritized = {};
      /** @type {Set<string>} */
      const added = new Set();
      for (const pk of priorityKeys) {
        if (UNSAFE_OBJECT_KEYS.has(pk) || added.has(pk)) continue;
        if (!Object.prototype.hasOwnProperty.call(record, pk)) continue;
        added.add(pk);
        prioritized[pk] = SENSITIVE_KEY_PATTERN.test(pk) ? '[REDACTED]' : sanitizeApprovalValue(record[pk], 1);
      }
      for (const [k, v] of Object.entries(record)) {
        if (UNSAFE_OBJECT_KEYS.has(k) || added.has(k)) continue;
        prioritized[k] = SENSITIVE_KEY_PATTERN.test(k) ? '[REDACTED]' : sanitizeApprovalValue(v, 1);
      }
      ordered = prioritized;
    }
    return cap(JSON.stringify(ordered));
  } catch {
    return cap(redactInlineCredentials(String(args)));
  }
}

/**
 * Recursively redacts sensitive keys, inline credentials, and active tokens before formatting an argument summary or payload.
 *
 * @param {unknown} value
 * @param {string | string[]} [activeToken]
 * @param {number} [depth]
 * @param {{ maxDepth?: number, maxStr?: number, maxArray?: number, maxKeys?: number }} [limits]
 * @returns {unknown}
 */
function sanitizeValue(value, activeToken, depth = 0, limits = {}) {
  const maxDepth = limits.maxDepth ?? 3;
  const maxStr = limits.maxStr ?? 100;
  const maxArray = limits.maxArray ?? 5;
  const maxKeys = limits.maxKeys ?? 8;
  if (isRedactedLengthMarker(value)) return value;
  if (depth > maxDepth) return '[...]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const clean = redactInlineCredentials(redactToken(value, activeToken));
    return clean.length > maxStr ? `${clean.slice(0, maxStr - 3)}...` : clean;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const sliced = value.slice(0, maxArray).map((item) => sanitizeValue(item, activeToken, depth + 1, limits));
    if (value.length > maxArray) {
      sliced.push(`... (+${value.length - maxArray} more)`);
    }
    return sliced;
  }
  if (typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    const allEntries = Object.entries(/** @type {Record<string, unknown>} */ (value));
    const entries = allEntries.slice(0, maxKeys);
    for (const [k, v] of entries) {
      out[k] =
        SENSITIVE_KEY_PATTERN.test(k) && !isRedactedLengthMarker(v)
          ? '[REDACTED]'
          : sanitizeValue(v, activeToken, depth + 1, limits);
    }
    if (allEntries.length > maxKeys) {
      out._truncatedKeys = allEntries.length - maxKeys;
    }
    return out;
  }
  return String(value);
}

const FORM_INPUT_TOOL_NAMES = new Set(['browser_type', 'browser_fill_form', 'type', 'fill', 'fill_form']);
const EVAL_JS_TOOL_NAMES = new Set(['browser_evaluate', 'browser_run_code', 'browser_run_code_unsafe']);
const EVAL_JS_ARG_KEYS = new Set(['function', 'script', 'code', 'expression']);
const MAX_EVAL_JS_AUDIT_CHARS = 200;
const BATCH_STEP_TOOL_NAMES = new Set(['browser_batch_steps', 'batch_steps']);

/**
 * Truncates JavaScript code arguments for `browser_evaluate` / `browser_run_code*` to
 * `MAX_EVAL_JS_AUDIT_CHARS` (200 chars), recording full byte length alongside the preview.
 *
 * @template T
 * @param {string | null | undefined} toolName
 * @param {T} args
 * @returns {T}
 */
export function truncateEvalJsArgs(toolName, args) {
  if (!args || typeof args !== 'object') return args;
  const primaryTool = typeof toolName === 'string' ? toolName.trim().toLowerCase().split(/\s+/)[0] : '';
  if (Array.isArray(args)) {
    return /** @type {T} */ (args.map((entry) => truncateEvalJsArgs(primaryTool, entry)));
  }
  const rec = /** @type {Record<string, unknown>} */ (args);
  if (EVAL_JS_TOOL_NAMES.has(primaryTool)) {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(rec)) {
      if (EVAL_JS_ARG_KEYS.has(k.toLowerCase()) && typeof v === 'string') {
        const byteLength = Buffer.byteLength(v, 'utf8');
        if (v.length > MAX_EVAL_JS_AUDIT_CHARS) {
          out[k] = v.slice(0, MAX_EVAL_JS_AUDIT_CHARS);
          out[`${k}_truncated`] = true;
        } else {
          out[k] = v;
        }
        out[`${k}_bytes`] = byteLength;
      } else {
        out[k] = v;
      }
    }
    return /** @type {T} */ (out);
  }
  if (BATCH_STEP_TOOL_NAMES.has(primaryTool) && Array.isArray(rec.steps)) {
    /** @param {unknown} step @returns {unknown} */
    const truncateEvalStep = (step) => {
      if (!step || typeof step !== 'object') return step;
      if (Array.isArray(step)) return step.map(truncateEvalStep);
      const s = /** @type {Record<string, unknown>} */ (step);
      const sTool = typeof s.tool === 'string' ? s.tool : typeof s.action === 'string' ? s.action : '';
      const isEval = EVAL_JS_TOOL_NAMES.has(sTool.trim().toLowerCase());
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(s)) {
        if ((k === 'args' || k === 'arguments') && isEval && v && typeof v === 'object') {
          out[k] = truncateEvalJsArgs(sTool, v);
        } else if ((k === 'steps' || k === 'parallel') && Array.isArray(v)) {
          out[k] = v.map(truncateEvalStep);
        } else {
          out[k] = v;
        }
      }
      return out;
    };
    return /** @type {T} */ ({
      ...rec,
      steps: rec.steps.map(truncateEvalStep),
    });
  }
  return args;
}

/**
 * Checks whether a value is already a length-only redaction marker (`{ redacted: true, length: N }`).
 *
 * @param {unknown} val
 * @returns {boolean}
 */
function isRedactedLengthMarker(val) {
  return Boolean(
    val &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    /** @type {Record<string, unknown>} */ (val).redacted === true &&
    typeof (/** @type {Record<string, unknown>} */ (val).length) === 'number'
  );
}

/**
 * Builds a length-only redaction marker for typed form input values.
 *
 * @param {unknown} raw
 * @returns {{ redacted: true, length: number }}
 */
function toRedactedLengthMarker(raw) {
  if (isRedactedLengthMarker(raw)) {
    return /** @type {{ redacted: true, length: number }} */ (raw);
  }
  const len = typeof raw === 'string' ? raw.length : raw === null || raw === undefined ? 0 : String(raw).length;
  return { redacted: true, length: len };
}

/**
 * Redacts a single form-field entry (`{ ref, name, label, role, value, text, ... }`) with length-only values.
 *
 * @param {unknown} field
 * @returns {unknown}
 */
function redactFormFieldEntry(field) {
  if (!field || typeof field !== 'object' || Array.isArray(field)) return field;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (field))) {
    if (k === 'value' || k === 'text') {
      out[k] = toRedactedLengthMarker(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Recursively replaces raw typed form-input values (`text`, `value`, `fields[].value`, `fields[].text`)
 * with `{ redacted: true, length: value.length }` for `browser_type`, `browser_fill_form`, and
 * `browser_batch_steps` steps containing `type`/`fill`, preserving field labels, roles, and refs.
 *
 * @template T
 * @param {string | null | undefined} toolName
 * @param {T} args
 * @returns {T}
 */
export function redactFormInputArgs(toolName, args) {
  if (!args || typeof args !== 'object') return args;
  const primaryTool = typeof toolName === 'string' ? toolName.trim().toLowerCase().split(/\s+/)[0] : '';

  if (Array.isArray(args)) {
    return /** @type {T} */ (args.map((entry) => redactFormInputArgs(primaryTool, entry)));
  }

  const rec = /** @type {Record<string, unknown>} */ (args);
  if (FORM_INPUT_TOOL_NAMES.has(primaryTool)) {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'text' || k === 'value') {
        out[k] = toRedactedLengthMarker(v);
      } else if (k === 'fields' && Array.isArray(v)) {
        out[k] = v.map(redactFormFieldEntry);
      } else {
        out[k] = v;
      }
    }
    return /** @type {T} */ (out);
  }

  if (BATCH_STEP_TOOL_NAMES.has(primaryTool) || Array.isArray(rec.steps)) {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'steps' && Array.isArray(v)) {
        out[k] = v.map((step) => redactBatchStepEntry(step));
      } else {
        out[k] = v;
      }
    }
    return /** @type {T} */ (out);
  }

  return args;
}

/**
 * Redacts a single `browser_batch_steps` step (including nested parallel/child step groups).
 *
 * @param {unknown} step
 * @returns {unknown}
 */
function redactBatchStepEntry(step) {
  if (!step || typeof step !== 'object') return step;
  if (Array.isArray(step)) return step.map(redactBatchStepEntry);
  const s = /** @type {Record<string, unknown>} */ (step);
  const stepToolRaw = typeof s.tool === 'string' ? s.tool : typeof s.action === 'string' ? s.action : '';
  const stepTool = stepToolRaw.trim().toLowerCase();
  const isInputStep = FORM_INPUT_TOOL_NAMES.has(stepTool);
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if ((k === 'args' || k === 'arguments') && isInputStep) {
      out[k] = redactFormInputArgs(stepTool, v);
    } else if ((k === 'text' || k === 'value') && isInputStep) {
      out[k] = toRedactedLengthMarker(v);
    } else if (k === 'fields' && Array.isArray(v) && isInputStep) {
      out[k] = v.map(redactFormFieldEntry);
    } else if ((k === 'steps' || k === 'parallel') && Array.isArray(v)) {
      out[k] = v.map(redactBatchStepEntry);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Defense-in-depth redactor for serialized JSON audit strings (`argsSummary`, `argsPayload`).
 *
 * @param {string | null | undefined} toolName
 * @param {string | null | undefined} jsonText
 * @returns {string | null}
 */
export function redactFormInputJsonText(toolName, jsonText) {
  if (typeof jsonText !== 'string' || !jsonText) return jsonText ?? null;
  const primaryTool = typeof toolName === 'string' ? toolName.trim().toLowerCase().split(/\s+/)[0] : '';
  if (
    !FORM_INPUT_TOOL_NAMES.has(primaryTool) &&
    !BATCH_STEP_TOOL_NAMES.has(primaryTool) &&
    !EVAL_JS_TOOL_NAMES.has(primaryTool)
  ) {
    return jsonText;
  }
  const trimmed = jsonText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return jsonText;
  }
  try {
    const parsed = JSON.parse(trimmed);
    const redacted = truncateEvalJsArgs(primaryTool, redactFormInputArgs(primaryTool, parsed));
    return JSON.stringify(redacted);
  } catch {
    // Truncated JSON summary for a form-input or eval tool must never leak partial plaintext values.
    return JSON.stringify({ redacted: true, truncated: true });
  }
}

/**
 * Formats tool call arguments into both a compact redacted `argsSummary` (<= 220 chars)
 * and a fuller redacted JSON `argsPayload` (<= 16 KB) for dashboard modal inspection.
 *
 * @param {unknown} argsSource
 * @param {string | string[]} [activeToken]
 * @param {{ toolName?: string | null }} [options]
 * @returns {{ argsSummary: string | null, argsPayload: string | null }}
 */
export function formatAuditArgs(argsSource, activeToken, options = {}) {
  if (!argsSource || typeof argsSource !== 'object') {
    return { argsSummary: null, argsPayload: null };
  }
  if (!Array.isArray(argsSource) && Object.keys(argsSource).length === 0) {
    return { argsSummary: null, argsPayload: null };
  }
  try {
    const formRedacted = options.toolName
      ? truncateEvalJsArgs(options.toolName, redactFormInputArgs(options.toolName, argsSource))
      : argsSource;
    const summarySerialized = JSON.stringify(sanitizeValue(formRedacted, activeToken));
    const argsSummary =
      summarySerialized.length > MAX_ARGS_SUMMARY_LEN
        ? `${summarySerialized.slice(0, MAX_ARGS_SUMMARY_LEN - 3)}...`
        : summarySerialized;

    const payloadObj = sanitizeValue(formRedacted, activeToken, 0, {
      maxDepth: 6,
      maxStr: 2000,
      maxArray: 50,
      maxKeys: 50,
    });
    const payloadSerialized = JSON.stringify(payloadObj);
    const argsPayload =
      payloadSerialized.length > MAX_ARGS_PAYLOAD_LEN
        ? JSON.stringify({
            _truncated: true,
            _originalLength: payloadSerialized.length,
            preview: `${payloadSerialized.slice(0, MAX_ARGS_PAYLOAD_LEN - 128)}...`,
          })
        : payloadSerialized;
    return { argsSummary, argsPayload };
  } catch {
    return { argsSummary: null, argsPayload: null };
  }
}

/**
 * Extracts MCP JSON-RPC metadata (method, tool name, sanitized args summary, and rpc id)
 * from a request body without ever throwing on malformed payloads.
 *
 * @param {string | Record<string, unknown> | Array<unknown>} bodyText
 * @param {string} [activeToken]
 * @returns {ParsedRpcInfo}
 */
export function parseMcpRpcSummary(bodyText, activeToken) {
  if (!bodyText || (typeof bodyText === 'string' && bodyText.trim().length === 0)) {
    return { rpcMethod: null, toolName: null, argsSummary: null, rpcId: null };
  }
  try {
    const parsed = typeof bodyText === 'string' ? JSON.parse(bodyText) : bodyText;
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
    /** @type {string | null} */
    let argsPayload = null;

    if (record.params && typeof record.params === 'object') {
      const params = /** @type {Record<string, unknown>} */ (record.params);
      if (typeof params.name === 'string') {
        toolName = params.name;
      }
      const argsSource = params.arguments !== undefined ? params.arguments : params;
      if (argsSource && typeof argsSource === 'object' && Object.keys(argsSource).length > 0) {
        const formatted = formatAuditArgs(argsSource, activeToken, { toolName });
        argsSummary = formatted.argsSummary;
        argsPayload = formatted.argsPayload;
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

    return { rpcMethod, toolName, argsSummary, argsPayload, rpcId };
  } catch {
    return { rpcMethod: null, toolName: null, argsSummary: null, argsPayload: null, rpcId: null };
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
    const optAny = /** @type {{ dbPath?: string | null, sqlite?: boolean }} */ (opts);
    this.dbPath = optAny.dbPath ?? (optAny.sqlite && this.logDir ? path.join(this.logDir, 'audit.db') : null);
    /** @type {AuditStore | null} */
    this._store = null;
    /** @type {AuditEntry[]} */
    this._entries = [];
    this._nextId = 1;
    /** @type {Promise<void>} */
    this._writeQueue = Promise.resolve();
    this._dirEnsured = false;
    /** @type {ReturnType<typeof setInterval> | null} */
    this._pruneTimer = null;
  }

  /**
   * Initializes persistent log directory, prunes expired daily JSONL files, and hydrates
   * the most recent entries into memory so history survives restarts.
   *
   * @returns {Promise<void>}
   */
  async init() {
    if (this.dbPath && !this._store) {
      this._store = new AuditStore(this.dbPath);
      this._store.prune(this.retentionDays);
    }
    if (!this._pruneTimer && (this.dbPath || this.logDir)) {
      this._pruneTimer = setInterval(() => {
        try {
          this._store?.prune(this.retentionDays);
        } catch {
          // Ignore periodic prune failures.
        }
        if (this.logDir) {
          void this._pruneOldDailyFiles().catch(() => {});
        }
      }, 86_400_000);
      this._pruneTimer.unref?.();
    }
    if (!this.logDir) return;
    await mkdir(this.logDir, { recursive: true, mode: 0o700 });
    this._dirEnsured = true;

    const kept = await this._pruneOldDailyFiles();

    // Fast path: hydrate from indexed SQLite audit_entries instead of scanning JSONL files.
    /** @type {AuditEntry[]} */
    let tail = [];
    if (this._store && typeof this._store.getRecent === 'function') {
      try {
        const fromStore = this._store.getRecent(this.maxEntries);
        if (fromStore.length > 0) {
          tail = fromStore;
        }
      } catch {
        // Fall back to JSONL tailing if SQLite hydration fails.
      }
    }

    // Fallback: hydrate from the last 2 daily files using a bounded tail buffer
    const recentFiles = tail.length === 0 ? kept.slice(-2) : [];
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
      ...(typeof data.remote === 'boolean' ? { remote: data.remote } : {}),
      httpMethod: data.httpMethod,
      transport: data.transport,
      path: redactToken(data.path, activeToken ?? undefined),
      rpcMethod: data.rpcMethod,
      toolName: data.toolName,
      argsSummary: data.argsSummary
        ? redactInlineCredentials(
            redactToken(redactFormInputJsonText(data.toolName, data.argsSummary) ?? '', activeToken ?? undefined)
          )
        : null,
      argsPayload: data.argsPayload
        ? redactInlineCredentials(
            redactToken(redactFormInputJsonText(data.toolName, data.argsPayload) ?? '', activeToken ?? undefined)
          )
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
    try {
      this._store?.insert(entry);
    } catch {
      // Best-effort SQLite persistence; do not abort audit emission or request handling.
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
          this._drainPendingToQueue(logDir);
        });
      }
    }

    this.emit('entry', entry);
    return entry;
  }

  /**
   * Synchronously moves buffered JSONL lines onto `_writeQueue` so `flush()` awaits them reliably.
   *
   * @param {string} [logDirOverride]
   */
  _drainPendingToQueue(logDirOverride) {
    const logDir = logDirOverride ?? this.logDir;
    const batch = this._pendingLines;
    this._pendingLines = new Map();
    if (!logDir || !batch || batch.size === 0) return;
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
  }

  /**
   * Flushes any pending disk JSONL writes (used in tests and graceful shutdown).
   *
   * @returns {Promise<void>}
   */
  async flush() {
    this._flushScheduled = false;
    this._drainPendingToQueue();
    try {
      this._store?.flush?.();
    } catch {
      // Ignore flush error on closed store.
    }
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
   * Exports stored audit entries as JSONL or CSV for dashboard download, with optional filters.
   *
   * @param {'jsonl' | 'csv'} format
   * @param {import('./audit-store.js').AuditQueryFilter} [filter]
   * @returns {string}
   */
  exportEntries(format, filter) {
    const hasFilter =
      filter &&
      typeof filter === 'object' &&
      Object.values(filter).some((v) => v !== undefined && v !== null && v !== '');
    const entries = hasFilter ? this.query({ ...filter, limit: filter.limit ?? 50_000 }).entries : this._entries;
    if (format === 'csv') {
      const header =
        'id,timestamp,outcome,statusCode,clientIp,httpMethod,transport,path,rpcMethod,toolName,argsSummary,durationMs,note';
      const rows = entries.map((e) =>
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
    return `${entries.map((e) => JSON.stringify(e)).join('\n')}${entries.length ? '\n' : ''}`;
  }

  /**
   * Queries audit entries with optional faceted filters (uses SQLite store when initialized,
   * otherwise filters the in-memory ring buffer).
   *
   * @param {import('./audit-store.js').AuditQueryFilter} [filter]
   * @returns {{ entries: AuditEntry[], total: number }}
   */
  query(filter = {}) {
    if (this._store) {
      return this._store.query(filter);
    }
    let rows = [...this._entries].reverse();
    if (filter.service && filter.service !== 'all') {
      const svc = filter.service.toLowerCase();
      rows = rows.filter((e) => inferService(e.toolName, e.path) === svc);
    }
    if (filter.tool) {
      const needle = filter.tool.toLowerCase();
      rows = rows.filter((e) => (e.toolName || '').toLowerCase().includes(needle));
    }
    if (filter.outcome && filter.outcome !== 'all') {
      rows = rows.filter((e) => e.outcome === filter.outcome);
    }
    if (filter.status) {
      const code = Number(filter.status);
      if (Number.isInteger(code)) {
        rows = rows.filter((e) => e.statusCode === code);
      } else if (filter.status === 'error') {
        rows = rows.filter((e) => e.statusCode >= 400 || e.outcome !== 'allowed');
      } else if (filter.status === 'ok') {
        rows = rows.filter((e) => e.statusCode < 400 && e.outcome === 'allowed');
      }
    }
    if (filter.from) {
      rows = rows.filter((e) => e.timestamp >= /** @type {string} */ (filter.from));
    }
    if (filter.to) {
      rows = rows.filter((e) => e.timestamp <= /** @type {string} */ (filter.to));
    }
    if (filter.q) {
      const needle = filter.q.toLowerCase();
      rows = rows.filter((e) =>
        `${e.toolName || ''} ${e.argsSummary || ''} ${e.argsPayload || ''} ${e.note || ''} ${e.path || ''}`
          .toLowerCase()
          .includes(needle)
      );
    }
    const offset = Math.max(0, Number(filter.offset ?? 0));
    const limit = Math.min(500, Math.max(1, Number(filter.limit ?? 100)));
    return { entries: rows.slice(offset, offset + limit), total: rows.length };
  }

  /**
   * Prunes expired daily JSONL files and returns kept filenames sorted ascending.
   *
   * @returns {Promise<string[]>}
   */
  async _pruneOldDailyFiles() {
    if (!this.logDir) return [];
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
    return kept;
  }

  /**
   * Returns hourly telemetry rollups from the SQLite store (empty if persistence is disabled).
   *
   * @param {number} [hours]
   * @param {string} [service]
   * @returns {import('./audit-store.js').TelemetryRollupRow[]}
   */
  queryTelemetryHistory(hours = 24, service) {
    return this._store ? this._store.queryTelemetryHistory(hours, service) : [];
  }

  /**
   * Returns per-tool telemetry aggregates from the SQLite store (empty if persistence is disabled).
   *
   * @param {{ hours?: number, service?: string, limit?: number }} [options]
   * @returns {import('./audit-store.js').ToolTelemetryResult}
   */
  /**
   * Computes exact p50/p95/p99 latency percentiles from the backing SQLite `AuditStore`.
   *
   * @param {{ service?: string, sinceIso?: string, limit?: number }} [options]
   */
  /**
   * @param {{ service?: string, sinceIso?: string, limit?: number }} [options]
   */
  getLatencyPercentiles(options = {}) {
    if (!this._store) {
      return { count: 0, p50: 0, p95: 0, p99: 0, avg: 0, max: 0 };
    }
    return this._store.getLatencyPercentiles(options);
  }

  /**
   * @param {{ hours?: number, service?: string, limit?: number }} [options]
   */
  queryToolTelemetry(options = {}) {
    const rawHours = Number(options?.hours ?? 24);
    const hours = Number.isFinite(rawHours) ? Math.min(720, Math.max(1, rawHours)) : 24;
    if (!this._store) {
      return { hours, totalCalls: 0, totalErrors: 0, tools: [] };
    }
    return this._store.queryToolTelemetry(options);
  }

  /**
   * Clears all in-memory and SQLite audit entries and emits `'cleared'`.
   */
  clear() {
    this._entries = [];
    this._pendingLines?.clear();
    this._store?.clear();
    this.emit('cleared');
  }

  /**
   * Closes the SQLite store cleanly on shutdown.
   */
  close() {
    if (this._pruneTimer) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
    this._store?.close();
    this._store = null;
  }
}
