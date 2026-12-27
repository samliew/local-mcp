// @ts-check
/**
 * Loopback dashboard API routes for Local DB (`/api/db/*`).
 */

/**
 * Handles `/api/db/*` dashboard routes. Returns `true` if handled.
 *
 * @param {import('./connector-routes.js').DomainRouteContext} ctx
 * @returns {Promise<boolean>}
 */
export async function handleDbRoutes(ctx) {
  const {
    req,
    res,
    method,
    pathname,
    controller,
    broadcastState,
    readJsonBody,
    sendJson,
    formatSafeErrorMessage,
    redactForRequest,
  } = ctx;
  const redact = redactForRequest ?? ((_r, p) => p);
  if (!pathname.startsWith('/api/db/')) return false;

  if (method === 'GET' && pathname === '/api/db/state') {
    if (!controller.getDbDashboardState) {
      sendJson(res, 501, { ok: false, error: 'Local DB service is not enabled.' });
      return true;
    }
    try {
      const state = await controller.getDbDashboardState();
      sendJson(res, 200, redact(req, { ok: true, ...state }));
    } catch (err) {
      sendJson(res, 500, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/db/settings') {
    if (!controller.updateDbSettings) {
      sendJson(res, 501, { ok: false, error: 'Local DB service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.updateDbSettings(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/db/connections') {
    if (!controller.dbUpsert) {
      sendJson(res, 501, { ok: false, error: 'Local DB service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.dbUpsert(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/db/secrets') {
    if (!controller.dbSetSecrets) {
      sendJson(res, 501, { ok: false, error: 'Local DB service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const id = typeof body.id === 'string' ? body.id : '';
      const secrets =
        body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets)
          ? /** @type {Record<string, unknown>} */ (body.secrets)
          : {};
      const result = await controller.dbSetSecrets(id, secrets);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/db/delete') {
    if (!controller.dbDelete) {
      sendJson(res, 501, { ok: false, error: 'Local DB service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.dbDelete(typeof body.id === 'string' ? body.id : '');
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/db/toggle') {
    if (!controller.dbToggle) {
      sendJson(res, 501, { ok: false, error: 'Local DB service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.dbToggle(typeof body.id === 'string' ? body.id : '', Boolean(body.enabled));
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/db/test') {
    if (!controller.dbTest) {
      sendJson(res, 501, { ok: false, error: 'Local DB service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.dbTest(typeof body.id === 'string' ? body.id : '');
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, result.ok === false ? 503 : 200, result);
    } catch (err) {
      sendJson(res, 503, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  return false;
}
