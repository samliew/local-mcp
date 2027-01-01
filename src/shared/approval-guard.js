// @ts-check
/**
 * Shared fail-closed operator approval, policy error classification, and post-approval TOCTOU revalidation helper.
 *
 * Ensures mutating/sensitive tools:
 * 1. Reject immediately when already in Read-Only mode.
 * 2. Fail closed if `ctx.requestApproval` is missing (unless explicitly bypassed).
 * 3. Reject when the operator denies approval.
 * 4. Re-check Read-Only mode and run optional `revalidate()` immediately after
 *    approval resolves so state changes during human review cannot slip through.
 */

/**
 * Structured error thrown for deterministic policy, scope, Read-Only, and approval blocks.
 */
export class PolicyError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {string} remediationHint
   */
  constructor(message, code, remediationHint) {
    super(message);
    this.name = 'PolicyError';
    /** @type {string} */
    this.code = code;
    /** @type {string} */
    this.remediationHint = remediationHint;
  }
}

/**
 * Classifies an error as policy-blocked and returns an actionable remediation hint when applicable.
 * Prefers explicit `PolicyError` / `err.code` over message-substring fallbacks.
 *
 * @param {unknown} err
 * @returns {{ blocked: boolean, code: string | null, remediationHint: string | null }}
 */
export function classifyPolicyError(err) {
  if (err instanceof PolicyError) {
    return {
      blocked: true,
      code: err.code,
      remediationHint: err.remediationHint,
    };
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const rawCode =
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (/** @type {{ code?: unknown }} */ (err).code) === 'string'
      ? /** @type {{ code: string }} */ (err).code
      : null;
  if (rawCode === 'READ_ONLY_MODE' || msg.includes('Read-Only')) {
    return {
      blocked: true,
      code: 'READ_ONLY_MODE',
      remediationHint: 'Disable Read-Only Mode in the local-mcp dashboard or via lmcp_update_settings.',
    };
  }
  if (rawCode === 'SECRET_GUARD' || msg.includes('Secret Guard')) {
    return {
      blocked: true,
      code: 'SECRET_GUARD',
      remediationHint: 'Avoid accessing protected credential/secret files blocked by Secret Guard.',
    };
  }
  if (rawCode === 'INSUFFICIENT_SCOPE' || msg.includes('Insufficient scope')) {
    return {
      blocked: true,
      code: 'INSUFFICIENT_SCOPE',
      remediationHint: 'Use a key or OAuth token granted the required scope in the Master Keyring.',
    };
  }
  if (rawCode === 'TOOL_DISABLED') {
    return {
      blocked: true,
      code: 'TOOL_DISABLED',
      remediationHint: 'Re-enable this tool in the service settings on the local-mcp dashboard.',
    };
  }
  if (rawCode === 'TOOL_PROFILE_DENIED') {
    return {
      blocked: true,
      code: 'TOOL_PROFILE_DENIED',
      remediationHint: 'Update the API key toolProfile in the Master Keyring to permit this tool.',
    };
  }
  if (rawCode === 'APPROVAL_QUEUE_UNAVAILABLE' || msg.includes('approval queue is unavailable')) {
    return {
      blocked: true,
      code: 'APPROVAL_QUEUE_UNAVAILABLE',
      remediationHint: 'Ensure the approval queue is enabled and active before invoking mutating tools.',
    };
  }
  if (rawCode === 'APPROVAL_DENIED' || msg.includes('Approval') || msg.includes('denied')) {
    return {
      blocked: true,
      code: 'APPROVAL_DENIED',
      remediationHint: 'Approve the request in the local-mcp dashboard, Control Center, or via lmcp_decide_approval.',
    };
  }
  return { blocked: false, code: rawCode, remediationHint: null };
}

/**
 * @typedef {Object} ApprovalDecision
 * @property {boolean} approved
 * @property {string} [reason]
 * @property {boolean} [bypassed]
 */

/**
 * @typedef {Object} RequireApprovalAndRevalidateOptions
 * @property {{ requestApproval?: (toolName: string, summary: any, opts?: any) => Promise<ApprovalDecision> } | null | undefined} ctx
 * @property {string} toolName
 * @property {unknown} summary
 * @property {Record<string, unknown>} [opts]
 * @property {() => boolean} [getReadOnly]
 * @property {() => unknown | Promise<unknown>} [revalidate]
 * @property {boolean} [allowMissingApproval] Explicit trusted bypass when approval queue is intentionally absent (default: false).
 */

/**
 * Requests operator approval fail-closed and revalidates Read-Only / target state
 * immediately after approval resolves to close TOCTOU windows.
 *
 * @param {RequireApprovalAndRevalidateOptions} params
 * @returns {Promise<ApprovalDecision>}
 */
export async function requireApprovalAndRevalidate({
  ctx,
  toolName,
  summary,
  opts,
  getReadOnly,
  revalidate,
  allowMissingApproval = false,
}) {
  if (getReadOnly?.()) {
    throw new PolicyError(
      `Tool "${toolName}" is blocked in Read-Only mode.`,
      'READ_ONLY_MODE',
      'Disable Read-Only Mode in the local-mcp dashboard or via lmcp_update_settings.'
    );
  }

  /** @type {ApprovalDecision} */
  let decision;
  if (typeof ctx?.requestApproval !== 'function') {
    if (allowMissingApproval !== true) {
      throw new PolicyError(
        `Operation "${toolName}" requires operator approval, but approval queue is unavailable.`,
        'APPROVAL_QUEUE_UNAVAILABLE',
        'Ensure the approval queue is enabled and active before invoking mutating tools.'
      );
    }
    decision = { approved: true, bypassed: true };
  } else {
    decision = await ctx.requestApproval(toolName, summary, opts);
    if (!decision?.approved) {
      const reason = decision?.reason ? `: ${decision.reason}` : '.';
      throw new PolicyError(
        `Approval denied for "${toolName}"${reason}`,
        'APPROVAL_DENIED',
        'Approve the request in the local-mcp dashboard, Control Center, or via lmcp_decide_approval.'
      );
    }
  }

  // Post-approval TOCTOU re-check: service may have entered Read-Only while awaiting operator decision.
  if (getReadOnly?.()) {
    throw new PolicyError(
      `Service entered Read-Only mode while awaiting approval; "${toolName}" aborted.`,
      'READ_ONLY_MODE',
      'Disable Read-Only Mode in the local-mcp dashboard or via lmcp_update_settings.'
    );
  }

  if (typeof revalidate === 'function') {
    await revalidate();
  }

  return decision;
}
