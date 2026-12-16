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
      : state === 'not_installed'
        ? `${ANSI.dim}NOT INSTALLED${ANSI.reset}`
        : state === 'running'
          ? isRo
            ? `${ANSI.yellow}READ-ONLY${ANSI.reset}`
            : `${ANSI.green}RUNNING${ANSI.reset}`
          : state === 'paused'
            ? `${ANSI.red}PAUSED${ANSI.reset}`
            : `${ANSI.red}${state.toUpperCase().replace(/_/g, ' ')}${ANSI.reset}`;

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

  const desktopSvc = services.find((s) => s && typeof s === 'object' && s.id === 'desktop');
  const mc = /** @type {Record<string, unknown> | null} */ (
    status.meshcentral ?? desktopSvc?.details?.meshcentral ?? null
  );
  if (mc) {
    if (mc.enabled === false) {
      lines.push(fitLine(`MeshCentral      : ${ANSI.dim}DISABLED${ANSI.reset}`, width));
    } else {
      const mcState = String(mc.state || 'stopped');
      const mcStateBadge =
        mcState === 'running'
          ? `${ANSI.green}RUNNING${ANSI.reset}`
          : mcState === 'starting' || mcState === 'restarting'
            ? `${ANSI.yellow}${mcState.toUpperCase()}${ANSI.reset}`
            : mcState === 'not_installed'
              ? `${ANSI.dim}NOT INSTALLED${ANSI.reset}`
              : mcState === 'crashed'
                ? `${ANSI.red}CRASHED${ANSI.reset}`
                : `${ANSI.dim}${mcState.toUpperCase()}${ANSI.reset}`;
      const mcPort = mc.port ?? 4430;
      const agentBadge = mc.agentOnline
        ? `${ANSI.green}agent=online${ANSI.reset}`
        : mc.agentEnrolled
          ? `${ANSI.yellow}agent=offline${ANSI.reset}`
          : `${ANSI.dim}agent=not-enrolled${ANSI.reset}`;
      const errSuffix =
        mc.lastError && mcState !== 'not_installed' ? `  ${ANSI.red}err=${String(mc.lastError)}${ANSI.reset}` : '';
      lines.push(
        fitLine(
          mcState === 'not_installed'
            ? `MeshCentral      : ${mcStateBadge}`
            : `MeshCentral      : ${mcStateBadge}  :${mcPort}  ${agentBadge}${errSuffix}`,
          width
        )
      );
    }
  }

  const downloadSvc = services.find((s) => s && typeof s === 'object' && s.id === 'download');
  const mdm = /** @type {Record<string, unknown> | null} */ (status.mdm ?? downloadSvc?.details?.mdm ?? null);
  if (mdm) {
    if (mdm.enabled === false) {
      lines.push(fitLine(`MDM Sidecar      : ${ANSI.dim}DISABLED${ANSI.reset}`, width));
    } else {
      const mdmState = String(mdm.state || 'stopped');
      const mdmStateBadge =
        mdmState === 'running'
          ? `${ANSI.green}RUNNING${ANSI.reset}`
          : mdmState === 'starting' || mdmState === 'restarting' || mdmState === 'installing'
            ? `${ANSI.yellow}${mdmState.toUpperCase()}${ANSI.reset}`
            : mdmState === 'not_installed'
              ? `${ANSI.dim}NOT-INSTALLED${ANSI.reset}`
              : mdmState === 'crashed'
                ? `${ANSI.red}CRASHED${ANSI.reset}`
                : `${ANSI.dim}${mdmState.toUpperCase()}${ANSI.reset}`;
      const verBadge = mdm.version ? ` v${String(mdm.version)}` : '';
      const portBadge = mdm.ipcPort ? `  127.0.0.1:${String(mdm.ipcPort)}` : '';
      const errSuffix =
        mdm.lastError && mdmState !== 'not_installed' ? `  ${ANSI.red}err=${String(mdm.lastError)}${ANSI.reset}` : '';
      lines.push(fitLine(`MDM Sidecar      : ${mdmStateBadge}${verBadge}${portBadge}${errSuffix}`, width));
    }
  }

  return lines;
}
