// @ts-check
import { ANSI, fitLine } from '../ansi.js';

/**
 * Renders the `[4] Logs` panel with streaming secret-redacted audit entries
 * and `[E]` errors-only / `[A]` all filter controls.
 *
 * @param {Array<Record<string, any>>} entries
 * @param {boolean} errorsOnly
 * @param {{ width?: number, maxRows?: number }} [opts]
 * @returns {string[]}
 */
export function renderLogsView(entries, errorsOnly, opts = {}) {
  const width = opts.width ?? 100;
  const maxRows = opts.maxRows ?? 18;
  const filtered = errorsOnly ? entries.filter((e) => e.outcome && e.outcome !== 'allowed') : entries;

  /** @type {string[]} */
  const lines = [
    fitLine(
      `${ANSI.bold}Audit Logs (${filtered.length})${ANSI.reset}  Filter: ${errorsOnly ? `${ANSI.yellow}ERRORS ONLY${ANSI.reset}` : `${ANSI.green}ALL${ANSI.reset}`}  ${ANSI.dim}[E] Errors  [A] All${ANSI.reset}`,
      width
    ),
    '',
  ];

  if (filtered.length === 0) {
    lines.push(fitLine(`  ${ANSI.dim}No matching audit log entries.${ANSI.reset}`, width));
    return lines;
  }

  for (const entry of filtered.slice(0, maxRows)) {
    const ts = String(entry.timestamp || '').slice(11, 19);
    const transport = String(entry.transport || 'mcp').padEnd(8);
    const tool = String(entry.toolName || entry.rpcMethod || entry.path || '-')
      .slice(0, 24)
      .padEnd(24);
    const outcome = String(entry.outcome || 'allowed');
    const badge = outcome === 'allowed' ? `${ANSI.green}OK${ANSI.reset}` : `${ANSI.red}${outcome}${ANSI.reset}`;
    const code = entry.statusCode ?? 200;
    lines.push(fitLine(`  ${ANSI.dim}${ts}${ANSI.reset}  ${transport} ${tool} ${code} ${badge}`, width));
  }

  return lines;
}
