// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const MIN_GRANT_DURATION_MS = 60_000; // 1 minute
export const MAX_GRANT_DURATION_MS = 3_600_000; // 60 minutes
export const DEFAULT_GRANT_DURATION_MS = 15 * 60_000; // 15 minutes
export const MAX_ACTIVE_GRANTS = 50;
export const MAX_PREVIEW_BYTES = 65_536; // 64 KiB cap for approval preview payloads
const MAX_PREVIEW_FIELDS = 40;
const VALID_PREVIEW_KINDS = new Set(['diff', 'sql', 'structured']);

const PREVIEW_SECRET_PATTERNS = [
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /((?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key|client[_-]?secret)\s*[:=]\s*["']?)([^\s"'`,;\r\n]{4,})(["']?)/gi,
];

const PEM_BEGIN_PREFIX = '-----BEGIN ';
const PEM_END_PREFIX = '-----END ';
const PEM_KEY_SUFFIX = 'PRIVATE KEY-----';

/**
 * Finds the next valid `-----END [A-Z0-9 ]*PRIVATE KEY-----` footer at or after `from`.
 *
 * @param {string} input
 * @param {number} from
 * @returns {{ start: number, end: number } | null}
 */
function findNextValidPemEnd(input, from) {
  let searchFrom = from;
  while (searchFrom < input.length) {
    const endStart = input.indexOf(PEM_END_PREFIX, searchFrom);
    if (endStart === -1) return null;
    const footerEnd = input.indexOf(PEM_KEY_SUFFIX, endStart + PEM_END_PREFIX.length);
    if (footerEnd === -1) return null;
    const endLabel = input.slice(endStart + PEM_END_PREFIX.length, footerEnd);
    if (/^[A-Z0-9 ]*$/.test(endLabel)) {
      return { start: endStart, end: footerEnd + PEM_KEY_SUFFIX.length };
    }
    searchFrom = endStart + PEM_END_PREFIX.length;
  }
  return null;
}

/**
 * Redacts PEM private key blocks using linear-time indexOf scanning to avoid regex backtracking
 * or quadratic rescanning on crafted inputs.
 *
 * @param {string} input
 * @returns {string}
 */
function redactPemPrivateKeys(input) {
  let out = '';
  let cursor = 0;
  /** @type {{ start: number, end: number } | null | undefined} */
  let nextValidEnd;
  while (cursor < input.length) {
    const start = input.indexOf(PEM_BEGIN_PREFIX, cursor);
    if (start === -1) {
      out += input.slice(cursor);
      break;
    }
    const headerEnd = input.indexOf(PEM_KEY_SUFFIX, start + PEM_BEGIN_PREFIX.length);
    if (headerEnd === -1) {
      out += input.slice(cursor);
      break;
    }
    const label = input.slice(start + PEM_BEGIN_PREFIX.length, headerEnd);
    if (!/^[A-Z0-9 ]*$/.test(label)) {
      out += input.slice(cursor, start + PEM_BEGIN_PREFIX.length);
      cursor = start + PEM_BEGIN_PREFIX.length;
      continue;
    }
    const bodyStart = headerEnd + PEM_KEY_SUFFIX.length;
    if (nextValidEnd === undefined || (nextValidEnd !== null && nextValidEnd.start < bodyStart)) {
      nextValidEnd = findNextValidPemEnd(input, bodyStart);
    }
    if (nextValidEnd === null) {
      out += input.slice(cursor);
      break;
    }
    out += input.slice(cursor, start) + '[REDACTED PRIVATE KEY]';
    cursor = nextValidEnd.end;
  }
  return out;
}

/**
 * Redacts common secret tokens and credentials from approval preview text before queueing or SSE broadcast.
 *
 * @param {string} input
 * @returns {string}
 */
