// @ts-check
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const MIN_GRANT_DURATION_MS = 60_000; // 1 minute
export const MAX_GRANT_DURATION_MS = 3_600_000; // 60 minutes
export const DEFAULT_GRANT_DURATION_MS = 15 * 60_000; // 15 minutes
export const MAX_ACTIVE_GRANTS = 50;

/**
 * @typedef {Object} PendingApprovalSnapshot
 * @property {string} id
 * @property {string} toolName
 * @property {string | null} argsSummary
 * @property {string} clientIp
 * @property {string} scopeKey
 * @property {boolean} grantable
 * @property {string} requestedAt
 * @property {number} expiresAt
 * @property {number} remainingMs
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
 * @property {string} requestedAt
 * @property {number} expiresAt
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
    this._pending = new Map();
    /** @type {Map<string, InternalApprovalGrant>} */
    this._grants = new Map();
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
   * }} request
   * @returns {Promise<ApprovalResult>}
   */
  requestApproval(request) {
    if (request.signal?.aborted) {
      return Promise.resolve({ approved: false, reason: 'Client disconnected.' });
    }

    const scopeKey =
      typeof request.scopeKey === 'string' && request.scopeKey.trim()
        ? request.scopeKey.trim().slice(0, 200)
        : `tool:${request.toolName}`;
    const grantable = request.grantable !== false;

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
        requestedAt,
        expiresAt,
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
    if (approved && item.grantable && grantOptions && Number.isFinite(grantOptions.durationMs)) {
      const durationMs = Math.min(
        MAX_GRANT_DURATION_MS,
        Math.max(MIN_GRANT_DURATION_MS, Math.round(grantOptions.durationMs))
      );
      const maxUses =
        grantOptions.maxUses !== undefined &&
        grantOptions.maxUses !== null &&
        Number.isInteger(grantOptions.maxUses) &&
        grantOptions.maxUses >= 1
          ? Math.min(100, grantOptions.maxUses)
          : null;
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
      requestedAt: item.requestedAt,
      expiresAt: item.expiresAt,
      remainingMs: Math.max(0, item.expiresAt - this._now()),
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
