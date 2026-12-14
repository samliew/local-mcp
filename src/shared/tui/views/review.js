// @ts-check
import { ANSI, fitLine } from '../ansi.js';

/**
 * Renders the `[3] Review & Undo` panel showing session file edits (`+added / -removed`),
 * optional inline unified diff, and `[Z]` rollback control.
 *
 * @param {Array<Record<string, any>>} snapshots
 * @param {number} selectedIdx
 * @param {boolean} showDiff
 * @param {{ width?: number, maxLines?: number }} [opts]
 * @returns {string[]}
 */
export function renderReviewView(snapshots, selectedIdx, showDiff, opts = {}) {
  const width = opts.width ?? 100;
  const maxLines = opts.maxLines ?? 24;

  /** @type {string[]} */
  const lines = [
    fitLine(
      `${ANSI.bold}Session File Changes (${snapshots.length})${ANSI.reset}  ${ANSI.dim}[↑/↓] Select  [Enter] Toggle Diff  [Z] Rollback${ANSI.reset}`,
      width
    ),
    '',
  ];

  if (snapshots.length === 0) {
    lines.push(fitLine(`  ${ANSI.dim}No file edit snapshots recorded in this session.${ANSI.reset}`, width));
    return lines;
  }

  const clampedIdx = Math.max(0, Math.min(selectedIdx, snapshots.length - 1));
  snapshots.slice(0, 12).forEach((snap, idx) => {
    const marker = idx === clampedIdx ? `${ANSI.cyan}>${ANSI.reset}` : ' ';
    const added = Number(snap.addedLines ?? 0);
    const removed = Number(snap.removedLines ?? 0);
    const target = `${snap.mountName || ''}/${snap.relPath || ''}`.replace(/^\/+/, '');
    const reverted = snap.reverted ? ` ${ANSI.dim}[REVERTED]${ANSI.reset}` : '';
    lines.push(
      fitLine(
        `${marker} ${ANSI.bold}${target}${ANSI.reset}  ${ANSI.green}+${added}${ANSI.reset} / ${ANSI.red}-${removed}${ANSI.reset}  (${snap.tool || 'edit'})${reverted}`,
        width
      )
    );
  });

  if (showDiff && snapshots[clampedIdx]?.diff) {
    lines.push('');
    lines.push(fitLine(`${ANSI.bold}--- Unified Diff ---${ANSI.reset}`, width));
    const diffLines = String(snapshots[clampedIdx].diff).split(/\r?\n/);
    for (const dl of diffLines.slice(0, Math.max(6, maxLines - lines.length))) {
      const colored = dl.startsWith('+')
        ? `${ANSI.green}${dl}${ANSI.reset}`
        : dl.startsWith('-')
          ? `${ANSI.red}${dl}${ANSI.reset}`
          : dl.startsWith('@@')
            ? `${ANSI.cyan}${dl}${ANSI.reset}`
            : dl;
      lines.push(fitLine(colored, width));
    }
  }

  return lines;
}
