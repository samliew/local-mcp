// @ts-check
/**
 * Loopback dashboard API routes for Local Download (`/api/download/*`).
 */

/**
 * Handles `/api/download/*` dashboard routes. Returns `true` if handled.
 *
 * @param {import('./connector-routes.js').DomainRouteContext} ctx
 * @returns {Promise<boolean>}
 */
export async function handleDownloadRoutes(ctx) {
  const {
    req,
    res,
    method,
    pathname,
    parsedUrl,
    controller,
    broadcastState,
    readJsonBody,
    sendJson,
    formatSafeErrorMessage,
    isSameMachineRequest,
    isTrustedLocalRequest,
    redactForRequest,
    normalizeIp,
  } = ctx;
  const redact = redactForRequest ?? ((_r, p) => p);
  const isTrustedLocal = isTrustedLocalRequest ?? isSameMachineRequest;
  const statusFromErr = (/** @type {unknown} */ err) => {
    const code =
      err && typeof err === 'object' && 'statusCode' in err ? /** @type {any} */ (err).statusCode : undefined;
    return typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599 ? code : 500;
  };
  if (!pathname.startsWith('/api/download/')) return false;

  if (method === 'GET' && pathname === '/api/download/status') {
    if (!controller.getDownloadDashboardState) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      const dlState = await controller.getDownloadDashboardState();
      sendJson(
        res,
        200,
        redact(req, {
          ok: true,
          mdm: dlState.mdm ?? null,
          downloads: dlState.downloads ?? [],
          speed: dlState.speed ?? 0,
          queues: dlState.queues ?? [],
          categories: dlState.categories ?? [],
          freeDiskBytes: dlState.freeDiskBytes ?? 0,
          readOnly: Boolean(dlState.readOnly),
        })
      );
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/download/logs') {
    if (!controller.getMdmLogs) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    const rawLimit = Number(parsedUrl.searchParams.get('limit') || 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(250, Math.max(1, Math.round(rawLimit))) : 100;
    try {
      const result = await controller.getMdmLogs({ limit });
      sendJson(res, 200, redact(req, result));
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/settings') {
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: download settings require loopback or allowlisted LAN.' });
      return true;
    }
    if (!controller.updateDownloadSettings) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const result = await controller.updateDownloadSettings(body);
      if (result?.ok !== false) {
        broadcastState(await controller.getStatusSnapshot());
      }
      const statusCode =
        result && typeof result.statusCode === 'number' ? result.statusCode : result && result.ok === false ? 400 : 200;
      sendJson(res, statusCode, { ok: result?.ok !== false, result });
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/install') {
    req.setTimeout?.(0);
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: sidecar installation requires loopback or allowlisted LAN.' });
      return true;
    }
    if (!controller.installMdmSidecar) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const trustedLocal = isTrustedLocal(req);
      const version = typeof body.version === 'string' ? body.version : undefined;
      const result = await controller.installMdmSidecar({ isLoopback: trustedLocal, version });
      const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
      const payload = { ...result };
      delete payload.statusCode;
      if (result.ok) {
        broadcastState(await controller.getStatusSnapshot());
      }
      sendJson(res, statusCode, payload);
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/self-check') {
    if (!controller.runMdmSelfCheck) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      await readJsonBody(req);
      const result = await controller.runMdmSelfCheck();
      const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
      const payload = { ...result };
      delete payload.statusCode;
      sendJson(res, statusCode, payload);
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/update-helpers') {
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: helper updates require loopback or allowlisted LAN.' });
      return true;
    }
    if (!controller.updateMdmHelpers) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      await readJsonBody(req);
      const trustedLocal = isTrustedLocal(req);
      const result = await controller.updateMdmHelpers({ isLoopback: trustedLocal });
      const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
      const payload = { ...result };
      delete payload.statusCode;
      sendJson(res, statusCode, payload);
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/restart') {
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: sidecar restart requires loopback or allowlisted LAN.' });
      return true;
    }
    if (!controller.restartMdmSidecar) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      await readJsonBody(req);
      const result = await controller.restartMdmSidecar();
      const statusCode =
        result && typeof result.statusCode === 'number' ? result.statusCode : result && result.ok === false ? 400 : 200;
      const payload = { ...result };
      delete payload.statusCode;
      if (result?.ok !== false) {
        broadcastState(await controller.getStatusSnapshot());
      }
      sendJson(res, statusCode, payload);
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/pick-folder') {
    const trustedLocal = isTrustedLocal(req);
    if (!trustedLocal) {
      sendJson(res, 403, {
        ok: false,
        error: 'Forbidden: folder picker requires loopback or allowlisted LAN.',
      });
      return true;
    }
    if (!controller.pickDownloadFolder) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      await readJsonBody(req);
      const result = await controller.pickDownloadFolder({ isLoopback: trustedLocal });
      const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
      const payload = { ...result };
      delete payload.statusCode;
      sendJson(res, statusCode, payload);
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/add') {
    if (!controller.addDownloadFromDashboard) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const clientIp = normalizeIp(req.socket.remoteAddress || '');
      const result = await controller.addDownloadFromDashboard({
        url: typeof body.url === 'string' ? body.url : '',
        name: typeof body.name === 'string' ? body.name : undefined,
        dir: typeof body.dir === 'string' ? body.dir : undefined,
        category: typeof body.category === 'string' ? body.category : undefined,
        queue: typeof body.queue === 'string' ? body.queue : undefined,
        later: typeof body.later === 'boolean' ? body.later : undefined,
        clientIp,
      });
      const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
      const payload = { ...result };
      delete payload.statusCode;
      sendJson(res, statusCode, payload);
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/action') {
    if (!controller.actDownloadFromDashboard) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      if (body.ids !== undefined && !Array.isArray(body.ids)) {
        sendJson(res, 400, { ok: false, error: 'Field "ids" must be an array.' });
        return true;
      }
      const rawIds = Array.isArray(body.ids) ? body.ids : [];
      if (rawIds.length > 200) {
        sendJson(res, 400, { ok: false, error: 'Too many download IDs (max 200).' });
        return true;
      }
      const ids = [];
      for (const id of rawIds) {
        if (typeof id === 'string' && id.length > 0 && id.length <= 128) {
          ids.push(id);
        } else if (typeof id === 'number' && Number.isFinite(id)) {
          ids.push(id);
        } else {
          sendJson(res, 400, {
            ok: false,
            error: 'Each download ID must be a non-empty string (<=128 chars) or number.',
          });
          return true;
        }
      }
      const clientIp = normalizeIp(req.socket.remoteAddress || '');
      const result = await controller.actDownloadFromDashboard({
        action: typeof body.action === 'string' ? body.action : '',
        ids,
        clientIp,
      });
      const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
      const payload = { ...result };
      delete payload.statusCode;
      sendJson(res, statusCode, payload);
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/queue') {
    if (!controller.controlDownloadQueueFromDashboard) {
      sendJson(res, 501, { ok: false, error: 'Local Download service is not enabled.' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const clientIp = normalizeIp(req.socket.remoteAddress || '');
      const result = await controller.controlDownloadQueueFromDashboard({
        action: typeof body.action === 'string' ? body.action : '',
        queue: typeof body.queue === 'string' ? body.queue : undefined,
        clientIp,
      });
      const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
      const payload = { ...result };
      delete payload.statusCode;
      sendJson(res, statusCode, payload);
    } catch (err) {
      sendJson(res, statusFromErr(err), { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  return false;
}
