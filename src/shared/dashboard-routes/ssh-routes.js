// @ts-check
/**
 * Loopback dashboard API routes for Local SSH (`/api/ssh/*`).
 */

/**
 * Handles `/api/ssh/*` dashboard routes. Returns `true` if handled.
 *
 * @param {import('./connector-routes.js').DomainRouteContext} ctx
 * @returns {Promise<boolean>}
 */
export async function handleSshRoutes(ctx) {
  const { req, res, method, pathname, controller, broadcastState, readJsonBody, sendJson, formatSafeErrorMessage } =
    ctx;
  if (!pathname.startsWith('/api/ssh/')) return false;

  if (method === 'GET' && pathname === '/api/ssh/state') {
    if (!controller.getSshDashboardState) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    const state = await controller.getSshDashboardState();
    sendJson(res, 200, { ok: true, ...state });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ssh/settings') {
    if (!controller.updateSshSettings) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.updateSshSettings(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/ssh/hosts') {
    if (!controller.sshUpsertHost) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const host = await controller.sshUpsertHost(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, host });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/ssh/hosts/delete') {
    if (!controller.sshDeleteHost) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.sshDeleteHost(typeof body.id === 'string' ? body.id : '');
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/ssh/secrets') {
    if (!controller.sshSetSecrets) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const id = typeof body.id === 'string' ? body.id : '';
      const secrets =
        body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets)
          ? /** @type {Record<string, unknown>} */ (body.secrets)
          : {};
      const merge = body.merge === true;
      const clear = Array.isArray(body.clear) ? body.clear.filter((f) => typeof f === 'string') : [];
      const opts = merge || clear.length > 0 ? { merge, clear } : undefined;
      const result = opts
        ? await /** @type {any} */ (controller.sshSetSecrets)(id, secrets, opts)
        : await controller.sshSetSecrets(id, secrets);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/ssh/test') {
    if (!controller.sshTestHost) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.sshTestHost(typeof body.id === 'string' ? body.id : '', {
        pinHostKey: Boolean(body.pinHostKey),
      });
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, result.ok === false ? 503 : 200, result);
    } catch (err) {
      sendJson(res, 503, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/ssh/import') {
    if (!controller.sshImportConfig) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.sshImportConfig({
        format: body.format === 'ansible' ? 'ansible' : 'ssh-config',
        content: typeof body.content === 'string' ? body.content : undefined,
      });
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/ssh/exec-batch') {
    if (!controller.sshExecBatch) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const hostIds = Array.isArray(body.hosts) ? body.hosts.map((h) => String(h)) : [];
      const command = typeof body.command === 'string' ? body.command : '';
      const result = await controller.sshExecBatch(hostIds, command);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  return false;
}
