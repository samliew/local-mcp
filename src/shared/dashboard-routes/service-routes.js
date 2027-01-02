// @ts-check
import crypto from 'node:crypto';
import { createTwoFilesPatch, diffLines } from 'diff';
import { renderAutomationDashboardView } from '../../local-automation/dashboard-view.js';
import { renderBrowserDashboardView } from '../../local-browser/dashboard-view.js';
import { renderConnectorDashboardView } from '../../local-connector/dashboard-view.js';
import { renderDbDashboardView } from '../../local-db/dashboard-view.js';
import { renderDesktopDashboardView } from '../../local-desktop/dashboard-view.js';
import { renderDownloadDashboardView } from '../../local-download/dashboard-view.js';
import { renderFolderDashboardView } from '../../local-folder/dashboard-view.js';
import { renderAgentsDashboardView } from '../../local-agents/dashboard-view.js';
import { renderSshDashboardHtml } from '../../local-ssh/dashboard-view.js';
import { renderTerminalDashboardView } from '../../local-terminal/dashboard-view.js';
import { GITHUB_REPO_URL, normalizeHubTab, renderDeveloperHubView } from '../dashboard-hub.js';
import { normalizeIp } from '../dashboard-security.js';
import {
  formatSafeErrorMessage,
  getPackageVersion,
  HUB_HTML_CSP,
  LARGE_MAX_JSON_BODY_BYTES,
  README_PATH,
  readJsonBody,
  renderDisabledServiceHtml,
  sendDashboardHtml,
  sendJson,
} from '../dashboard-static.js';
import { renderDashboardHtml } from '../dashboard-ui.js';
import { renderStructuredDiffHtml } from '../diff-view.js';
import { sendCompressedJson } from '../http-utils.js';
import { loadReadmeHtml, renderMarkdownToHtml } from '../markdown-renderer.js';
import { formatPrometheusMetrics } from '../metrics-exporter.js';
import { isSameMachineRequest } from '../rate-limiter.js';
import { RUNTIME_INFO } from '../runtime-info.js';
import { renderSharedDashboardView } from '../shared-dashboard-view.js';

const MAX_SNAPSHOT_DIFF_BYTES = 256 * 1024;

/**
 * @typedef {{
 *   on: import('../dashboard-static.js').DashboardRouteRegister,
 *   controller: import('../dashboard-server.js').DashboardController,
 *   registry: import('../service-plugin.js').ServiceRegistry | null,
 *   snapshotDiffCache: ReturnType<typeof import('../cache.js').createTtlCache<string, { beforeLen: number, afterLen: number, hash: string, addedLines: number, removedLines: number, diff: string }>>,
 *   buildNavItems: () => import('../dashboard-shell.js').DashboardNavItem[] | undefined,
 *   collectPlaygroundTools: () => Promise<Array<{ service: string, name: string, description: string, inputSchema: Record<string, unknown> }>>,
 *   getPort: () => number,
 *   isTrustedLocalRequest: (req: import('node:http').IncomingMessage) => boolean,
 *   isMaintenanceAuthorized: (req: import('node:http').IncomingMessage) => boolean,
 *   redactForRequest: <T>(req: import('node:http').IncomingMessage, payload: T) => T,
 *   broadcastState: (snapshot: Record<string, unknown>) => void,
 *   broadcastEvent: (eventName: string, payload: unknown) => void,
 * }} DashboardServiceRouteDeps
 */

/**
 * Registers dashboard HTML page views (`/`, `/metrics`, `/hub`, per-service views)
 * and per-service API routes (browser, folder, desktop) on the `find-my-way` router.
 *
 * @param {DashboardServiceRouteDeps} deps
 */
