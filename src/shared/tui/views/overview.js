// @ts-check
import { ANSI, fitLine } from '../ansi.js';

/**
 * Renders the `[1] Overview` panel showing per-service health, Read-Only state,
 * request counts, and pending approval badge.
 *
 * @param {Record<string, any> | null} status
 * @param {{ pendingApprovalsCount?: number, width?: number }} [opts]
 * @returns {string[]}
 */
export function renderOverviewView(status, opts = {}) {
  const width = opts.width ?? 100;
  if (!status) {
    return [fitLine(`${ANSI.dim}Waiting for status snapshot...${ANSI.reset}`, width)];
  }

  const services = Array.isArray(status.services) ? status.services : [];
  const globalRo = Boolean(status.settings?.readOnlyMode);
  const paused = Boolean(status.proxy?.paused);
  const pendingCount = opts.pendingApprovalsCount ?? 0;

  /** @type {string[]} */
  const lines = [fitLine(`${ANSI.bold}Services (${services.length})${ANSI.reset}`, width), ''];

  for (const svc of services) {
    const enabled = svc.enabled !== false;
    const state = paused && enabled ? 'paused' : String(svc.state || 'stopped');
    const isRo = Boolean(svc.details?.readOnly || globalRo);
    const stateBadge = !enabled
      ? `${ANSI.dim}DISABLED${ANSI.reset}`
      : state === 'running'
        ? isRo
          ? `${ANSI.yellow}READ-ONLY${ANSI.reset}`
          : `${ANSI.green}RUNNING${ANSI.reset}`
        : state === 'paused'
          ? `${ANSI.red}PAUSED${ANSI.reset}`
          : `${ANSI.red}${state.toUpperCase()}${ANSI.reset}`;

    const reqs = typeof svc.totalRequests === 'number' ? svc.totalRequests : 0;
    const sessions = typeof svc.activeSessions === 'number' ? svc.activeSessions : 0;
    const route = svc.routePrefix || `/${svc.id}`;
    lines.push(
      fitLine(
        `  ${ANSI.bold}${String(svc.name || svc.id).padEnd(16)}${ANSI.reset} ${route.padEnd(10)} ${stateBadge}   reqs=${reqs}  sessions=${sessions}`,
        width
      )
    );
  }

  lines.push('');
  lines.push(
    fitLine(
      `Pending Approvals: ${pendingCount > 0 ? `${ANSI.yellow}${pendingCount} waiting${ANSI.reset} (press [2] to review)` : `${ANSI.dim}0${ANSI.reset}`}`,
      width
    )
  );
  lines.push(
    fitLine(`Global Read-Only : ${globalRo ? `${ANSI.yellow}ON${ANSI.reset}` : `${ANSI.green}OFF${ANSI.reset}`}`, width)
  );
  return lines;
}