export function redactPreviewText(input) {
  let out = redactPemPrivateKeys(String(input ?? ''));
  for (let i = 0; i < PREVIEW_SECRET_PATTERNS.length; i += 1) {
    const re = PREVIEW_SECRET_PATTERNS[i];
    if (i === 0) {
      out = out.replace(re, '$1 [REDACTED]');
    } else if (i === PREVIEW_SECRET_PATTERNS.length - 1) {
      out = out.replace(re, '$1[REDACTED]$3');
    } else {
      out = out.replace(re, '[REDACTED]');
    }
  }
  return out;
}

/**
 * Truncates a UTF-8 string to at most `maxBytes` bytes without splitting surrogate pairs.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = lo;
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return { text: text.slice(0, cut), truncated: true };
}

/**
 * Validates, redacts, and size-caps an optional structured preview payload for an approval request.
 *
 * @param {unknown} raw
 * @returns {ApprovalPreview | null}
 */
export function sanitizeApprovalPreview(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const kind = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : '';
  if (!VALID_PREVIEW_KINDS.has(kind)) return null;

  let truncated = Boolean(obj.truncated);
  /** @type {ApprovalPreview} */
  const out = { kind: /** @type {'diff' | 'sql' | 'structured'} */ (kind) };

  if (typeof obj.title === 'string' && obj.title.trim()) {
    out.title = redactPreviewText(obj.title.trim()).slice(0, 200);
  }
  if (typeof obj.filePath === 'string' && obj.filePath.trim()) {
    out.filePath = redactPreviewText(obj.filePath.trim()).slice(0, 500);
  }
  if (typeof obj.language === 'string' && obj.language.trim()) {
    out.language = obj.language.trim().toLowerCase().slice(0, 40);
  }

  let budget = MAX_PREVIEW_BYTES;
  if (typeof obj.unifiedDiff === 'string' && obj.unifiedDiff.length > 0) {
    const redacted = redactPreviewText(obj.unifiedDiff);
    const capped = truncateUtf8(redacted, budget);
    out.unifiedDiff = capped.text;
    if (capped.truncated) truncated = true;
    budget = Math.max(0, budget - Buffer.byteLength(capped.text, 'utf8'));
  }

  if (typeof obj.sql === 'string' && obj.sql.length > 0) {
    if (budget <= 0) {
      truncated = true;
    } else {
      const redacted = redactPreviewText(obj.sql);
      const capped = truncateUtf8(redacted, budget);
      out.sql = capped.text;
      if (capped.truncated) truncated = true;
      budget = Math.max(0, budget - Buffer.byteLength(capped.text, 'utf8'));
    }
  }

  if (obj.fields && typeof obj.fields === 'object') {
    /** @type {Record<string, string>} */
    const cleanFields = {};
    let count = 0;
    /** @type {Array<[string, unknown]>} */
    const rawEntries = Array.isArray(obj.fields)
      ? obj.fields
          .filter((item) => item && typeof item === 'object' && typeof (/** @type {any} */ (item).label) === 'string')
          .map((item) => [String(/** @type {any} */ (item).label), /** @type {any} */ (item).value])
      : Object.entries(/** @type {Record<string, unknown>} */ (obj.fields));
    for (const [k, v] of rawEntries) {
      if (count >= MAX_PREVIEW_FIELDS || budget <= 0) {
        truncated = true;
        break;
      }
      const key = String(k).trim().slice(0, 100);
      if (!key) continue;
      const valRedacted = redactPreviewText(typeof v === 'string' ? v : JSON.stringify(v ?? ''));
      const capped = truncateUtf8(valRedacted, Math.min(2048, budget));
      cleanFields[key] = capped.text;
      if (capped.truncated) truncated = true;
      budget = Math.max(0, budget - Buffer.byteLength(key, 'utf8') - Buffer.byteLength(capped.text, 'utf8'));
      count += 1;
    }
    if (count > 0) {
      out.fields = cleanFields;
    }
  }

  if (truncated) {
    out.truncated = true;
  }
  return out;
}