export function registerDashboardServiceRoutes(deps) {
  const {
    on,
    controller,
    registry,
    snapshotDiffCache,
    buildNavItems,
    collectPlaygroundTools,
    getPort,
    isTrustedLocalRequest,
    isMaintenanceAuthorized,
    redactForRequest,
    broadcastState,
    broadcastEvent,
  } = deps;

  on('GET', '/metrics', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        error: 'Prometheus /metrics endpoint is restricted to same-machine loopback or allowlisted LAN IP requests.',
      });
      return;
    }
    const status = controller.getMetricsSnapshot
      ? await controller.getMetricsSnapshot()
      : await controller.getStatusSnapshot();
    const body = formatPrometheusMetrics(status);
    res.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'content-length': String(Buffer.byteLength(body)),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    });
    res.end(body);
  });

  on('GET', '/', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    const html = controller.getSharedDashboardState
      ? renderSharedDashboardView(
          /** @type {Parameters<typeof renderSharedDashboardView>[0]} */ ({
            ...maybeRedactSsrState(await controller.getSharedDashboardState()),
            isSameMachine: sameMachine,
            isLoopback: isSameMachineRequest(req),
            canRunMaintenance: isMaintenanceAuthorized(req),
            isWindows: process.platform === 'win32',
          })
        )
      : renderDashboardHtml(buildNavItems());
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/browser', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    const snap = maybeRedactSsrState(await controller.getStatusSnapshot());
    const proxyInfo = /** @type {{ paused?: boolean } | undefined} */ (snap?.proxy);
    const snapSettings = /** @type {Record<string, unknown> | undefined} */ (snap?.settings);
    const services = Array.isArray(snap?.services)
      ? /** @type {Array<{ id?: string, state?: string, enabled?: boolean, lastError?: unknown }>} */ (snap.services)
      : [];
    const browserSvc = services.find((svc) => svc?.id === 'browser');
    const serviceEnabled = browserSvc ? browserSvc.enabled !== false : true;
    const serviceStatus =
      typeof browserSvc?.state === 'string' && browserSvc.state
        ? browserSvc.state.toUpperCase()
        : serviceEnabled
          ? 'RUNNING'
          : 'DISABLED';
    const hasIssue = Boolean(
      serviceEnabled && (Boolean(browserSvc?.lastError) || (browserSvc && browserSvc.state !== 'running'))
    );
    const html = renderBrowserDashboardView(
      buildNavItems(),
      /** @type {Record<string, unknown>} */ (
        /** @type {unknown} */ ({
          paused: Boolean(proxyInfo?.paused),
          advancedMode: Boolean(snapSettings?.dashboardAdvancedMode),
          settings: snapSettings,
          serviceStatus,
          serviceEnabled,
          hasIssue,
          globalReadOnly: Boolean(snapSettings?.readOnlyMode),
          isSameMachine: sameMachine,
          isLoopback: isSameMachineRequest(req),
          canRunMaintenance: isMaintenanceAuthorized(req),
        })
      )
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/folder', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    if (!controller.getFolderDashboardState) {
      await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Folder service'));
      return;
    }
    const html = renderFolderDashboardView(
      /** @type {Parameters<typeof renderFolderDashboardView>[0]} */ (
        /** @type {unknown} */ ({
          ...maybeRedactSsrState(await controller.getFolderDashboardState()),
          isSameMachine: sameMachine,
          isLoopback: isSameMachineRequest(req),
          canRunMaintenance: isMaintenanceAuthorized(req),
        })
      )
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/terminal', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    if (!controller.getTerminalDashboardState) {
      await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Terminal service'));
      return;
    }
    const html = renderTerminalDashboardView(
      /** @type {Parameters<typeof renderTerminalDashboardView>[0]} */ (
        /** @type {unknown} */ ({
          ...maybeRedactSsrState(await controller.getTerminalDashboardState()),
          isSameMachine: sameMachine,
          isLoopback: isSameMachineRequest(req),
          canRunMaintenance: isMaintenanceAuthorized(req),
          isWindows: process.platform === 'win32',
        })
      )
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/desktop', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    if (!controller.getDesktopDashboardState) {
      await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Desktop service'));
      return;
    }
    const html = renderDesktopDashboardView(
      /** @type {Parameters<typeof renderDesktopDashboardView>[0]} */ (
        /** @type {unknown} */ ({
          ...maybeRedactSsrState(await controller.getDesktopDashboardState()),
          isSameMachine: sameMachine,
          isLoopback: isSameMachineRequest(req),
          canRunMaintenance: isMaintenanceAuthorized(req),
          isWindows: process.platform === 'win32',
        })
      )
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/download', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    if (!controller.getDownloadDashboardState) {
      await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Download service'));
      return;
    }
    const html = renderDownloadDashboardView(
      /** @type {Parameters<typeof renderDownloadDashboardView>[0]} */ (
        /** @type {unknown} */ ({
          ...maybeRedactSsrState(await controller.getDownloadDashboardState()),
          isSameMachine: sameMachine,
          isLoopback: isSameMachineRequest(req),
          canRunMaintenance: isMaintenanceAuthorized(req),
        })
      )
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/connector', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    if (!controller.getConnectorDashboardState) {
      await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Connector service'));
      return;
    }
    const connectorState = maybeRedactSsrState(await controller.getConnectorDashboardState());
    const html = renderConnectorDashboardView(
      /** @type {Parameters<typeof renderConnectorDashboardView>[0]} */ ({
        dashboardBaseUrl: `http://127.0.0.1:${getPort()}`,
        ...connectorState,
        isSameMachine: sameMachine,
        isLoopback: isSameMachineRequest(req),
        canRunMaintenance: isMaintenanceAuthorized(req),
      })
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/ssh', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    if (!controller.getSshDashboardState) {
      await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local SSH service'));
      return;
    }
    const html = renderSshDashboardHtml(
      /** @type {Parameters<typeof renderSshDashboardHtml>[0]} */ ({
        ...maybeRedactSsrState(await controller.getSshDashboardState()),
        isSameMachine: sameMachine,
        isLoopback: isSameMachineRequest(req),
        canRunMaintenance: isMaintenanceAuthorized(req),
      })
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/agents', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    if (!controller.getAgentsDashboardState) {
      await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Agents service'));
      return;
    }
    const html = renderAgentsDashboardView(
      /** @type {Parameters<typeof renderAgentsDashboardView>[0]} */ ({
        ...maybeRedactSsrState(await controller.getAgentsDashboardState()),
        isSameMachine: sameMachine,
        isLoopback: isSameMachineRequest(req),
        canRunMaintenance: isMaintenanceAuthorized(req),
      })
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('POST', '/api/agents/settings', async ({ req, res }) => {
    if (!controller.updateAgentsSettings) {
      sendJson(res, 501, { error: 'Local Agents service is not available.' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const result = await controller.updateAgentsSettings(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: formatSafeErrorMessage(err) });
    }
  });

  on('GET', '/db', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    if (!controller.getDbDashboardState) {
      await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local DB service'));
      return;
    }
    const html = renderDbDashboardView(
      /** @type {Parameters<typeof renderDbDashboardView>[0]} */ (
        /** @type {unknown} */ ({
          ...maybeRedactSsrState(await controller.getDbDashboardState()),
          isSameMachine: sameMachine,
          isLoopback: isSameMachineRequest(req),
          canRunMaintenance: isMaintenanceAuthorized(req),
        })
      )
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/automation', async ({ req, res, sameMachine, maybeRedactSsrState }) => {
    if (!controller.getAutomationDashboardState) {
      await sendDashboardHtml(req, res, 501, renderDisabledServiceHtml('Local Automation service'));
      return;
    }
    const html = renderAutomationDashboardView(
      /** @type {Parameters<typeof renderAutomationDashboardView>[0]} */ (
        /** @type {unknown} */ ({
          ...maybeRedactSsrState(await controller.getAutomationDashboardState()),
          isSameMachine: sameMachine,
          isLoopback: isSameMachineRequest(req),
          canRunMaintenance: isMaintenanceAuthorized(req),
        })
      )
    );
    await sendDashboardHtml(req, res, 200, html);
  });

  on('GET', '/hub', async ({ req, res, parsedUrl, sameMachine, maybeRedactSsrState }) => {
    const services = registry ? registry.list().map((s) => s.getStatus()) : [];
    const [tools, rawSnapshot, readme, version, updateLog] = await Promise.all([
      collectPlaygroundTools(),
      controller.getStatusSnapshot(),
      loadReadmeHtml(README_PATH, { repoBaseUrl: GITHUB_REPO_URL, repoBranch: 'main' }),
      getPackageVersion(),
      sameMachine && controller.getUpdateLogTail
        ? controller.getUpdateLogTail(150).catch(() => null)
        : Promise.resolve(null),
    ]);
    const snapshot = maybeRedactSsrState(rawSnapshot);
    const rawUpdateStatus = /** @type {Record<string, unknown> | null} */ (
      (controller.getUpdateStatus ? await controller.getUpdateStatus() : snapshot.update) ?? null
    );
    const updateStatus = rawUpdateStatus ? redactForRequest(req, rawUpdateStatus) : null;
    const releaseObj = /** @type {{ releaseNotes?: string } | null | undefined} */ (updateStatus?.release);
    const releaseNotesHtml =
      typeof releaseObj?.releaseNotes === 'string' && releaseObj.releaseNotes.trim()
        ? renderMarkdownToHtml(releaseObj.releaseNotes, { repoBaseUrl: GITHUB_REPO_URL, repoBranch: 'main' }).html
        : '';
    const proxyObj = /** @type {{ paused?: boolean, port?: number } | undefined} */ (snapshot.proxy);
    const activeTab = normalizeHubTab(parsedUrl.searchParams.get('tab'));
    const maintenanceStatus = controller.getMaintenanceStatus
      ? await controller.getMaintenanceStatus().catch(() => null)
      : null;
    const html = renderDeveloperHubView({
      services,
      tools,
      activeTab,
      readme,
      runtime: {
        version,
        nodeVersion: RUNTIME_INFO.nodeVersion,
        osPlatform: RUNTIME_INFO.osPlatform,
        osArch: RUNTIME_INFO.osArch,
        osRelease: RUNTIME_INFO.osRelease,
        dashboardPort: getPort(),
        gatewayPort: typeof proxyObj?.port === 'number' ? proxyObj.port : null,
        enabledServices: services.filter((s) => s.enabled !== false).map((s) => s.id),
        totalServices: services.length,
        portableMode: Boolean(snapshot.portableMode),
      },
      proxy: proxyObj,
      advancedMode: Boolean(/** @type {any} */ (snapshot?.settings)?.dashboardAdvancedMode),
      update: updateStatus,
      releaseNotesHtml,
      updateLog,
      maintenance: maintenanceStatus,
      isSameMachine: sameMachine,
      canRunMaintenance: isMaintenanceAuthorized(req),
    });
    await sendDashboardHtml(req, res, 200, html, { csp: HUB_HTML_CSP });
  });

  on(
    'GET',
    '/playground',
    async ({ res, pathname }) => {
      const targetTab = pathname === '/playground' ? 'playground' : pathname === '/api-docs' ? 'api' : 'docs';
      res.writeHead(302, {
        location: `/hub?tab=${targetTab}`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
      });
      res.end();
    },
    ['/api-docs', '/docs']
  );

  // ---- Browser API routes ----

  on('GET', '/api/browser/profiles', async ({ req, res, parsedUrl }) => {
    if (!controller.listBrowserProfiles) {
      sendJson(res, 501, { error: 'Browser profile management is not enabled.' });
      return;
    }
    const engine = parsedUrl.searchParams.get('engine') || undefined;
    await sendCompressedJson(req, res, 200, await controller.listBrowserProfiles({ engine }));
  });

  on('POST', '/api/browser/profiles', async ({ req, res }) => {
    if (!controller.createBrowserProfile) {
      sendJson(res, 501, { error: 'Browser profile management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.createBrowserProfile({
        engine: typeof body.engine === 'string' ? body.engine : undefined,
        name: typeof body.name === 'string' ? body.name : undefined,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: formatSafeErrorMessage(err) });
    }
  });

  on('POST', '/api/browser/profiles/delete', async ({ req, res }) => {
    if (!controller.deleteBrowserProfile) {
      sendJson(res, 501, { error: 'Browser profile management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const engine = typeof body.engine === 'string' ? body.engine : undefined;
    const name = typeof body.name === 'string' ? body.name : '';
    try {
      const result = await controller.deleteBrowserProfile({ engine, name });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: formatSafeErrorMessage(err) });
    }
  });

  on('DELETE', '/api/browser/profiles/:id', async ({ res, parsedUrl, pathname, routeParams }) => {
    const deleteBrowserProfileMatch = [pathname, routeParams.id ?? ''];
    if (!controller.deleteBrowserProfile) {
      sendJson(res, 501, { error: 'Browser profile management is not enabled.' });
      return;
    }
    const engine = parsedUrl.searchParams.get('engine') || undefined;
    try {
      const name = decodeURIComponent(deleteBrowserProfileMatch[1]);
      const result = await controller.deleteBrowserProfile({ engine, name });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: formatSafeErrorMessage(err) });
    }
  });

  on('POST', '/api/browser/launch-cdp', async ({ req, res }) => {
    const isLoopback = isSameMachineRequest(req);
    if (!isLoopback) {
      sendJson(res, 403, { error: 'Launching local Chrome for CDP is restricted to loopback requests.' });
      return;
    }
    if (!controller.launchLocalChromeCdp) {
      sendJson(res, 501, { error: 'CDP launcher is not enabled.' });
      return;
    }
    const body = /** @type {Record<string, unknown>} */ (await readJsonBody(req).catch(() => ({})));
    let port = 9222;
    if (body.port !== undefined) {
      if (typeof body.port !== 'number' || !Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
        sendJson(res, 400, { error: 'Field "port" must be an integer between 1 and 65535.' });
        return;
      }
      port = body.port;
    }
    try {
      const result = await controller.launchLocalChromeCdp({ isLoopback, port });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: formatSafeErrorMessage(err) });
    }
  });

  on('GET', '/api/browser/storage-states', async ({ req, res, parsedUrl }) => {
    if (!controller.listBrowserStorageStates) {
      sendJson(res, 501, { error: 'Browser storage state management is not enabled.' });
      return;
    }
    const engine = parsedUrl.searchParams.get('engine') || undefined;
    try {
      const result = await controller.listBrowserStorageStates({ engine });
      await sendCompressedJson(req, res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: formatSafeErrorMessage(err) });
    }
  });

  on('GET', '/api/browser/storage-states/export', async ({ req, res, parsedUrl }) => {
    if (!controller.exportBrowserStorageState) {
      sendJson(res, 501, { error: 'Browser storage state management is not enabled.' });
      return;
    }
    const trustedLocal = isTrustedLocalRequest(req);
    if (!trustedLocal) {
      sendJson(res, 403, {
        error: 'Exporting browser storage state requires loopback or allowlisted LAN access.',
      });
      return;
    }
    const engine = parsedUrl.searchParams.get('engine') || undefined;
    const name = parsedUrl.searchParams.get('name') || '';
    try {
      const result = await controller.exportBrowserStorageState({ engine, name, isLoopback: trustedLocal });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: formatSafeErrorMessage(err) });
    }
  });

  on('POST', '/api/browser/storage-states/import', async ({ req, res }) => {
    if (!controller.importBrowserStorageState) {
      sendJson(res, 501, { error: 'Browser storage state management is not enabled.' });
      return;
    }
    const trustedLocal = isTrustedLocalRequest(req);
    if (!trustedLocal) {
      sendJson(res, 403, {
        error: 'Importing browser storage state requires loopback or allowlisted LAN access.',
      });
      return;
    }
    const body = await readJsonBody(req, { maxBytes: LARGE_MAX_JSON_BODY_BYTES });
    const engine = typeof body.engine === 'string' ? body.engine : undefined;
    const name = typeof body.name === 'string' ? body.name : '';
    try {
      const result = await controller.importBrowserStorageState({
        engine,
        name,
        state: body.state,
        isLoopback: trustedLocal,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: formatSafeErrorMessage(err) });
    }
  });

  on('POST', '/api/browser/storage-states/delete', async ({ req, res }) => {
    if (!controller.deleteBrowserStorageState) {
      sendJson(res, 501, { error: 'Browser storage state management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const engine = typeof body.engine === 'string' ? body.engine : undefined;
    const name = typeof body.name === 'string' ? body.name : '';
    try {
      const result = await controller.deleteBrowserStorageState({ engine, name });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: formatSafeErrorMessage(err) });
    }
  });

  on('GET', '/api/browser/traces', async ({ req, res }) => {
    if (!controller.listBrowserTraces) {
      sendJson(res, 501, { error: 'Browser trace listing is not enabled.' });
      return;
    }
    await sendCompressedJson(req, res, 200, await controller.listBrowserTraces());
  });

  on('POST', '/api/browser/traces/export-recipe', async ({ req, res }) => {
    if (!controller.exportBrowserTraceAsRecipe) {
      sendJson(res, 501, { error: 'Browser recipe export is not enabled.' });
      return;
    }
    const isLoopback = isTrustedLocalRequest(req);
    if (!isLoopback) {
      sendJson(res, 403, { error: 'Exporting browser recipes is restricted to loopback requests.' });
      return;
    }
    const body = /** @type {Record<string, unknown>} */ (await readJsonBody(req).catch(() => ({})));
    const traceId = typeof body.traceId === 'string' ? body.traceId.trim() : '';
    if (!traceId) {
      sendJson(res, 400, { error: 'Field "traceId" is required.' });
      return;
    }
    /** @type {Record<string, string>} */
    const defaultParams = {};
    if (body.defaultParams && typeof body.defaultParams === 'object' && !Array.isArray(body.defaultParams)) {
      for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (body.defaultParams))) {
        if (typeof v === 'string') defaultParams[k] = v;
      }
    }
    try {
      const result = await controller.exportBrowserTraceAsRecipe({
        traceId,
        name: typeof body.name === 'string' ? body.name : undefined,
        defaultParams,
        isLoopback,
      });
      sendJson(res, 200, result);
    } catch (err) {
      const statusCode = /** @type {{ statusCode?: number }} */ (err)?.statusCode ?? 400;
      sendJson(res, statusCode, { error: formatSafeErrorMessage(err) });
    }
  });

  on('POST', '/api/browser/traces/export-yaml', async ({ req, res }) => {
    if (!controller.exportBrowserTraceAsAutomationYaml) {
      sendJson(res, 501, { error: 'Browser Automation YAML export is not enabled.' });
      return;
    }
    const body = /** @type {Record<string, unknown>} */ (await readJsonBody(req).catch(() => ({})));
    const traceId = typeof body.traceId === 'string' ? body.traceId.trim() : '';
    if (!traceId) {
      sendJson(res, 400, { error: 'Field "traceId" is required.' });
      return;
    }
    try {
      const result = await controller.exportBrowserTraceAsAutomationYaml({
        traceId,
        id: typeof body.id === 'string' ? body.id : undefined,
        name: typeof body.name === 'string' ? body.name : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
      });
      sendJson(res, 200, result);
    } catch (err) {
      const statusCode = /** @type {{ statusCode?: number }} */ (err)?.statusCode ?? 400;
      sendJson(res, statusCode, { error: formatSafeErrorMessage(err) });
    }
  });

  on('GET', '/api/browser/sessions', async ({ req, res }) => {
    if (!controller.listBrowserSessions) {
      sendJson(res, 501, { error: 'Browser session listing is not enabled.' });
      return;
    }
    await sendCompressedJson(req, res, 200, await controller.listBrowserSessions());
  });

  on('POST', '/api/browser/sessions/close', async ({ req, res }) => {
    if (!controller.closeBrowserSession) {
      sendJson(res, 501, { error: 'Browser session management is not enabled.' });
      return;
    }
    const isLoopback = isTrustedLocalRequest(req);
    if (!isLoopback) {
      sendJson(res, 403, { error: 'Closing browser sessions is restricted to loopback requests.' });
      return;
    }
    const body = /** @type {Record<string, unknown>} */ (await readJsonBody(req).catch(() => ({})));
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) {
      sendJson(res, 400, { error: 'Field "sessionId" is required.' });
      return;
    }
    try {
      const result = await controller.closeBrowserSession({ sessionId, isLoopback });
      sendJson(res, result.ok === false ? 400 : 200, result);
    } catch (err) {
      const statusCode = /** @type {{ statusCode?: number }} */ (err)?.statusCode ?? 400;
      sendJson(res, statusCode, { error: formatSafeErrorMessage(err) });
    }
  });

  on('POST', '/api/playwright/restart', async ({ res }) => {
    const status = await controller.restartPlaywright();
    broadcastState(status);
    sendJson(res, 200, { ok: true, status });
  });

  // ---- Folder API routes ----

  on('POST', '/api/folder/mounts', async ({ req, res }) => {
    if (!controller.replaceFolderMounts) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (!Array.isArray(body.mounts)) {
      sendJson(res, 400, { error: 'Missing "mounts" array.' });
      return;
    }
    const mounts = body.mounts
      .filter((m) => m && typeof m === 'object' && typeof m.path === 'string')
      .map((m) => ({
        path: String(m.path).trim(),
        readOnly: Boolean(m.readOnly),
        ...(typeof m.allowRemoteMcp === 'boolean' ? { allowRemoteMcp: m.allowRemoteMcp } : {}),
        ...(Array.isArray(m.skill_paths)
          ? {
              skill_paths: m.skill_paths
                .map((/** @type {unknown} */ s) => (typeof s === 'string' ? s.trim() : ''))
                .filter((/** @type {string} */ s) => s && !/[\r\n\0]/.test(s)),
            }
          : {}),
      }));
    const result = await controller.replaceFolderMounts(mounts);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/folder/mounts/pick', async ({ res }) => {
    if (!controller.pickFolderMount) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const result = await controller.pickFolderMount();
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/folder/mounts/add', async ({ req, res }) => {
    if (!controller.addFolderMount) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.path !== 'string' || !body.path.trim()) {
      sendJson(res, 400, { error: 'Missing "path" field.' });
      return;
    }
    const result = await controller.addFolderMount(body.path.trim(), Boolean(body.readOnly));
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/folder/mounts/remove', async ({ req, res }) => {
    if (!controller.removeFolderMount) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.name !== 'string' || !body.name.trim()) {
      sendJson(res, 400, { error: 'Missing "name" field.' });
      return;
    }
    const result = await controller.removeFolderMount(body.name.trim());
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/folder/mounts/remote', async ({ req, res }) => {
    if (!controller.setFolderMountAllowRemote) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.name !== 'string' || !body.name.trim() || typeof body.allowRemoteMcp !== 'boolean') {
      sendJson(res, 400, { error: 'Missing "name" (string) or "allowRemoteMcp" (boolean) field.' });
      return;
    }
    const result = await controller.setFolderMountAllowRemote(body.name.trim(), body.allowRemoteMcp);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/folder/security', async ({ req, res }) => {
    if (!controller.updateFolderSecurity) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    /** @type {{ readOnly?: boolean, secretGuardEnabled?: boolean, requireWriteApproval?: boolean, shellEnabled?: boolean, enableOpenApi?: boolean, disabledTools?: string[] }} */
    const patch = {};
    if (typeof body.readOnly === 'boolean') patch.readOnly = body.readOnly;
    if (typeof body.secretGuardEnabled === 'boolean') patch.secretGuardEnabled = body.secretGuardEnabled;
    if (typeof body.requireWriteApproval === 'boolean') patch.requireWriteApproval = body.requireWriteApproval;
    if (typeof body.shellEnabled === 'boolean') patch.shellEnabled = body.shellEnabled;
    if (typeof body.enableOpenApi === 'boolean') patch.enableOpenApi = body.enableOpenApi;
    if (Array.isArray(body.disabledTools)) patch.disabledTools = body.disabledTools.map(String);
    const result = await controller.updateFolderSecurity(patch);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/folder/presets', async ({ req, res }) => {
    if (!controller.updateFolderPresets) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (!Array.isArray(body.presets)) {
      sendJson(res, 400, { error: 'Missing "presets" array.' });
      return;
    }
    const result = await controller.updateFolderPresets(/** @type {Array<Record<string, unknown>>} */ (body.presets));
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/folder/presets/run', async ({ req, res }) => {
    if (!controller.runFolderPreset) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const presetId = typeof body.presetId === 'string' ? body.presetId.trim() : '';
    if (!presetId) {
      sendJson(res, 400, { error: 'Missing "presetId".' });
      return;
    }
    const mountName = typeof body.mount === 'string' && body.mount.trim() ? body.mount.trim() : undefined;
    const params =
      body.params && typeof body.params === 'object' && !Array.isArray(body.params)
        ? /** @type {Record<string, unknown>} */ (body.params)
        : undefined;
    const result = await controller.runFolderPreset(presetId, mountName, params);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/folder/presets/test', async ({ req, res }) => {
    if (!controller.testFolderPreset) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const result = await controller.testFolderPreset(body);
    sendJson(res, 200, { ok: true, result });
  });

  on('GET', '/api/folder/presets/suggest', async ({ res, parsedUrl }) => {
    if (!controller.suggestFolderPresets) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const mountName = parsedUrl.searchParams.get('mount') || '';
    sendJson(res, 200, { ok: true, result: await controller.suggestFolderPresets(mountName) });
  });

  on('POST', '/api/folder/jobs/:id/stop', async ({ res, pathname, routeParams }) => {
    const rawParam = routeParams.id ?? '';
    if (!/^[A-Za-z0-9_-]+$/.test(rawParam)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const folderJobStopMatch = [pathname, rawParam];
    if (!controller.stopFolderJob) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const result = await controller.stopFolderJob(folderJobStopMatch[1]);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/folder/index/rebuild', async ({ req, res }) => {
    if (!controller.rebuildFolderIndex) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const mountName = typeof body.mount === 'string' && body.mount.trim() ? body.mount.trim() : undefined;
    const result = await controller.rebuildFolderIndex(mountName);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('GET', '/api/folder/snapshots', async ({ req, res }) => {
    if (!controller.listFolderSnapshots) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const rawSnaps = await controller.listFolderSnapshots();
    const snapshots = rawSnaps.map((snap) => {
      const snapId = String(snap.id ?? '');
      const before = typeof snap.beforeContent === 'string' ? snap.beforeContent : '';
      const after = typeof snap.afterContent === 'string' ? snap.afterContent : '';
      const hash = crypto.createHash('sha1').update(before).update('\0').update(after).digest('hex').slice(0, 12);
      let cached = snapId ? snapshotDiffCache.get(snapId) : undefined;
      if (!cached || cached.beforeLen !== before.length || cached.afterLen !== after.length || cached.hash !== hash) {
        let addedLines = typeof snap.addedLines === 'number' ? snap.addedLines : 0;
        let removedLines = typeof snap.removedLines === 'number' ? snap.removedLines : 0;
        /** @type {string} */
        let diffText;
        const totalBytes = Buffer.byteLength(before, 'utf8') + Buffer.byteLength(after, 'utf8');
        if (totalBytes <= MAX_SNAPSHOT_DIFF_BYTES) {
          if (typeof snap.addedLines !== 'number' || typeof snap.removedLines !== 'number') {
            addedLines = 0;
            removedLines = 0;
            for (const part of diffLines(before, after)) {
              const count = part.count ?? 0;
              if (part.added) addedLines += count;
              else if (part.removed) removedLines += count;
            }
          }
          const label = `${snap.mountName || ''}/${snap.relPath || ''}`.replace(/^\/+/, '');
          diffText = createTwoFilesPatch(label || 'before', label || 'after', before, after);
        } else {
          diffText = '(diff omitted: snapshot exceeds 256 KB)';
        }
        cached = {
          beforeLen: before.length,
          afterLen: after.length,
          hash,
          addedLines,
          removedLines,
          diff: diffText,
        };
        if (snapId) {
          snapshotDiffCache.set(snapId, cached);
        }
      }
      return {
        id: snap.id,
        timestamp: snap.timestamp,
        tool: snap.tool,
        mountName: snap.mountName,
        relPath: snap.relPath,
        reverted: Boolean(snap.reverted),
        addedLines: cached.addedLines,
        removedLines: cached.removedLines,
        diff: cached.diff,
      };
    });
    await sendCompressedJson(req, res, 200, { snapshots }, { etag: true });
  });

  on('GET', '/api/folder/snapshots/diff', async ({ req, res, parsedUrl }) => {
    if (!controller.listFolderSnapshots) {
      sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
      return;
    }
    const snapId = (parsedUrl.searchParams.get('id') || '').trim();
    if (!snapId) {
      sendJson(res, 400, { error: 'Query parameter "id" is required.' });
      return;
    }
    const mode = parsedUrl.searchParams.get('mode') === 'unified' ? 'unified' : 'split';
    const rawSnaps = await controller.listFolderSnapshots();
    const snap = rawSnaps.find((item) => item.id === snapId);
    if (!snap) {
      sendJson(res, 404, { error: `Snapshot "${snapId}" not found.` });
      return;
    }
    const before = typeof snap.beforeContent === 'string' ? snap.beforeContent : '';
    const after = typeof snap.afterContent === 'string' ? snap.afterContent : '';
    const label = `${snap.mountName || ''}/${snap.relPath || ''}`.replace(/^\/+/, '') || String(snap.id || '');
    const totalBytes = Buffer.byteLength(before, 'utf8') + Buffer.byteLength(after, 'utf8');
    if (totalBytes > MAX_SNAPSHOT_DIFF_BYTES) {
      sendJson(res, 413, {
        ok: false,
        error: `Snapshot diff exceeds the ${Math.round(MAX_SNAPSHOT_DIFF_BYTES / 1024)} KB display cap.`,
        id: snap.id,
        mode,
        label,
        totalBytes,
        maxBytes: MAX_SNAPSHOT_DIFF_BYTES,
      });
      return;
    }
    const html = renderStructuredDiffHtml(before, after, { mode });
    const diffText = createTwoFilesPatch(label, label, before, after);
    await sendCompressedJson(req, res, 200, { ok: true, id: snap.id, mode, label, html, diff: diffText });
  });

  on(
    'POST',
    '/api/folder/snapshots/:id/revert',
    async ({ req, res, pathname, routeParams }) => {
      const rawParam = routeParams.id ?? '';
      if (!/^[A-Za-z0-9_-]+$/.test(rawParam)) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
      const folderSnapMatch = [pathname, rawParam];
      if (!controller.revertFolderSnapshot) {
        sendJson(res, 501, { error: 'Local Folder service is not enabled.' });
        return;
      }
      const body = await readJsonBody(req);
      const result = await controller.revertFolderSnapshot(folderSnapMatch[1], Boolean(body.force));
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, result });
    },
    ['/api/folder/snapshots/:id/rollback']
  );

  // ---- Desktop API routes ----

  on('POST', '/api/desktop/settings', async ({ req, res }) => {
    if (!controller.updateDesktopSettings) {
      sendJson(res, 501, { error: 'Local Desktop service is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const result = await controller.updateDesktopSettings(body);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('GET', '/api/desktop/remote/devices', async ({ req, res }) => {
    if (!controller.listRemoteDesktopDevices) {
      sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
      return;
    }
    const result = await controller.listRemoteDesktopDevices();
    await sendCompressedJson(req, res, 200, result);
  });

  on('GET', '/api/desktop/remote/shares', async ({ req, res }) => {
    if (!controller.listRemoteDesktopShares) {
      sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
      return;
    }
    const result = await controller.listRemoteDesktopShares();
    await sendCompressedJson(req, res, 200, result);
  });

  on('POST', '/api/desktop/remote/revoke', async ({ req, res }) => {
    if (!controller.revokeRemoteDesktopShare) {
      sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const shareId = typeof body.shareId === 'string' ? body.shareId.trim() : '';
    const clientIp = normalizeIp(req.socket.remoteAddress || '');
    const result = await controller.revokeRemoteDesktopShare({ shareId, clientIp });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
    const payload = { ...result };
    delete payload.statusCode;
    if (statusCode < 400) {
      broadcastEvent('remote_shares_changed', { action: 'revoke', shareId });
    }
    sendJson(res, statusCode, payload);
  });

  on('GET', '/api/desktop/remote/logs', async ({ req, res, parsedUrl }) => {
    if (!controller.getMeshCentralLogs) {
      sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
      return;
    }
    const rawLimit = Number(parsedUrl.searchParams.get('limit') || 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.round(rawLimit))) : 100;
    const result = await controller.getMeshCentralLogs({ limit });
    await sendCompressedJson(req, res, 200, result);
  });

  on('POST', '/api/desktop/remote/launch', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        ok: false,
        error: 'Forbidden: launching Remote Desktop requires loopback or an allowlisted LAN IP.',
      });
      return;
    }
    if (!controller.launchRemoteDesktop) {
      sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
      return;
    }
    await readJsonBody(req);
    const clientIp = normalizeIp(req.socket.remoteAddress || '');
    const result = await controller.launchRemoteDesktop({
      requestHost: typeof req.headers.host === 'string' ? req.headers.host : null,
      clientIp,
    });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 503 : 200;
    const payload = { ...result };
    delete payload.statusCode;
    sendJson(res, statusCode, payload);
  });

  on('POST', '/api/desktop/remote/install-agent', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        ok: false,
        error: 'Forbidden: installing Remote Desktop agent requires loopback or an allowlisted LAN IP.',
      });
      return;
    }
    if (!controller.installRemoteDesktopAgent) {
      sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
      return;
    }
    await readJsonBody(req);
    const isLoopback = isTrustedLocalRequest(req);
    const result = await controller.installRemoteDesktopAgent({ isLoopback });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
    const { statusCode: _statusCode, ...payload } = result;
    if (result.ok) {
      broadcastState(await controller.getStatusSnapshot());
    }
    sendJson(res, statusCode, payload);
  });

  on('POST', '/api/desktop/remote/uninstall-agent', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        ok: false,
        error: 'Forbidden: uninstalling Remote Desktop agent requires loopback or an allowlisted LAN IP.',
      });
      return;
    }
    if (!controller.uninstallRemoteDesktopAgent) {
      sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
      return;
    }
    await readJsonBody(req);
    const isLoopback = isTrustedLocalRequest(req);
    const result = await controller.uninstallRemoteDesktopAgent({ isLoopback });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
    const payload = { ...result };
    delete payload.statusCode;
    if (result.ok) {
      broadcastState(await controller.getStatusSnapshot());
    }
    sendJson(res, statusCode, payload);
  });

  on('POST', '/api/desktop/remote/revoke-all', async ({ req, res }) => {
    if (!controller.revokeAllRemoteDesktopShares) {
      sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
      return;
    }
    await readJsonBody(req);
    const clientIp = normalizeIp(req.socket.remoteAddress || '');
    const result = await controller.revokeAllRemoteDesktopShares({ clientIp });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 503 : 200;
    const payload = { ...result };
    delete payload.statusCode;
    if (statusCode < 400) {
      broadcastEvent('remote_shares_changed', { action: 'revoke_all' });
    }
    sendJson(res, statusCode, payload);
  });

  on('POST', '/api/desktop/remote/restart', async ({ req, res }) => {
    if (!controller.restartMeshCentral) {
      sendJson(res, 501, { error: 'Remote Desktop (MeshCentral) is not enabled.' });
      return;
    }
    await readJsonBody(req);
    try {
      const result = await controller.restartMeshCentral();
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const statusCode =
        err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 503;
      sendJson(res, statusCode, { ok: false, error: formatSafeErrorMessage(err) });
    }
  });
}
