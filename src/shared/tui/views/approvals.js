// @ts-check
import { ANSI, fitLine } from '../ansi.js';

/**
 * Renders the `[2] Approvals` panel with pending tool calls, countdown timers,
 * and `[Y]` approve / `[N]` deny controls.
 *
 * @param {Array<Record<string, any>>} pending
 * @param {number} selectedIdx
 * @param {{ nowMs?: number, width?: number }} [opts]
 * @returns {string[]}
 */
export function renderApprovalsView(pending, selectedIdx, opts = {}) {
  const width = opts.width ?? 100;
  const nowMs = opts.nowMs ?? Date.now();

  /** @type {string[]} */
  const lines = [
    fitLine(
      `${ANSI.bold}Approval Queue (${pending.length} pending)${ANSI.reset}  ${ANSI.dim}[↑/↓] Select  [Y] Approve  [N] Deny${ANSI.reset}`,
      width
    ),
    '',
  ];

  if (pending.length === 0) {
    lines.push(fitLine(`  ${ANSI.dim}No pending tool approvals.${ANSI.reset}`, width));
    return lines;
  }

  const clampedIdx = Math.max(0, Math.min(selectedIdx, pending.length - 1));
  pending.forEach((item, idx) => {
    const marker = idx === clampedIdx ? `${ANSI.cyan}>${ANSI.reset}` : ' ';
    const expiresAt = typeof item.expiresAt === 'number' ? item.expiresAt : Date.parse(String(item.expiresAt || ''));
    const remSec = Number.isFinite(expiresAt) ? Math.max(0, Math.ceil((expiresAt - nowMs) / 1000)) : '?';
    const tool = String(item.toolName || 'unknown');
    const args = String(item.argsSummary || '{}').slice(0, 60);
    lines.push(
      fitLine(
        `${marker} ${ANSI.bold}${tool}${ANSI.reset}  (${ANSI.yellow}${remSec}s${ANSI.reset})  ${ANSI.dim}${args}${ANSI.reset}`,
        width
      )
    );
  });

  return lines;
}
