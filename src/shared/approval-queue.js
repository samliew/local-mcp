// @ts-check
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

/**
 * @typedef {Object} PendingApprovalSnapshot
 * @property {string} id
 * @property {string} toolName
 * @property {string | null} argsSummary
 * @property {string} clientIp
 * @property {string} requestedAt
 * @property {number} expiresAt
 * @property {number} remainingMs
 */

/**
 * @typedef {Object} ApprovalResult
 * @property {boolean} approved
 * @property {string} reason
 */

/**
 * @typedef {Object} InternalApprovalItem
 * @property {string} id
 * @property {string} toolName
 * @property {string | null} argsSummary
 * @property {string} clientIp
 * @property {string} requestedAt
 * @property {number} expiresAt
 * @property {ReturnType<typeof setTimeout>} timer
 * @property {() => void} cleanupAbort
 * @property {(result: ApprovalResult) => void} resolve
 */

/**
 * Holds high-risk MCP tool calls pending interactive Approve/Deny from the local dashboard.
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
  }

  /**
   * Enqueues a tool call for operator decision and resolves once approved, denied, aborted, or timed out.
   *
   * @param {{ toolName: string, argsSummary: string | null, clientIp: string, timeoutMs: number, signal?: AbortSignal }} request
   * @returns {Promise<ApprovalResult>}
   */
  requestApproval(request) {
    if (request.signal?.aborted) {
      return Promise.resolve({ approved: false, reason: 'Client disconnected.' });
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
   * Resolves a pending approval request by ID (invoked by the local dashboard).
   *
   * @param {string} id
   * @param {boolean} approved
   * @param {string} [reason]
   * @returns {boolean} True if the approval ID was found and resolved.
   */
  decide(id, approved, reason) {
    return this._settle(id, {
      approved: Boolean(approved),
      reason: reason ?? (approved ? 'Approved by operator.' : 'Denied by operator.'),
    });
  }

  /**
   * Immediately rejects all pending approvals (e.g. on Pause Kill-Switch or shutdown).
   *
   * @param {string} reason
   */
  rejectAll(reason) {
    for (const id of [...this._pending.keys()]) {
      this._settle(id, { approved: false, reason });
    }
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
   * @param {InternalApprovalItem} item
   * @returns {PendingApprovalSnapshot}
   */
  _toSnapshot(item) {
    return {
      id: item.id,
      toolName: item.toolName,
      argsSummary: item.argsSummary,
      clientIp: item.clientIp,
      requestedAt: item.requestedAt,
      expiresAt: item.expiresAt,
      remainingMs: Math.max(0, item.expiresAt - this._now()),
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
