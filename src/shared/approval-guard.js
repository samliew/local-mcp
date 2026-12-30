// @ts-check
/**
 * Shared fail-closed operator approval and post-approval TOCTOU revalidation helper.
 *
 * Ensures mutating/sensitive tools:
 * 1. Reject immediately when already in Read-Only mode.
 * 2. Fail closed if `ctx.requestApproval` is missing (unless explicitly bypassed).
 * 3. Reject when the operator denies approval.
 * 4. Re-check Read-Only mode and run optional `revalidate()` immediately after
 *    approval resolves so state changes during human review cannot slip through.
 */

/**
 * @typedef {Object} ApprovalDecision
 * @property {boolean} approved
 * @property {string} [reason]
 * @property {boolean} [bypassed]
 */

/**
 * @typedef {Object} RequireApprovalAndRevalidateOptions
 * @property {{ requestApproval?: (toolName: string, summary: unknown, opts?: Record<string, unknown>) => Promise<ApprovalDecision> } | null | undefined} ctx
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
    throw new Error(`Tool "${toolName}" is blocked in Read-Only mode.`);
  }

  /** @type {ApprovalDecision} */
  let decision;
  if (typeof ctx?.requestApproval !== 'function') {
    if (allowMissingApproval !== true) {
      throw new Error(`Operation "${toolName}" requires operator approval, but approval queue is unavailable.`);
    }
    decision = { approved: true, bypassed: true };
  } else {
    decision = await ctx.requestApproval(toolName, summary, opts);
    if (!decision?.approved) {
      const reason = decision?.reason ? `: ${decision.reason}` : '.';
      throw new Error(`Approval denied for "${toolName}"${reason}`);
    }
  }

  // Post-approval TOCTOU re-check: service may have entered Read-Only while awaiting operator decision.
  if (getReadOnly?.()) {
    throw new Error(`Service entered Read-Only mode while awaiting approval; "${toolName}" aborted.`);
  }

  if (typeof revalidate === 'function') {
    await revalidate();
  }

  return decision;
}