/**
 * @typedef {Object} ApprovalPreview
 * @property {'diff' | 'sql' | 'structured'} kind
 * @property {string} [title]
 * @property {string} [filePath]
 * @property {string} [language]
 * @property {string} [unifiedDiff]
 * @property {string} [sql]
 * @property {Record<string, string>} [fields]
 * @property {boolean} [truncated]
 */

/**
 * @typedef {Object} PendingApprovalSnapshot
 * @property {string} id
 * @property {string} toolName
 * @property {string | null} argsSummary
 * @property {string} clientIp
 * @property {string} scopeKey
 * @property {boolean} grantable
 * @property {number} [maxGrantTtlMs]
 * @property {string} requestedAt
 * @property {number} expiresAt
 * @property {number} remainingMs
 * @property {boolean} [elevated]
 * @property {string} [badge]
 * @property {ApprovalPreview | null} [preview]
 */

/**
 * @typedef {Object} ApprovalGrantSnapshot
 * @property {string} id
 * @property {string} toolName
 * @property {string} scopeKey
 * @property {string} createdAt
 * @property {number} expiresAt
 * @property {number} remainingMs
 * @property {number} uses
 * @property {number | null} maxUses
 */

/**
 * @typedef {Object} GrantOptions
 * @property {number} durationMs
 * @property {number | null} [maxUses]
 */

/**
 * @typedef {Object} ApprovalResult
 * @property {boolean} approved
 * @property {string} reason
 * @property {string} [grantId]
 */

/**
 * @typedef {Object} InternalApprovalItem
 * @property {string} id
 * @property {string} toolName
 * @property {string | null} argsSummary
 * @property {string} clientIp
 * @property {string} scopeKey
 * @property {boolean} grantable
 * @property {number | undefined} maxGrantTtlMs
 * @property {string} requestedAt
 * @property {number} expiresAt
 * @property {boolean} elevated
 * @property {string | undefined} badge
 * @property {ApprovalPreview | null} preview
 * @property {ReturnType<typeof setTimeout>} timer
 * @property {() => void} cleanupAbort
 * @property {(result: ApprovalResult) => void} resolve
 */

/**
 * @typedef {Object} InternalApprovalGrant
 * @property {string} id
 * @property {string} toolName
 * @property {string} scopeKey
 * @property {string} createdAt
 * @property {number} expiresAt
 * @property {number} uses
 * @property {number | null} maxUses
 */

/**
 * Holds high-risk MCP tool calls pending interactive Approve/Deny from the local dashboard,
 * with optional scoped, time-boxed approval grants bound to `(toolName, scopeKey)`.
 * Supports `AbortSignal` cancellation when the remote HTTP client disconnects mid-wait.
 */
export class ApprovalQueue extends EventEmitter {
  /**
   * @param {() => number} [now]
   */
  constructor(now = () => Date.now()) {
    super();
    this._now = now;
    /** @type {Map<string, InternalApprovalItem>} */
    /** @type {AsyncLocalStorage<{ runId: string, stepId: string, toolName?: string, scopeKey?: string }>} */
    this._workflowGrantAls = new AsyncLocalStorage();
    this._pending = new Map();
    /** @type {Map<string, InternalApprovalGrant>} */
    this._grants = new Map();
  }

