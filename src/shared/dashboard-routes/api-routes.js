// @ts-check
import crypto from 'node:crypto';
import { renderSVG } from 'uqr';
import {
  buildClientConfigPayload,
  getDefaultClientConfigPath,
  writeClientConfigFile,
} from '../client-config-generator.js';
import { GITHUB_REPO_URL } from '../dashboard-hub.js';
import { normalizeIp, redactLanStatusPayload } from '../dashboard-security.js';
import {
  CACHED_API_DOCS_DOWNLOAD_BODY,
  CACHED_API_DOCS_DOWNLOAD_BYTES,
  CACHED_API_DOCS_PAYLOAD,
  getPackageVersion,
  readJsonBody,
  sendJson,
} from '../dashboard-static.js';
import { sendCompressedJson } from '../http-utils.js';
import { renderMarkdownToHtml } from '../markdown-renderer.js';
import { SELF_REPAIR_SERVICE_IDS } from '../service-self-repair.js';
import { VALID_TOGGLEABLE_PROVIDER_IDS } from '../settings-store.js';

const VALID_PROVIDER_SET = new Set(VALID_TOGGLEABLE_PROVIDER_IDS);
/** @type {Set<string>} */
const VALID_SELF_REPAIR_SERVICES = new Set(SELF_REPAIR_SERVICE_IDS);
const ALLOWED_SCREENSHOT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/**
 * @typedef {{
 *   on: import('../dashboard-static.js').DashboardRouteRegister,
 *   controller: import('../dashboard-server.js').DashboardController,
 *   registry: import('../service-plugin.js').ServiceRegistry | null,
 *   screenshotGallery: import('../../local-browser/mcp-transform.js').ScreenshotGallery | null,
 *   sseClients: Set<import('node:http').ServerResponse>,
 *   lanSseClients: WeakSet<import('node:http').ServerResponse>,
 *   sseClientsByIp: Map<string, number>,
 *   sseEventStore: import('../mcp-transport.js').SseEventStore,
 *   maxSseClients: number,
 *   maxSseClientsPerIp: number,
 *   collectPlaygroundTools: () => Promise<Array<{ service: string, name: string, description: string, inputSchema: Record<string, unknown> }>>,
 *   isTrustedLocalRequest: (req: import('node:http').IncomingMessage) => boolean,
 *   isMaintenanceAuthorized: (req: import('node:http').IncomingMessage) => boolean,
 *   redactForRequest: <T>(req: import('node:http').IncomingMessage, payload: T) => T,
 *   broadcastState: (snapshot: Record<string, unknown>) => void,
 *   broadcastEvent: (eventName: string, payload: unknown) => void,
 *   trackStreamClient: (map: Map<string, number>, ip: string, res: import('node:http').ServerResponse) => void,
 *   releaseStreamClient: (map: Map<string, number>, res: import('node:http').ServerResponse) => void,
 * }} DashboardApiRouteDeps
 */

/**
 * Registers core dashboard control, status, SSE, auth, keyring, tunnel,
 * service-orchestration, update, maintenance, and lifecycle API routes.
 *
 * @param {DashboardApiRouteDeps} deps
 */
