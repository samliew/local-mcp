// @ts-check
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import sharp from 'sharp';
import { LlmProviderRouter } from '../local-browser/llm-providers.js';
import { LlmSecretsStore } from '../local-browser/llm-secrets-store.js';
import { resolveLocalPlaywrightMcpBin } from '../local-browser/playwright-manager.js';
import { TailscaleManager } from './tailscale-manager.js';
import { isValidTokenFormat } from './token-store.js';

/**
 * @typedef {'pass' | 'warn' | 'fail'} DoctorStatus
 */

/**
 * @typedef {Object} DoctorCheck
 * @property {string} name
 * @property {DoctorStatus} status
 * @property {string} detail
 */

/**
 * Checks whether a loopback port is currently accepting connections.
 *
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function isPortOpen(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    /** @param {boolean} val */
    const finish = (val) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(val);
    };
    sock.setTimeout(300);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

/**
 * Runs environment, dependency, Tailscale Funnel coexistence, token, and port diagnostics.
 *
 * @param {import('./config.js').AppConfig} config
 * @param {{ tailscaleManager?: TailscaleManager, llmRouter?: LlmProviderRouter }} [deps]
 * @returns {Promise<{ ok: boolean, checks: DoctorCheck[] }>}
 */
export async function runDoctor(config, deps = {}) {
  /** @type {DoctorCheck[]} */
  const checks = [];

  // 1. Node.js runtime
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'Node.js runtime',
    status: major >= 22 ? 'pass' : 'fail',
    detail: `v${process.versions.node} (requires >=22.0.0)`,
  });

  // 2. Local pinned @playwright/mcp binary
  const localPwBin = resolveLocalPlaywrightMcpBin();
  checks.push({
    name: 'Local @playwright/mcp',
    status: localPwBin ? 'pass' : 'warn',
    detail: localPwBin
      ? `Resolved ${localPwBin}`
      : 'Not installed locally; will fall back to npx @playwright/mcp@latest',
  });

  // 3. sharp image optimizer
  try {
    const v = sharp.versions?.vips || 'available';
    checks.push({
      name: 'sharp screenshot optimizer',
      status: 'pass',
      detail: `libvips ${v} ready (format=${config.screenshotFormat}, maxWidth=${config.screenshotMaxWidth}px)`,
    });
  } catch (err) {
    checks.push({
      name: 'sharp screenshot optimizer',
      status: 'warn',
      detail: `Unavailable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 4. Token file check
  if (existsSync(config.tokenFile)) {
    try {
      const raw = (await readFile(config.tokenFile, 'utf8')).trim();
      checks.push({
        name: 'Secret token',
        status: isValidTokenFormat(raw) ? 'pass' : 'warn',
        detail: isValidTokenFormat(raw)
          ? `Valid 256-bit token present at ${config.tokenFile}`
          : `Token file exists but has invalid format (will regenerate on start)`,
      });
    } catch (err) {
      checks.push({
        name: 'Secret token',
        status: 'fail',
        detail: `Unreadable token file: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    checks.push({
      name: 'Secret token',
      status: 'pass',
      detail: `Not yet initialized (will auto-generate at ${config.tokenFile} on first start)`,
    });
  }

  // 5. Tailscale Funnel & coexistence check
  const ts =
    deps.tailscaleManager ??
    new TailscaleManager({
      tailscaleBin: config.tailscaleBin,
      httpsPort: config.funnelHttpsPort,
      funnelPath: config.funnelPath,
      proxyPort: config.proxyPort,
    });
  const tsSnap = await ts.getStatus();
  if (!tsSnap.available) {
    checks.push({
      name: 'Tailscale Funnel',
      status: config.funnelEnabled ? 'fail' : 'warn',
      detail: `Tailscale CLI unavailable: ${tsSnap.error ?? 'unknown error'}`,
    });
  } else if (tsSnap.conflict) {
    checks.push({
      name: 'Tailscale Funnel',
      status: 'fail',
      detail: tsSnap.conflict,
    });
  } else {
    const mountsSummary = tsSnap.existingMounts.map((m) => `${m.mountPath}->${m.proxyTarget}`).join(', ');
    checks.push({
      name: 'Tailscale Funnel',
      status: 'pass',
      detail: `Host ${tsSnap.dnsName ?? 'unknown'} ready for :${tsSnap.httpsPort}${tsSnap.funnelPath || '/'} (active=${tsSnap.active}${mountsSummary ? `; existing: ${mountsSummary}` : ''})`,
    });
  }

  // 6. Loopback port availability
  const ports = [
    { label: 'Playwright MCP port', port: config.playwrightPort },
    { label: 'Auth Proxy port', port: config.proxyPort },
    { label: 'Dashboard port', port: config.dashboardPort },
  ];
  const runningLocally = await isPortOpen(config.dashboardPort);
  for (const item of ports) {
    const open = await isPortOpen(item.port);
    checks.push({
      name: `${item.label} (127.0.0.1:${item.port})`,
      status: open ? (runningLocally ? 'pass' : 'warn') : 'pass',
      detail: open
        ? runningLocally
          ? 'In use (Local Browser MCP appears to be running)'
          : 'Port already in use by another process'
        : 'Available',
    });
  }

  // 7. Task Agent LLM Runners & Cloud Fallbacks
  try {
    let router = deps.llmRouter;
    if (!router) {
      const secretsStore = new LlmSecretsStore(config.configFile);
      await secretsStore.load();
      router = new LlmProviderRouter({
        getSettings: () => ({
          funnelEnabled: config.funnelEnabled,
          funnelHttpsPort: config.funnelHttpsPort,
          funnelPath: config.funnelPath,
          browserMode: config.browserMode,
          headless: config.headless,
          sharedBrowserContext: config.sharedBrowserContext,
          idleTimeoutMs: config.idleTimeoutMs,
          readOnlyMode: config.readOnlyMode,
          blockInternalUrls: config.blockInternalUrls,
          blockedDomains: config.blockedDomains,
          allowedDomains: config.allowedDomains,
          approvalEnabled: config.approvalEnabled,
          approvalTools: config.approvalTools,
          approvalTimeoutMs: config.approvalTimeoutMs,
          autoRestartPlaywright: config.autoRestartPlaywright,
          auditRetentionDays: config.auditRetentionDays,
          screenshotOptimize: config.screenshotOptimize,
          screenshotFormat: config.screenshotFormat,
          screenshotMaxWidth: config.screenshotMaxWidth,
          screenshotQuality: config.screenshotQuality,
          sessionRecovery: config.sessionRecovery,
          trayEnabled: config.trayEnabled,
          notifyEnabled: config.notifyEnabled,
          autoOpenDashboard: config.autoOpenDashboard,
          agentEnabled: config.agentEnabled,
          agentProvider: config.agentProvider,
          agentModel: config.agentModel,
          agentMaxSteps: config.agentMaxSteps,
          agentTimeoutMs: config.agentTimeoutMs,
          agentLlmTimeoutMs: config.agentLlmTimeoutMs,
          agentVisionFallback: config.agentVisionFallback,
          agentFallbackEnabled: config.agentFallbackEnabled,
          agentDisabledProviders: config.agentDisabledProviders,
          agentLocalModels: config.agentLocalModels,
          agentLocalFallbackOrder: config.agentLocalFallbackOrder,
          agentCloudFallbackOrder: config.agentCloudFallbackOrder,
          agentCustomLocalUrl: config.agentCustomLocalUrl,
          agentCustomLocalModel: config.agentCustomLocalModel,
          agentCustomCloudUrl: config.agentCustomCloudUrl,
          agentCustomCloudModel: config.agentCustomCloudModel,
          agentOpenRouterModel: config.agentOpenRouterModel,
          agentOpenAiModel: config.agentOpenAiModel,
          agentGoogleAiModel: config.agentGoogleAiModel,
          agentVertexProject: config.agentVertexProject,
          agentVertexLocation: config.agentVertexLocation,
          agentVertexModel: config.agentVertexModel,
          agentAnthropicModel: config.agentAnthropicModel,
          agentSecrets: config.agentSecrets,
          playwrightIgnoreRoots: config.playwrightIgnoreRoots,
          playwrightNavigationTimeoutMs: config.playwrightNavigationTimeoutMs,
          playwrightActionTimeoutMs: config.playwrightActionTimeoutMs,
          playwrightSettleTimeoutMs: config.playwrightSettleTimeoutMs,
          playwrightCaps: config.playwrightCaps,
          playwrightViewportSize: config.playwrightViewportSize,
          playwrightConsoleLevel: config.playwrightConsoleLevel,
          playwrightRedactUrlParams: config.playwrightRedactUrlParams,
          playwrightBlockServiceWorkers: config.playwrightBlockServiceWorkers,
          playwrightBackground: config.playwrightBackground,
          playwrightNoTabGroup: config.playwrightNoTabGroup,
          playwrightOutputDir: config.playwrightOutputDir,
          dashboardCollapsedSections: config.dashboardCollapsedSections,
          dashboardSetupDismissed: config.dashboardSetupDismissed,
          dashboardSetupSteps: config.dashboardSetupSteps,
        }),
        secretsStore,
      });
    }
    const probe = await router.probeAll({ force: true });
    const onlineLocal = probe.localRunners
      .filter((r) => r.online && r.enabled)
      .map((r) => `${r.name}(${r.selectedModel || 'ready'})`);
    const readyCloud = probe.cloudProviders.filter((c) => c.configured && c.enabled).map((c) => c.name);
    checks.push({
      name: 'Task Agent LLM Runners',
      status: !config.agentEnabled ? 'pass' : probe.available ? 'pass' : 'warn',
      detail: !config.agentEnabled
        ? 'Disabled by configuration (--no-agent)'
        : probe.available
          ? `Active: ${probe.activeProvider} (${probe.activeModel || 'default'}); local online=[${onlineLocal.join(', ') || 'none'}]; cloud ready=[${readyCloud.join(', ') || 'none'}]`
          : 'No local runner online and no cloud fallback key configured (browser_run_task hidden until available)',
    });
  } catch (err) {
    checks.push({
      name: 'Task Agent LLM Runners',
      status: 'warn',
      detail: `Probe error: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, checks };
}

/**
 * Formats doctor check results into a human-readable CLI report.
 *
 * @param {{ ok: boolean, checks: DoctorCheck[] }} report
 * @returns {string}
 */
export function formatDoctorReport(report) {
  const icons = { pass: '[PASS]', warn: '[WARN]', fail: '[FAIL]' };
  const lines = ['Local Browser MCP — Doctor Diagnostics', '--------------------------------------'];
  for (const c of report.checks) {
    lines.push(`${icons[c.status]} ${c.name}: ${c.detail}`);
  }
  lines.push('--------------------------------------');
  lines.push(report.ok ? 'Overall: READY' : 'Overall: ISSUES FOUND (see [FAIL] items above)');
  return lines.join('\n');
}
