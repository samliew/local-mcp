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
  if (!pathname.startsWith('/api/ssh/')) return false;

  if (method === 'GET' && pathname === '/api/ssh/state') {
    if (!controller.getSshDashboardState) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    try {
      const state = await controller.getSshDashboardState();
      sendJson(res, 200, redact(req, { ok: true, ...state }));
    } catch (err) {
      sendJson(res, 500, { ok: false, error: formatSafeErrorMessage(err) });
    }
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
      if (body.clear !== undefined && !Array.isArray(body.clear)) {
        sendJson(res, 400, { ok: false, error: 'Field "clear" must be an array of field names.' });
        return true;
      }
      const rawClear = Array.isArray(body.clear) ? body.clear : [];
      if (rawClear.length > 20) {
        sendJson(res, 400, { ok: false, error: 'Too many secret fields to clear (max 20).' });
        return true;
      }
      /** @type {string[]} */
      const clear = [];
      for (const f of rawClear) {
        if (typeof f !== 'string' || f.length === 0 || f.length > 64) {
          sendJson(res, 400, { ok: false, error: 'Each entry in "clear" must be a non-empty string (<=64 chars).' });
          return true;
        }
        clear.push(f);
      }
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
    req.setTimeout?.(0);
    if (!controller.sshExecBatch) {
      sendJson(res, 501, { ok: false, error: 'Local SSH service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      if (body.hosts !== undefined && !Array.isArray(body.hosts)) {
        sendJson(res, 400, { ok: false, error: 'Field "hosts" must be an array of host IDs.' });
        return true;
      }
      const rawHosts = Array.isArray(body.hosts) ? body.hosts : [];
      if (rawHosts.length > 50) {
        sendJson(res, 400, { ok: false, error: 'Too many hosts in batch request (max 50).' });
        return true;
      }
      /** @type {string[]} */
      const hostIds = [];
      for (const h of rawHosts) {
        if (typeof h !== 'string' || h.length === 0 || h.length > 128) {
          sendJson(res, 400, { ok: false, error: 'Each host ID must be a non-empty string (<=128 chars).' });
          return true;
        }
        hostIds.push(h);
      }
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
