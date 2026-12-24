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
    isMaintenanceAuthorized,
    normalizeIp,
  } = ctx;
  const canRunMaintenance = isMaintenanceAuthorized ?? isSameMachineRequest;
  if (!pathname.startsWith('/api/download/')) return false;

  if (method === 'GET' && pathname === '/api/download/status') {
    if (!controller.getDownloadDashboardState) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
    const dlState = await controller.getDownloadDashboardState();
    sendJson(res, 200, {
      ok: true,
      mdm: dlState.mdm ?? null,
      downloads: dlState.downloads ?? [],
      speed: dlState.speed ?? 0,
      queues: dlState.queues ?? [],
      categories: dlState.categories ?? [],
      freeDiskBytes: dlState.freeDiskBytes ?? 0,
      readOnly: Boolean(dlState.readOnly),
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/download/logs') {
    if (!controller.getMdmLogs) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
    const rawLimit = Number(parsedUrl.searchParams.get('limit') || 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(250, Math.max(1, Math.round(rawLimit))) : 100;
    const result = await controller.getMdmLogs({ limit });
    sendJson(res, 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/settings') {
    if (!controller.updateDownloadSettings) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    const result = await controller.updateDownloadSettings(body);
    broadcastState(await controller.getStatusSnapshot());
    const statusCode =
      result && typeof result.statusCode === 'number' ? result.statusCode : result && result.ok === false ? 400 : 200;
    sendJson(res, statusCode, { ok: result?.ok !== false, result });
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/install') {
    if (!controller.installMdmSidecar) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    const isLoopback = canRunMaintenance(req);
    const version = typeof body.version === 'string' ? body.version : undefined;
    const result = await controller.installMdmSidecar({ isLoopback, version });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
    const payload = { ...result };
    delete payload.statusCode;
    if (result.ok) {
      broadcastState(await controller.getStatusSnapshot());
    }
    sendJson(res, statusCode, payload);
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/self-check') {
    if (!controller.runMdmSelfCheck) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
    await readJsonBody(req);
    const result = await controller.runMdmSelfCheck();
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
    const payload = { ...result };
    delete payload.statusCode;
    sendJson(res, statusCode, payload);
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/update-helpers') {
    if (!controller.updateMdmHelpers) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
    await readJsonBody(req);
    const isLoopback = canRunMaintenance(req);
    const result = await controller.updateMdmHelpers({ isLoopback });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
    const payload = { ...result };
    delete payload.statusCode;
    sendJson(res, statusCode, payload);
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/restart') {
    if (!controller.restartMdmSidecar) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
    await readJsonBody(req);
    try {
      const result = await controller.restartMdmSidecar();
      const statusCode =
        result && typeof result.statusCode === 'number' ? result.statusCode : result && result.ok === false ? 400 : 200;
      const payload = { ...result };
      delete payload.statusCode;
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, statusCode, payload);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/pick-folder') {
    if (!controller.pickDownloadFolder) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
    await readJsonBody(req);
    const isLoopback = isSameMachineRequest(req);
    const result = await controller.pickDownloadFolder({ isLoopback });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
    const payload = { ...result };
    delete payload.statusCode;
    sendJson(res, statusCode, payload);
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/add') {
    if (!controller.addDownloadFromDashboard) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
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
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/action') {
    if (!controller.actDownloadFromDashboard) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    const clientIp = normalizeIp(req.socket.remoteAddress || '');
    const result = await controller.actDownloadFromDashboard({
      action: typeof body.action === 'string' ? body.action : '',
      ids: Array.isArray(body.ids) ? body.ids : [],
      clientIp,
    });
    const statusCode = typeof result.statusCode === 'number' ? result.statusCode : result.ok === false ? 400 : 200;
    const payload = { ...result };
    delete payload.statusCode;
    sendJson(res, statusCode, payload);
    return true;
  }

  if (method === 'POST' && pathname === '/api/download/queue') {
    if (!controller.controlDownloadQueueFromDashboard) {
      sendJson(res, 501, { error: 'Local Download service is not enabled.' });
      return true;
    }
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
    return true;
  }

  return false;
}
