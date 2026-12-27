// @ts-check
import { CRON_PRESETS, describeCronExpression } from '../../local-automation/cron-describe.js';
/**
 * Loopback dashboard API routes for Local Automation (`/api/automation/*`).
 */

/**
 * Handles `/api/automation/*` dashboard routes. Returns `true` if handled.
 *
 * @param {import('./connector-routes.js').DomainRouteContext} ctx
 * @returns {Promise<boolean>}
 */
export async function handleAutomationRoutes(ctx) {
  const {
    req,
    res,
    method,
    pathname,
    controller,
    broadcastState,
    readJsonBody,
    sendJson,
    sendCompressedJson,
    formatSafeErrorMessage,
    redactForRequest,
  } = ctx;
  const redact = redactForRequest ?? ((_r, p) => p);
  if (!pathname.startsWith('/api/automation/')) return false;

  if (method === 'GET' && pathname === '/api/automation/cron-preview') {
    const expr = ctx.parsedUrl.searchParams.get('expr') || '';
    const human = describeCronExpression(expr);
    sendJson(res, 200, { ok: true, expression: expr, human, valid: Boolean(human), presets: CRON_PRESETS });
    return true;
  }

  if (method === 'GET' && pathname === '/api/automation/state') {
    if (!controller.getAutomationDashboardState) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    try {
      const state = await controller.getAutomationDashboardState();
      await sendCompressedJson(req, res, 200, redact(req, { ok: true, ...state }), { etag: true });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/automation/settings') {
    if (!controller.updateAutomationSettings) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.updateAutomationSettings(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/automation/workflows') {
    if (!controller.automationSaveWorkflow) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.automationSaveWorkflow(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  const webhookRotateMatch =
    method === 'POST' ? /^\/api\/automation\/workflows\/([^/]+)\/webhook-secret\/rotate$/.exec(pathname) : null;
  if (webhookRotateMatch) {
    if (!controller.automationRotateWebhookSecret) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    /** @type {string} */
    let workflowId;
    try {
      workflowId = decodeURIComponent(webhookRotateMatch[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed workflow identifier encoding.' });
      return true;
    }
    try {
      const result = await controller.automationRotateWebhookSecret(workflowId);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  const webhookDeleteMatch =
    method === 'DELETE' ? /^\/api\/automation\/workflows\/([^/]+)\/webhook-secret$/.exec(pathname) : null;
  if (webhookDeleteMatch) {
    if (!controller.automationDeleteWebhookSecret) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    /** @type {string} */
    let workflowId;
    try {
      workflowId = decodeURIComponent(webhookDeleteMatch[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed workflow identifier encoding.' });
      return true;
    }
    try {
      const result = await controller.automationDeleteWebhookSecret(workflowId);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/automation/workflows/delete') {
    if (!controller.automationDeleteWorkflow) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.automationDeleteWorkflow(String(body.id ?? ''));
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/automation/workflows/dry-run') {
    if (!controller.automationDryRunWorkflow) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const inputs =
        body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs)
          ? /** @type {Record<string, unknown>} */ (body.inputs)
          : {};
      const result = await controller.automationDryRunWorkflow(String(body.id ?? ''), inputs);
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/automation/workflows/run') {
    if (!controller.automationRunWorkflow) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const inputs =
        body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs)
          ? /** @type {Record<string, unknown>} */ (body.inputs)
          : {};
      const result = await controller.automationRunWorkflow(String(body.id ?? ''), inputs);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/automation/runs/cancel') {
    if (!controller.automationCancelRun) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.automationCancelRun(String(body.runId ?? ''));
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/automation/schedules/toggle') {
    if (!controller.automationToggleSchedule) {
      sendJson(res, 501, { ok: false, error: 'Local Automation service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.automationToggleSchedule(String(body.id ?? ''), Boolean(body.enabled));
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  return false;
}