  /**
   * Executes `fn` within a verified Local Automation workflow approval grant context so
   * already-approved workflow write steps do not trigger duplicate per-step prompts.
   *
   * @template T
   * @param {{ runId: string, stepId: string, toolName?: string, scopeKey?: string }} grant
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  runWithWorkflowGrant(grant, fn) {
    return this._workflowGrantAls.run(grant, fn);
  }

  /**
   * Enqueues a tool call for operator decision and resolves once approved, denied, aborted, or timed out.
   * When `grantable !== false` and a non-expired grant matches `(toolName, scopeKey)`, resolves immediately
   * with `{ approved: true, grantId }` while emitting `'grant_used'`.
   *
   * @param {{
   *   toolName: string,
   *   argsSummary: string | null,
   *   clientIp: string,
   *   timeoutMs: number,
   *   signal?: AbortSignal,
   *   scopeKey?: string,
   *   grantable?: boolean,
   *   maxGrantTtlMs?: number,
   *   elevated?: boolean,
   *   badge?: string,
   *   preview?: ApprovalPreview | null,
   * }} request
   * @returns {Promise<ApprovalResult>}
   */
  requestApproval(request) {
    if (request.signal?.aborted) {
      return Promise.resolve({ approved: false, reason: 'Client disconnected.' });
    }

    const wfGrant = this._workflowGrantAls.getStore();
    if (
      wfGrant &&
      !request.elevated &&
      typeof wfGrant.toolName === 'string' &&
      wfGrant.toolName.length > 0 &&
      wfGrant.toolName === request.toolName &&
      (wfGrant.scopeKey === undefined || wfGrant.scopeKey === request.scopeKey)
    ) {
      return Promise.resolve({
        approved: true,
        reason: `Pre-approved by workflow run ${wfGrant.runId} (step ${wfGrant.stepId}).`,
      });
    }

    const rawScopeKey = typeof request.scopeKey === 'string' ? request.scopeKey.trim() : '';
    const scopeKey = rawScopeKey
      ? rawScopeKey.length > 200
        ? `${rawScopeKey.slice(0, 180)}:${crypto.createHash('sha256').update(rawScopeKey).digest('hex').slice(0, 16)}`
        : rawScopeKey
      : `tool:${request.toolName}`;
    const grantable = request.grantable !== false;
    const maxGrantTtlMs =
      typeof request.maxGrantTtlMs === 'number' && Number.isFinite(request.maxGrantTtlMs) && request.maxGrantTtlMs > 0
        ? Math.min(MAX_GRANT_DURATION_MS, Math.max(1, Math.round(request.maxGrantTtlMs)))
        : undefined;

    if (grantable) {
      const matchedGrant = this._findMatchingGrant(request.toolName, scopeKey);
      if (matchedGrant) {
        matchedGrant.uses += 1;
        const snapshot = this._toGrantSnapshot(matchedGrant);
        if (matchedGrant.maxUses !== null && matchedGrant.uses >= matchedGrant.maxUses) {
          this._grants.delete(matchedGrant.id);
          this.emit('grant_revoked', { id: matchedGrant.id, reason: 'Grant max uses reached.' });
        }
        this.emit('grant_used', {
          ...snapshot,
          clientIp: request.clientIp,
          argsSummary: request.argsSummary,
        });
        return Promise.resolve({
          approved: true,
          reason: `Auto-approved by active grant (${matchedGrant.id}).`,
          grantId: matchedGrant.id,
        });
      }
    }

    if (this._pending.size >= 100) {
      return Promise.resolve({ approved: false, reason: 'Approval queue is full (max 100 pending requests).' });
    }

    const id = crypto.randomBytes(8).toString('hex');
    const now = this._now();
    const timeoutMs = Math.max(50, request.timeoutMs);
    const expiresAt = now + timeoutMs;
    const requestedAt = new Date(now).toISOString();
    const elevated = Boolean(request.elevated);
    const badge =
      typeof request.badge === 'string' && request.badge.trim() ? request.badge.trim().slice(0, 40) : undefined;
    const preview = sanitizeApprovalPreview(request.preview);

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._settle(id, { approved: false, reason: 'Operator approval timed out.' });
      }, timeoutMs);

      const onAbort = () => {
        this._settle(id, { approved: false, reason: 'Client disconnected before approval.' });
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });

      /** @type {InternalApprovalItem} */
      const item = {
        id,
        toolName: request.toolName,
        argsSummary: request.argsSummary,
        clientIp: request.clientIp,
        scopeKey,
        grantable,
        maxGrantTtlMs,
        requestedAt,
        expiresAt,
        elevated,
        badge,
        preview,
        timer,
        cleanupAbort: () => {
          request.signal?.removeEventListener('abort', onAbort);
        },
        resolve,
      };
      this._pending.set(id, item);
      this.emit('requested', this._toSnapshot(item));
    });
  }

  /**
   * Resolves a pending approval request by ID (invoked by the local dashboard or localhost operator).
   * When `approved === true` and `grantOptions.durationMs` is provided for a grantable item,
   * mints a scoped, time-boxed grant for `(toolName, scopeKey)`.
   *
   * @param {string} id
   * @param {boolean} approved
   * @param {string} [reason]
   * @param {GrantOptions} [grantOptions]
   * @returns {boolean} True if the approval ID was found and resolved.
   */
  decide(id, approved, reason, grantOptions) {
    const item = this._pending.get(id);
    if (!item) return false;

    /** @type {string | undefined} */
    let mintedGrantId;
    if (
      approved &&
      item.grantable &&
      grantOptions &&
      typeof grantOptions.durationMs === 'number' &&
      !Number.isNaN(grantOptions.durationMs) &&
      (Number.isFinite(grantOptions.durationMs) || item.maxGrantTtlMs !== undefined)
    ) {
      const hasCap = item.maxGrantTtlMs !== undefined;
      const ceiling = hasCap ? Math.min(MAX_GRANT_DURATION_MS, item.maxGrantTtlMs) : MAX_GRANT_DURATION_MS;
      const rawDuration = Number.isFinite(grantOptions.durationMs) ? Math.round(grantOptions.durationMs) : ceiling;
      const durationMs = hasCap
        ? Math.max(1, Math.min(ceiling, rawDuration))
        : Math.min(MAX_GRANT_DURATION_MS, Math.max(MIN_GRANT_DURATION_MS, rawDuration));
      /** @type {number | null} */
      let maxUses = null;
      if (grantOptions.maxUses !== undefined && grantOptions.maxUses !== null) {
        if (!Number.isInteger(grantOptions.maxUses) || grantOptions.maxUses < 1) {
          throw new RangeError('grantOptions.maxUses must be a positive integer.');
        }
        maxUses = Math.min(100, grantOptions.maxUses);
      }
      const grant = this._createGrant(item.toolName, item.scopeKey, durationMs, maxUses);
      mintedGrantId = grant.id;
    }

    return this._settle(id, {
      approved: Boolean(approved),
      reason: reason ?? (approved ? 'Approved by operator.' : 'Denied by operator.'),
      ...(mintedGrantId ? { grantId: mintedGrantId } : {}),
    });
  }

  /**
   * Immediately rejects all pending approvals and revokes all active grants
   * (e.g. on Pause Kill-Switch, service restart, or shutdown).
   *
   * @param {string} reason
   */
  rejectAll(reason) {
    for (const id of [...this._pending.keys()]) {
      this._settle(id, { approved: false, reason });
    }
    this.revokeAllGrants(reason);
  }

  /**
   * Returns all currently waiting approval requests for the dashboard.
   *
   * @returns {PendingApprovalSnapshot[]}
   */
  getPending() {
    /** @type {PendingApprovalSnapshot[]} */
    const out = [];
    for (const item of this._pending.values()) {
      out.push(this._toSnapshot(item));
    }
    return out;
  }

  /**
   * Returns all currently active (non-expired) scoped approval grants.
   *
   * @returns {ApprovalGrantSnapshot[]}
   */
  listGrants() {
    this._pruneExpiredGrants();
    /** @type {ApprovalGrantSnapshot[]} */
    const out = [];
    for (const grant of this._grants.values()) {
      out.push(this._toGrantSnapshot(grant));
    }
    return out;
  }

  /**
   * Revokes a single active approval grant by ID.
   *
   * @param {string} grantId
   * @param {string} [reason]
   * @returns {boolean} True if the grant existed and was revoked.
   */
  revokeGrant(grantId, reason = 'Revoked by operator.') {
    this._pruneExpiredGrants();
    const existed = this._grants.delete(grantId);
    if (existed) {
      this.emit('grant_revoked', { id: grantId, reason });
    }
    return existed;
  }

  /**
   * Revokes all active approval grants immediately.
   *
   * @param {string} [reason]
   * @returns {number} Count of revoked grants.
   */
  revokeAllGrants(reason = 'All grants revoked.') {
    this._pruneExpiredGrants();
    const count = this._grants.size;
    if (count > 0) {
      this._grants.clear();
      this.emit('grants_cleared', { revoked: count, reason });
    }
    return count;
  }

  /**
   * @param {string} toolName
   * @param {string} scopeKey
   * @param {number} durationMs
   * @param {number | null} maxUses
   * @returns {InternalApprovalGrant}
   */
  _createGrant(toolName, scopeKey, durationMs, maxUses) {
    this._pruneExpiredGrants();
    // Replace any existing grant for the exact same (toolName, scopeKey)
    for (const [existingId, existing] of this._grants.entries()) {
      if (existing.toolName === toolName && existing.scopeKey === scopeKey) {
        this._grants.delete(existingId);
      }
    }
    while (this._grants.size >= MAX_ACTIVE_GRANTS) {
      const oldestId = this._grants.keys().next().value;
      if (oldestId === undefined) break;
      this._grants.delete(oldestId);
    }

    const now = this._now();
    /** @type {InternalApprovalGrant} */
    const grant = {
      id: `gr_${crypto.randomBytes(6).toString('hex')}`,
      toolName,
      scopeKey,
      createdAt: new Date(now).toISOString(),
      expiresAt: now + durationMs,
      uses: 0,
      maxUses,
    };
    this._grants.set(grant.id, grant);
    this.emit('grant_created', this._toGrantSnapshot(grant));
    return grant;
  }

  /**
   * @param {string} toolName
   * @param {string} scopeKey
   * @returns {InternalApprovalGrant | null}
   */
  _findMatchingGrant(toolName, scopeKey) {
    this._pruneExpiredGrants();
    for (const grant of this._grants.values()) {
      if (grant.toolName === toolName && grant.scopeKey === scopeKey) {
        return grant;
      }
    }
    return null;
  }

  _pruneExpiredGrants() {
    const now = this._now();
    for (const [id, grant] of this._grants.entries()) {
      if (grant.expiresAt <= now) {
        this._grants.delete(id);
      }
    }
  }

  /**
   * @param {InternalApprovalItem} item
   * @returns {PendingApprovalSnapshot}
   */
  _toSnapshot(item) {
    return {
      id: item.id,
      toolName: item.toolName,
      argsSummary: item.argsSummary,
      clientIp: item.clientIp,
      scopeKey: item.scopeKey,
      grantable: item.grantable,
      ...(item.maxGrantTtlMs !== undefined ? { maxGrantTtlMs: item.maxGrantTtlMs } : {}),
      requestedAt: item.requestedAt,
      expiresAt: item.expiresAt,
      remainingMs: Math.max(0, item.expiresAt - this._now()),
      ...(item.elevated ? { elevated: true } : {}),
      ...(item.badge ? { badge: item.badge } : {}),
      ...(item.preview ? { preview: item.preview } : {}),
    };
  }

  /**
   * @param {InternalApprovalGrant} grant
   * @returns {ApprovalGrantSnapshot}
   */
  _toGrantSnapshot(grant) {
    return {
      id: grant.id,
      toolName: grant.toolName,
      scopeKey: grant.scopeKey,
      createdAt: grant.createdAt,
      expiresAt: grant.expiresAt,
      remainingMs: Math.max(0, grant.expiresAt - this._now()),
      uses: grant.uses,
      maxUses: grant.maxUses,
    };
  }

  /**
   * @param {string} id
   * @param {ApprovalResult} result
   * @returns {boolean}
   */
  _settle(id, result) {
    const item = this._pending.get(id);
    if (!item) return false;
    this._pending.delete(id);
    clearTimeout(item.timer);
    item.cleanupAbort();
    item.resolve(result);
    this.emit('resolved', { id, toolName: item.toolName, ...result });
    return true;
  }
}