export function registerDashboardApiRoutes(deps) {
  const {
    on,
    controller,
    registry,
    screenshotGallery,
    sseClients,
    lanSseClients,
    sseClientsByIp,
    sseEventStore,
    maxSseClients,
    maxSseClientsPerIp,
    collectPlaygroundTools,
    isTrustedLocalRequest,
    isMaintenanceAuthorized,
    redactForRequest,
    broadcastState,
    broadcastEvent,
    trackStreamClient,
    releaseStreamClient,
  } = deps;

  on('GET', '/api/docs', async ({ req, res, parsedUrl }) => {
    if (parsedUrl.searchParams.get('download') === '1') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="local-mcp-api-docs.json"',
        'content-length': CACHED_API_DOCS_DOWNLOAD_BYTES,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
      });
      res.end(CACHED_API_DOCS_DOWNLOAD_BODY);
      return;
    }
    await sendCompressedJson(req, res, 200, CACHED_API_DOCS_PAYLOAD, { etag: true });
  });

  on('GET', '/api/playground/tools', async ({ req, res }) => {
    const tools = await collectPlaygroundTools();
    await sendCompressedJson(req, res, 200, { tools });
  });

  on('POST', '/api/playground/invoke', async ({ req, res }) => {
    req.setTimeout?.(0);
    const snap = await controller.getStatusSnapshot();
    const proxyInfo = /** @type {{ paused?: boolean } | undefined} */ (snap?.proxy);
    if (proxyInfo?.paused) {
      sendJson(res, 503, { error: 'Server is paused by operator.' });
      return;
    }
    const body = await readJsonBody(req);
    const serviceId = typeof body.service === 'string' ? body.service.trim() : '';
    const toolName = typeof body.tool === 'string' ? body.tool.trim() : '';
    const toolArgs =
      body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
        ? /** @type {Record<string, unknown>} */ (body.arguments)
        : {};
    if (!serviceId || !toolName) {
      sendJson(res, 400, { error: 'service and tool are required.' });
      return;
    }
    const svc = registry?.get(serviceId) ?? null;
    if (!svc) {
      sendJson(res, 404, { error: `Service "${serviceId}" not found.` });
      return;
    }
    const svcStatus = svc.getStatus();
    if (!svcStatus.enabled || svcStatus.state === 'stopped' || svcStatus.state === 'paused') {
      sendJson(res, 503, { error: `Service "${serviceId}" is currently ${svcStatus.state || 'disabled'}.` });
      return;
    }
    const maybeBase = /** @type {{ _dispatchRpc?: Function, scopes?: string[] }} */ (/** @type {unknown} */ (svc));
    if (typeof maybeBase._dispatchRpc !== 'function') {
      sendJson(res, 501, { error: `Playground invocation is not supported for "${serviceId}".` });
      return;
    }
    const rpcRes = await maybeBase._dispatchRpc(
      {
        jsonrpc: '2.0',
        id: `pg-${crypto.randomUUID()}`,
        method: 'tools/call',
        params: { name: toolName, arguments: toolArgs },
      },
      { method: 'token', scopes: [...(svc.scopes ?? [])] },
      normalizeIp(req.socket?.remoteAddress || '127.0.0.1'),
      'POST',
      '/playground'
    );
    sendJson(res, 200, rpcRes ?? { error: 'Empty response' });
  });

  on('GET', '/api/status', async ({ req, res }) => {
    const rawStatus = await controller.getStatusSnapshot();
    const status = isTrustedLocalRequest(req) ? rawStatus : redactLanStatusPayload(rawStatus);
    await sendCompressedJson(req, res, 200, status, { etag: true });
  });

  on('GET', '/api/agent/status', async ({ res, parsedUrl }) => {
    if (!controller.getAgentStatus) {
      sendJson(res, 501, { error: 'Task agent is not enabled.' });
      return;
    }
    const force = parsedUrl.searchParams.get('force') === '1';
    const agent = await controller.getAgentStatus(force);
    sendJson(res, 200, { ok: true, agent });
  });

  on('POST', '/api/agent/probe', async ({ req, res }) => {
    if (!controller.probeAgent) {
      sendJson(res, 501, { error: 'Task agent is not enabled.' });
      return;
    }
    const status = await controller.probeAgent();
    broadcastState(status);
    sendJson(res, 200, { ok: true, status: redactForRequest(req, status) });
  });

  on('POST', '/api/agent/secrets', async ({ req, res }) => {
    if (!controller.updateLlmSecrets) {
      sendJson(res, 501, { error: 'LLM secrets management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const status = await controller.updateLlmSecrets(body);
    broadcastState(status);
    sendJson(res, 200, { ok: true, status });
  });

  on('POST', '/api/agent/test', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, { error: 'Forbidden: agent testing requires loopback or an allowlisted LAN IP.' });
      return;
    }
    if (!controller.testAgent) {
      sendJson(res, 501, { error: 'Task agent testing is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const rawProvider = typeof body.providerId === 'string' ? body.providerId.trim().toLowerCase() : undefined;
    if (
      rawProvider !== undefined &&
      rawProvider !== '' &&
      !VALID_PROVIDER_SET.has(/** @type {import('../settings-store.js').ToggleableProviderId} */ (rawProvider))
    ) {
      sendJson(res, 400, { error: `Unknown providerId "${rawProvider}".` });
      return;
    }
    const providerId = rawProvider
      ? /** @type {import('../settings-store.js').ToggleableProviderId} */ (rawProvider)
      : undefined;
    const result = await controller.testAgent(providerId);
    sendJson(res, 200, result);
  });

  on('GET', '/api/qr', async ({ req, res, parsedUrl }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: QR code generation for connector URLs is restricted to same-machine loopback access.',
      });
      return;
    }
    const target = parsedUrl.searchParams.get('target') || 'sharedPublicMcp';
    const allowedTargets = new Set(['sharedPublicMcp', 'sharedLocalMcp']);
    if (!allowedTargets.has(target)) {
      sendJson(res, 400, { error: 'Invalid QR target.' });
      return;
    }
    const status = await controller.getStatusSnapshot();
    const urls = /** @type {Record<string, string | null> | undefined} */ (status.urls);
    const urlValue = urls?.[target];
    if (!urlValue) {
      sendJson(res, 404, { error: 'Requested connector URL is currently unavailable.' });
      return;
    }
    const svg = renderSVG(urlValue, { ecc: 'M', border: 2 });
    res.writeHead(200, {
      'content-type': 'image/svg+xml; charset=utf-8',
      'content-length': String(Buffer.byteLength(svg)),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
    });
    res.end(svg);
  });

  on('POST', '/api/clients/connect', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, { error: 'One-click client config patching is restricted to loopback requests only.' });
      return;
    }
    const body = await readJsonBody(req);
    const client = typeof body.client === 'string' ? body.client.trim().toLowerCase() : '';
    const service =
      typeof body.service === 'string' && body.service.trim() ? body.service.trim().toLowerCase() : 'shared';
    const dryRun = body.dryRun !== false;
    const reveal = body.reveal === true;
    if (!client) {
      sendJson(res, 400, {
        error: 'Field "client" is required (e.g. claude-desktop, cursor, vscode, windsurf, antigravity).',
      });
      return;
    }
    const statusSnap = await controller.getStatusSnapshot();
    const proxyObj = /** @type {{ port?: number } | undefined} */ (statusSnap.proxy);
    const gatewayObj = /** @type {{ port?: number, token?: string } | undefined} */ (statusSnap.gateway);
    const tunnelObj = /** @type {{ publicBaseUrl?: string | null, publicUrl?: string | null } | undefined} */ (
      statusSnap.tunnel
    );
    const gatewayPort =
      typeof proxyObj?.port === 'number'
        ? proxyObj.port
        : typeof gatewayObj?.port === 'number'
          ? gatewayObj.port
          : 8932;
    const publicBaseUrl = tunnelObj?.publicBaseUrl ?? tunnelObj?.publicUrl ?? null;
    const activeToken = isTrustedLocalRequest(req)
      ? typeof controller.getActiveGatewayToken === 'function'
        ? controller.getActiveGatewayToken()
        : typeof gatewayObj?.token === 'string'
          ? gatewayObj.token
          : undefined
      : undefined;
    try {
      const generated = buildClientConfigPayload({
        client,
        service,
        gatewayPort,
        token: activeToken || undefined,
        reveal: reveal && isTrustedLocalRequest(req),
        publicBaseUrl,
      });
      const targetPath = getDefaultClientConfigPath(client, client === 'cursor' ? { global: true } : undefined);
      if (dryRun || !targetPath) {
        sendJson(res, 200, {
          ok: true,
          dryRun: true,
          client,
          service,
          targetPath,
          serverName: generated.serverName,
          snippet: JSON.stringify(generated.payload, null, 2),
        });
        return;
      }
      const written = await writeClientConfigFile({
        targetPath,
        client,
        serverName: generated.serverName,
        rootKey: generated.rootKey,
        payload: generated.payload,
        reveal,
      });
      sendJson(res, 200, {
        ok: true,
        dryRun: false,
        client,
        service,
        targetPath: written.targetPath,
        backupPath: written.backupPath,
        serverName: generated.serverName,
      });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  on('GET', '/api/screenshots/:id', async ({ res, pathname, routeParams }) => {
    const rawParam = routeParams.id ?? '';
    if (!/^[A-Za-z0-9_-]+$/.test(rawParam)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const screenshotMatch = [pathname, rawParam];
    const stored = screenshotGallery?.get(screenshotMatch[1]) ?? null;
    if (!stored) {
      sendJson(res, 404, { error: 'Screenshot not found.' });
      return;
    }
    const mimeType = String(stored.mimeType || '').toLowerCase();
    if (!ALLOWED_SCREENSHOT_MIMES.has(mimeType)) {
      sendJson(res, 415, { error: 'Unsupported screenshot media type.' });
      return;
    }
    res.writeHead(200, {
      'content-type': mimeType,
      'content-length': String(stored.buffer.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    });
    res.end(stored.buffer);
  });

  on('POST', '/api/screenshots/clear', async ({ req, res }) => {
    if (!controller.clearScreenshots) {
      sendJson(res, 501, { error: 'Screenshot gallery is not enabled.' });
      return;
    }
    const body = /** @type {Record<string, unknown>} */ (await readJsonBody(req).catch(() => ({})));
    const serviceId =
      typeof body.serviceId === 'string' && (body.serviceId === 'browser' || body.serviceId === 'desktop')
        ? body.serviceId
        : undefined;
    const status = await controller.clearScreenshots(serviceId);
    broadcastState(status);
    sendJson(res, 200, { ok: true, status });
  });

  on('GET', '/api/events', async ({ req, res }) => {
    const sseIp = normalizeIp(req.socket?.remoteAddress || '127.0.0.1');
    if (sseClients.size >= maxSseClients || (sseClientsByIp.get(sseIp) ?? 0) >= maxSseClientsPerIp) {
      sendJson(res, 503, { error: 'Too many SSE clients connected.' });
      return;
    }
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      sseClients.delete(res);
      lanSseClients.delete(res);
      releaseStreamClient(sseClientsByIp, res);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore teardown write errors.
        }
      }
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
    req.setTimeout?.(0);
    res.setTimeout(0);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    });
    const isTrusted = isTrustedLocalRequest(req);
    res.flushHeaders();
    res.write(': connected\n\n');
    const rawLastEventId = req.headers['last-event-id'];
    const lastEventId = typeof rawLastEventId === 'string' ? rawLastEventId.trim() : '';
    if (lastEventId && !req.destroyed && !res.writableEnded && !res.destroyed) {
      const missed = sseEventStore.getEventsAfter(isTrusted ? 'local' : 'lan', lastEventId);
      if (missed && missed.length > 0) {
        for (const frame of missed) {
          if (req.destroyed || res.writableEnded || res.destroyed) break;
          res.write(frame);
        }
      }
    }
    if (!req.destroyed && !res.writableEnded && !res.destroyed) {
      if (!isTrusted) {
        lanSseClients.add(res);
      }
      sseClients.add(res);
      trackStreamClient(sseClientsByIp, sseIp, res);
    }
  });

  on('POST', '/api/pause', async ({ req, res }) => {
    const body = await readJsonBody(req);
    const paused = typeof body.paused === 'boolean' ? body.paused : undefined;
    const status = await controller.setPaused(paused);
    broadcastState(status);
    sendJson(res, 200, { ok: true, status });
  });

  on('POST', '/api/funnel', async ({ req, res }) => {
    const body = await readJsonBody(req);
    if (typeof body.enabled !== 'boolean') {
      sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
      return;
    }
    const status = await controller.setFunnelEnabled(body.enabled);
    broadcastState(status);
    sendJson(res, 200, { ok: true, status });
  });

  on('POST', '/api/startup', async ({ req, res }) => {
    if (!controller.setStartupEnabled) {
      sendJson(res, 501, { error: 'Windows startup configuration is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.enabled !== 'boolean') {
      sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
      return;
    }
    const status = await controller.setStartupEnabled(body.enabled);
    broadcastState(status);
    sendJson(res, 200, { ok: true, status });
  });

  on('GET', '/api/approvals', async ({ req, res }) => {
    const status = await controller.getStatusSnapshot();
    const rawPending = Array.isArray(status.approvals) ? status.approvals : [];
    const pending = redactForRequest(req, rawPending);
    const grants = !isTrustedLocalRequest(req)
      ? []
      : Array.isArray(status.approvalGrants)
        ? status.approvalGrants
        : controller.listApprovalGrants
          ? await controller.listApprovalGrants()
          : [];
    await sendCompressedJson(req, res, 200, { ok: true, pending, grants });
  });

  on('GET', '/api/approvals/grants', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, { error: 'Forbidden: approval grants are restricted to same-machine loopback access.' });
      return;
    }
    const grants = controller.listApprovalGrants ? await controller.listApprovalGrants() : [];
    sendJson(res, 200, { ok: true, grants });
  });

  on('POST', '/api/approvals/grants/revoke-all', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: revoking approval grants is restricted to same-machine loopback access.',
      });
      return;
    }
    if (!controller.revokeAllApprovalGrants) {
      sendJson(res, 501, { error: 'Approval grants are not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
    const result = await controller.revokeAllApprovalGrants(reason);
    broadcastState(result.status);
    sendJson(res, 200, { ok: true, revoked: result.revoked, status: result.status });
  });

  on('POST', '/api/approvals/grants/:id/revoke', async ({ req, res, pathname, routeParams }) => {
    const rawParam = routeParams.id ?? '';
    if (!/^[A-Za-z0-9_-]+$/.test(rawParam)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const revokeGrantMatch = [pathname, rawParam];
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: revoking approval grants is restricted to same-machine loopback access.',
      });
      return;
    }
    if (!controller.revokeApprovalGrant) {
      sendJson(res, 501, { error: 'Approval grants are not enabled.' });
      return;
    }
    const result = await controller.revokeApprovalGrant(revokeGrantMatch[1]);
    if (!result.found) {
      sendJson(res, 404, { error: 'Approval grant not found or already expired.' });
      return;
    }
    broadcastState(result.status);
    sendJson(res, 200, { ok: true, status: result.status });
  });

  on('POST', '/api/approvals/:id/decide', async ({ req, res, pathname, routeParams }) => {
    const rawParam = routeParams.id ?? '';
    if (!/^[A-Za-z0-9_-]+$/.test(rawParam)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const approvalMatch = [pathname, rawParam];
    if (!controller.decideApproval) {
      sendJson(res, 501, { error: 'Approval queue is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.approved !== 'boolean') {
      sendJson(res, 400, { error: 'Missing boolean "approved" field.' });
      return;
    }
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    /** @type {import('../approval-queue.js').GrantOptions | undefined} */
    let grantOptions;
    if (body.grantDurationMs !== undefined) {
      if (
        typeof body.grantDurationMs !== 'number' ||
        !Number.isInteger(body.grantDurationMs) ||
        body.grantDurationMs < 60_000 ||
        body.grantDurationMs > 3_600_000
      ) {
        sendJson(res, 400, { error: 'grantDurationMs must be an integer between 60000 and 3600000.' });
        return;
      }
      /** @type {number | null | undefined} */
      let maxUses;
      if (body.grantMaxUses !== undefined && body.grantMaxUses !== null) {
        if (
          typeof body.grantMaxUses !== 'number' ||
          !Number.isInteger(body.grantMaxUses) ||
          body.grantMaxUses < 1 ||
          body.grantMaxUses > 100
        ) {
          sendJson(res, 400, { error: 'grantMaxUses must be an integer between 1 and 100.' });
          return;
        }
        maxUses = body.grantMaxUses;
      }
      grantOptions = { durationMs: body.grantDurationMs, ...(maxUses !== undefined ? { maxUses } : {}) };
    }
    const result = await controller.decideApproval(approvalMatch[1], body.approved, reason, grantOptions);
    if (!result.found) {
      sendJson(res, 404, { error: 'Approval request not found or already resolved.' });
      return;
    }
    broadcastState(result.status);
    sendJson(res, 200, { ok: true, status: result.status });
  });

  on('POST', '/api/token/rotate', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, { error: 'Forbidden: token rotation is restricted to same-machine loopback access.' });
      return;
    }
    const rotated = await controller.rotateToken();
    const status = await controller.getStatusSnapshot();
    broadcastState(status);
    sendJson(res, 200, { ok: true, secret: rotated.secret ?? null, status });
  });

  on('GET', '/api/shared/status', async ({ req, res }) => {
    if (!controller.getSharedDashboardState) {
      sendJson(res, 501, { error: 'Shared multi-service status is not enabled.' });
      return;
    }
    const sharedState = await controller.getSharedDashboardState();
    await sendCompressedJson(
      req,
      res,
      200,
      isTrustedLocalRequest(req) ? sharedState : redactLanStatusPayload(sharedState)
    );
  });

  on('POST', '/api/shared/settings', async ({ req, res }) => {
    if (!controller.updateSharedSettings) {
      sendJson(res, 501, { error: 'Shared settings updates are not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const result = await controller.updateSharedSettings(body);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/webhooks/test', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, { error: 'Forbidden: webhook testing is restricted to same-machine loopback access.' });
      return;
    }
    if (!controller.testWebhooks) {
      sendJson(res, 501, { error: 'Webhook alerts are not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const targetId = typeof body.targetId === 'string' && body.targetId.trim() ? body.targetId.trim() : undefined;
    const result = await controller.testWebhooks({ ...(targetId ? { targetId } : {}) });
    sendJson(res, 200, result);
  });

  on('POST', '/api/services/:id/enable', async ({ req, res, pathname, routeParams }) => {
    const rawParam = routeParams.id ?? '';
    if (!/^[a-z0-9-]+$/.test(rawParam)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const svcEnableMatch = [pathname, rawParam];
    if (!controller.setServiceEnabled) {
      sendJson(res, 501, { error: 'Service orchestration is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.enabled !== 'boolean') {
      sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
      return;
    }
    const result = await controller.setServiceEnabled(svcEnableMatch[1], body.enabled);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/services/restart-all', async ({ req, res }) => {
    if (!controller.restartAllServices) {
      sendJson(res, 501, { error: 'Service orchestration is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const mode = body.mode === 'full' ? 'full' : 'quick';
    const result = await controller.restartAllServices(mode);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/services/:id/restart', async ({ req, res, pathname, routeParams }) => {
    const rawParam = routeParams.id ?? '';
    if (!/^[a-z0-9-]+$/.test(rawParam)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const svcRestartMatch = [pathname, rawParam];
    if (!controller.restartService) {
      sendJson(res, 501, { error: 'Service orchestration is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const mode = body.mode === 'full' ? 'full' : 'quick';
    const result = await controller.restartService(svcRestartMatch[1], mode);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/services/:id/self-repair', async ({ req, res, pathname, routeParams }) => {
    const rawParam = routeParams.id ?? '';
    if (!/^[a-z0-9-]+$/.test(rawParam)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const svcSelfRepairMatch = [pathname, rawParam];
    const serviceId = svcSelfRepairMatch[1];
    if (!VALID_SELF_REPAIR_SERVICES.has(serviceId)) {
      sendJson(res, 400, { error: `Unknown service "${serviceId}".` });
      return;
    }
    if (!isMaintenanceAuthorized(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: service self-repair requires loopback or enabled LAN access.',
      });
      return;
    }
    if (!controller.runServiceSelfRepair) {
      sendJson(res, 501, { error: 'Service self-repair is not supported in this mode.' });
      return;
    }
    const body = await readJsonBody(req);
    const forceKillPortConflict = body.forceKillPortConflict === true;
    if (forceKillPortConflict && !isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        ok: false,
        error: 'Forbidden: force-killing port conflicts requires loopback or an allowlisted LAN IP.',
      });
      return;
    }
    const clientIp = normalizeIp(req.socket.remoteAddress || '');
    const result = await controller.runServiceSelfRepair(serviceId, {
      isLoopback: isTrustedLocalRequest(req),
      clientIp,
      forceKillPortConflict,
      switchPort: body.switchPort === true,
    });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : 200;
    const payload = { ...result };
    delete payload.statusCode;
    if (statusCode !== 403 && statusCode !== 409) {
      broadcastState(await controller.getStatusSnapshot());
      broadcastEvent('service_self_repair', {
        serviceId,
        ok: Boolean(payload.ok),
        summary: typeof payload.summary === 'string' ? payload.summary : '',
      });
    }
    sendJson(res, statusCode, payload);
  });

  on('POST', '/api/services/:id/tray', async ({ req, res, pathname, routeParams }) => {
    const rawParam = routeParams.id ?? '';
    if (!/^[a-z0-9-]+$/.test(rawParam)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const svcTrayMatch = [pathname, rawParam];
    if (!controller.setServiceTrayEnabled) {
      sendJson(res, 501, { error: 'Per-service tray management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.enabled !== 'boolean') {
      sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
      return;
    }
    const result = await controller.setServiceTrayEnabled(svcTrayMatch[1], body.enabled);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/services/:id/elevated', async ({ req, res, pathname, routeParams }) => {
    const rawParam = routeParams.id ?? '';
    if (!/^[a-z0-9-]+$/.test(rawParam)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const svcElevatedMatch = [pathname, rawParam];
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: toggling Elevated Access is restricted to same-machine loopback access.',
      });
      return;
    }
    if (!controller.setServiceElevated) {
      sendJson(res, 501, { error: 'Elevated Access management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.enabled !== 'boolean') {
      sendJson(res, 400, { error: 'Missing boolean "enabled" field.' });
      return;
    }
    const result = await controller.setServiceElevated(svcElevatedMatch[1], body.enabled, {
      persistTask: Boolean(body.persistTask),
      includeTerminal: Boolean(body.includeTerminal),
    });
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/elevated-worker/task', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: managing the Elevated Worker Scheduled Task is restricted to same-machine loopback access.',
      });
      return;
    }
    if (process.platform !== 'win32') {
      sendJson(res, 400, { error: 'Prompt-free Elevated Worker Scheduled Task is only supported on Windows.' });
      return;
    }
    if (!controller.manageElevatedWorkerTask) {
      sendJson(res, 501, { error: 'Elevated Worker Scheduled Task management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (body.action !== 'install' && body.action !== 'uninstall') {
      sendJson(res, 400, { error: 'Missing or invalid "action" field ("install" or "uninstall").' });
      return;
    }
    const result = await controller.manageElevatedWorkerTask({
      action: body.action,
      allowElevatedTerminal: Boolean(body.allowElevatedTerminal),
    });
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/tunnel/provider', async ({ req, res }) => {
    if (!controller.setTunnelProvider) {
      sendJson(res, 501, { error: 'Tunnel provider switching is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const provider = String(body.provider ?? '');
    if (
      provider !== 'tailscale' &&
      provider !== 'cloudflare-quick' &&
      provider !== 'cloudflare-named' &&
      provider !== 'none'
    ) {
      sendJson(res, 400, { error: 'Invalid tunnel provider.' });
      return;
    }
    const opts = {
      cloudflareToken:
        typeof body.cloudflareToken === 'string' && body.cloudflareToken.trim().length > 0
          ? body.cloudflareToken.trim()
          : undefined,
      clearCloudflareToken: body.clearCloudflareToken === true,
      cloudflareHostname: typeof body.cloudflareHostname === 'string' ? body.cloudflareHostname : undefined,
    };
    const result = await controller.setTunnelProvider(provider, opts);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/tunnel/regenerate', async ({ res }) => {
    if (!controller.regenerateTunnel) {
      sendJson(res, 501, { error: 'Tunnel regeneration is not enabled.' });
      return;
    }
    const result = await controller.regenerateTunnel();
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/keyring/rotate', async ({ req, res }) => {
    if (!controller.rotateKeyringKey) {
      sendJson(res, 501, { error: 'Keyring management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const keyId = typeof body.keyId === 'string' ? body.keyId : undefined;
    const revokeOAuth = Boolean(body.revokeOAuth);
    const result = await controller.rotateKeyringKey(keyId, revokeOAuth);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  const VALID_KEY_TOOL_PROFILES = new Set([
    'all',
    'full',
    'readonly',
    'browser-readonly',
    'automation',
    'code',
    'minimal_coding',
    'codex_compat',
    'web',
    'ops',
    'minimal',
    'auto',
    'custom',
  ]);

  on('POST', '/api/keyring/add', async ({ req, res }) => {
    if (!controller.addKeyringKey) {
      sendJson(res, 501, { error: 'Keyring management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Master Key';
    const allowedServices = Array.isArray(body.allowedServices) ? body.allowedServices.map((s) => String(s)) : null;
    const allowedScopes = Array.isArray(body.allowedScopes) ? body.allowedScopes.map((s) => String(s)) : null;
    /** @type {{ toolProfile?: string, allowedTools?: string[] | null, dynamicTools?: boolean, expiresAt?: string | null, rateLimitPerMin?: number | null }} */
    const extra = {};
    if (typeof body.toolProfile === 'string' && body.toolProfile.trim()) {
      const tp = body.toolProfile.trim();
      if (!VALID_KEY_TOOL_PROFILES.has(tp)) {
        sendJson(res, 400, { error: `Invalid toolProfile "${tp}".` });
        return;
      }
      extra.toolProfile = tp;
    }
    if (body.allowedTools !== undefined) {
      extra.allowedTools = Array.isArray(body.allowedTools)
        ? body.allowedTools.map((t) => String(t).trim()).filter(Boolean)
        : null;
    }
    if (body.dynamicTools !== undefined) {
      extra.dynamicTools = Boolean(body.dynamicTools);
    }
    if (body.expiresAt !== undefined) {
      extra.expiresAt = typeof body.expiresAt === 'string' && body.expiresAt.trim() ? body.expiresAt.trim() : null;
    }
    if (body.rateLimitPerMin !== undefined) {
      const r = Number(body.rateLimitPerMin);
      extra.rateLimitPerMin = body.rateLimitPerMin === null || !Number.isFinite(r) || r <= 0 ? null : Math.floor(r);
    }
    const result = await controller.addKeyringKey(name, allowedServices, allowedScopes, extra);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/keyring/update', async ({ req, res }) => {
    if (!controller.updateKeyringKey) {
      sendJson(res, 501, { error: 'Keyring update is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.keyId !== 'string' || !body.keyId.trim()) {
      sendJson(res, 400, { error: 'Missing "keyId" field.' });
      return;
    }
    /** @type {Record<string, unknown>} */
    const patch = {};
    if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim();
    if (body.allowedServices !== undefined) {
      patch.allowedServices = Array.isArray(body.allowedServices) ? body.allowedServices.map((s) => String(s)) : null;
    }
    if (body.allowedScopes !== undefined) {
      patch.allowedScopes = Array.isArray(body.allowedScopes) ? body.allowedScopes.map((s) => String(s)) : null;
    }
    if (typeof body.toolProfile === 'string' && body.toolProfile.trim()) {
      const tp = body.toolProfile.trim();
      if (!VALID_KEY_TOOL_PROFILES.has(tp)) {
        sendJson(res, 400, { error: `Invalid toolProfile "${tp}".` });
        return;
      }
      patch.toolProfile = tp;
    }
    if (body.allowedTools !== undefined) {
      patch.allowedTools = Array.isArray(body.allowedTools)
        ? body.allowedTools.map((t) => String(t).trim()).filter(Boolean)
        : null;
    }
    if (body.dynamicTools !== undefined) patch.dynamicTools = Boolean(body.dynamicTools);
    if (body.expiresAt !== undefined) {
      patch.expiresAt = typeof body.expiresAt === 'string' && body.expiresAt.trim() ? body.expiresAt.trim() : null;
    }
    if (body.rateLimitPerMin !== undefined) {
      const r = Number(body.rateLimitPerMin);
      patch.rateLimitPerMin = body.rateLimitPerMin === null || !Number.isFinite(r) || r <= 0 ? null : Math.floor(r);
    }
    const result = await controller.updateKeyringKey(body.keyId.trim(), patch);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/keyring/active', async ({ req, res }) => {
    if (!controller.setActiveKeyringKey) {
      sendJson(res, 501, { error: 'Keyring management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.keyId !== 'string' || !body.keyId.trim()) {
      sendJson(res, 400, { error: 'Missing "keyId" field.' });
      return;
    }
    const result = await controller.setActiveKeyringKey(body.keyId.trim());
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/keyring/delete', async ({ req, res }) => {
    if (!controller.deleteKeyringKey) {
      sendJson(res, 501, { error: 'Keyring management is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.keyId !== 'string' || !body.keyId.trim()) {
      sendJson(res, 400, { error: 'Missing "keyId" field.' });
      return;
    }
    const result = await controller.deleteKeyringKey(body.keyId.trim());
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
  });

  on('POST', '/api/security/auth-cooldown/clear', async ({ req, res }) => {
    if (!controller.clearAuthCooldown) {
      sendJson(res, 501, { error: 'Auth cooldown guard is not enabled.' });
      return;
    }
    const body = await readJsonBody(req);
    if (
      typeof body.service !== 'string' ||
      !body.service.trim() ||
      typeof body.targetId !== 'string' ||
      !body.targetId.trim()
    ) {
      sendJson(res, 400, { error: 'Missing "service" (string) or "targetId" (string) field.' });
      return;
    }
    const result = controller.clearAuthCooldown(body.service.trim(), body.targetId.trim());
    sendJson(res, 200, { ok: true, ...result });
  });

  on('POST', '/api/self-repair', async ({ req, res }) => {
    if (!controller.runSelfRepair) {
      sendJson(res, 501, { error: 'Self-repair is not supported in this mode.' });
      return;
    }
    if (!isMaintenanceAuthorized(req)) {
      sendJson(res, 403, { error: 'Forbidden: self-repair requires loopback or enabled LAN access.' });
      return;
    }
    const body = await readJsonBody(req);
    const forceKillPortConflict = body.forceKillPortConflict === true;
    if (forceKillPortConflict && !isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        ok: false,
        error: 'Forbidden: force-killing port conflicts requires loopback or an allowlisted LAN IP.',
      });
      return;
    }
    const clientIp = normalizeIp(req.socket.remoteAddress || '');
    const serviceId = typeof body.serviceId === 'string' && body.serviceId.trim() ? body.serviceId.trim() : undefined;
    const result = await controller.runSelfRepair({
      isLoopback: isTrustedLocalRequest(req),
      clientIp,
      forceKillPortConflict,
      switchPort: body.switchPort === true,
      ...(serviceId ? { serviceId } : {}),
    });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : 200;
    const payload = { ...result };
    delete payload.statusCode;
    if (statusCode !== 403 && statusCode !== 409) {
      broadcastState(await controller.getStatusSnapshot());
    }
    sendJson(res, statusCode, payload);
  });

  on('POST', '/api/diagnostics/dismiss', async ({ res }) => {
    if (!controller.dismissDiagnostics) {
      sendJson(res, 501, { error: 'Diagnostics dismissal is not supported in this mode.' });
      return;
    }
    const result = await controller.dismissDiagnostics();
    sendJson(res, 200, result);
  });

  on('GET', '/api/update/status', async ({ res }) => {
    if (!controller.getUpdateStatus) {
      const version = await getPackageVersion();
      sendJson(res, 200, {
        currentVersion: version,
        latestVersion: null,
        updateAvailable: false,
        release: null,
        checkedAt: null,
        fromCache: false,
        error: null,
        installMethod: 'manual',
        checking: false,
        updating: false,
        updateCheckEnabled: true,
        autoUpdateEnabled: false,
        dismissedUpdateVersion: null,
        lastError: null,
      });
      return;
    }
    const status = await controller.getUpdateStatus();
    const rel = /** @type {{ releaseNotes?: string } | null | undefined} */ (status?.release);
    const releaseNotesHtml =
      typeof rel?.releaseNotes === 'string' && rel.releaseNotes.trim()
        ? renderMarkdownToHtml(rel.releaseNotes, { repoBaseUrl: GITHUB_REPO_URL, repoBranch: 'main' }).html
        : '';
    sendJson(res, 200, { ...status, releaseNotesHtml });
  });

  on('GET', '/api/update/log', async ({ req, res, parsedUrl }) => {
    if (!controller.getUpdateLogTail) {
      sendJson(res, 200, { exists: false, lines: [], text: '', logPath: '' });
      return;
    }
    const rawLines = Number(parsedUrl.searchParams.get('lines') || '150');
    const maxLines = Number.isFinite(rawLines) ? Math.max(1, Math.min(500, Math.floor(rawLines))) : 150;
    const logTail = await controller.getUpdateLogTail(maxLines);
    await sendCompressedJson(req, res, 200, logTail);
  });

  on('POST', '/api/update/check', async ({ res }) => {
    if (!controller.checkForUpdates) {
      sendJson(res, 501, { error: 'Update check is not supported in this mode.' });
      return;
    }
    const status = await controller.checkForUpdates({ bypassCache: true });
    const rel = /** @type {{ releaseNotes?: string } | null | undefined} */ (status?.release);
    const releaseNotesHtml =
      typeof rel?.releaseNotes === 'string' && rel.releaseNotes.trim()
        ? renderMarkdownToHtml(rel.releaseNotes, { repoBaseUrl: GITHUB_REPO_URL, repoBranch: 'main' }).html
        : '';
    sendJson(res, 200, { ...status, releaseNotesHtml });
  });

  on('POST', '/api/update/dismiss', async ({ req, res }) => {
    if (!controller.dismissUpdate) {
      sendJson(res, 501, { error: 'Update dismissal is not supported in this mode.' });
      return;
    }
    const body = await readJsonBody(req);
    const ver = typeof body?.version === 'string' ? body.version : null;
    const status = await controller.dismissUpdate(ver);
    sendJson(res, 200, status);
  });

  on('GET', '/api/maintenance/status', async ({ res }) => {
    if (!controller.getMaintenanceStatus) {
      sendJson(res, 501, { error: 'Maintenance status is not supported in this mode.' });
      return;
    }
    const status = await controller.getMaintenanceStatus();
    sendJson(res, 200, status);
  });

  on('POST', '/api/maintenance/install', async ({ req, res }) => {
    req.setTimeout?.(0);
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        ok: false,
        error: 'Forbidden: maintenance operations require loopback or an allowlisted LAN IP.',
      });
      return;
    }
    if (!controller.runMaintenanceInstall) {
      sendJson(res, 501, { ok: false, error: 'Maintenance install is not supported in this mode.' });
      return;
    }
    const body = await readJsonBody(req);
    const target = typeof body.target === 'string' ? body.target.trim() : '';
    const force = body.force === true;
    const clientIp = normalizeIp(req.socket.remoteAddress || '');
    const result = await controller.runMaintenanceInstall(target, {
      authorized: true,
      force,
      clientIp,
    });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
    const { statusCode: _sc, ...payload } = result;
    if (result.ok) {
      broadcastState(await controller.getStatusSnapshot());
    }
    sendJson(res, statusCode, payload);
  });

  on('POST', '/api/update/apply', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, { error: 'Forbidden: software updates require loopback or an allowlisted LAN IP.' });
      return;
    }
    if (!controller.requestUpdate) {
      sendJson(res, 501, { error: 'Software update is not supported in this mode.' });
      return;
    }
    const result = await controller.requestUpdate({ auto: false });
    if (!result.ok) {
      sendJson(res, result.statusCode ?? 409, {
        ok: false,
        reason: result.reason ?? 'preflight_failed',
        error: result.error ?? 'Update could not be started.',
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      targetVersion: result.targetVersion,
      installMethod: result.installMethod,
      message: `Updating Local MCP to v${result.targetVersion || 'latest'} and restarting...`,
    });
  });

  on('POST', '/api/update/nightly', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, { error: 'Forbidden: nightly git updates require loopback or an allowlisted LAN IP.' });
      return;
    }
    if (!controller.requestNightlyUpdate) {
      sendJson(res, 501, { error: 'Nightly commit updates are not supported in this mode.' });
      return;
    }
    const result = await controller.requestNightlyUpdate();
    if (!result.ok) {
      sendJson(res, result.statusCode ?? 409, {
        ok: false,
        reason: result.reason ?? 'preflight_failed',
        error: result.error ?? 'Nightly update could not be started.',
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      installMethod: result.installMethod,
      message: 'Pulling latest commit from origin, rebuilding assets, and restarting...',
    });
  });

  on('POST', '/api/restart', async ({ res }) => {
    if (!controller.requestRestart) {
      sendJson(res, 501, { error: 'Daemon restart is not supported in this mode.' });
      return;
    }
    sendJson(res, 200, { ok: true, message: 'Restarting global daemon and dashboard.' });
    setTimeout(() => {
      void Promise.resolve()
        .then(() => controller.requestRestart?.())
        .catch(() => {});
    }, 50).unref();
  });

  on('POST', '/api/shutdown', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: shutdown is restricted to same-machine loopback or allowlisted LAN IP access.',
      });
      return;
    }
    sendJson(res, 200, { ok: true, message: 'Shutting down gracefully.' });
    setTimeout(() => {
      void Promise.resolve()
        .then(() => controller.requestShutdown())
        .catch(() => {});
    }, 50).unref();
  });
}
