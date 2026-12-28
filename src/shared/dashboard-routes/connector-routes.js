// @ts-check
/**
 * Loopback dashboard API routes for Local Connector (`/api/connector/*`).
 */

/**
 * @typedef {Object} DomainRouteContext
 * @property {import('node:http').IncomingMessage} req
 * @property {import('node:http').ServerResponse} res
 * @property {string} method
 * @property {string} pathname
 * @property {URL} parsedUrl
 * @property {Record<string, any>} controller
 * @property {(snapshot: Record<string, unknown>) => void} broadcastState
 * @property {(req: import('node:http').IncomingMessage, opts?: { maxBytes?: number }) => Promise<Record<string, unknown>>} readJsonBody
 * @property {(res: import('node:http').ServerResponse, status: number, payload: unknown) => void} sendJson
 * @property {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, status: number, payload: unknown, opts?: Record<string, unknown>) => Promise<void>} sendCompressedJson
 * @property {(err: unknown) => string} formatSafeErrorMessage
 * @property {(req: import('node:http').IncomingMessage) => boolean} isSameMachineRequest
 * @property {(req: import('node:http').IncomingMessage) => boolean} [isTrustedLocalRequest]
 * @property {(req: import('node:http').IncomingMessage) => boolean} [isMaintenanceAuthorized]
 * @property {<T>(req: import('node:http').IncomingMessage, payload: T) => T} [redactForRequest]
 * @property {(ip: string) => string} normalizeIp
 */

/**
 * Handles `/api/connector/*` dashboard routes. Returns `true` if handled.
 *
 * @param {DomainRouteContext} ctx
 * @returns {Promise<boolean>}
 */
export async function handleConnectorRoutes(ctx) {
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
  if (!pathname.startsWith('/api/connector/')) return false;

  if (method === 'GET' && pathname === '/api/connector/state') {
    if (!controller.getConnectorDashboardState) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    try {
      const state = await controller.getConnectorDashboardState();
      sendJson(res, 200, redact(req, { ok: true, ...state }));
    } catch (err) {
      sendJson(res, 500, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/settings') {
    if (!controller.updateConnectorSettings) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.updateConnectorSettings(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/connections') {
    if (!controller.connectorUpsert) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorUpsert(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      const code = /already exists|conflict/i.test(msg) ? 409 : /blocked|loopback|metadata/i.test(msg) ? 403 : 400;
      sendJson(res, code, { ok: false, error: msg });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/secrets') {
    if (!controller.connectorSetSecrets) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const id = typeof body.id === 'string' ? body.id : '';
      const secrets =
        body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets)
          ? /** @type {Record<string, unknown>} */ (body.secrets)
          : {};
      const result = await controller.connectorSetSecrets(id, secrets);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      const code = /blocked|loopback|metadata/i.test(msg) ? 403 : 400;
      sendJson(res, code, { ok: false, error: msg });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/delete') {
    if (!controller.connectorDelete) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorDelete(typeof body.id === 'string' ? body.id : '');
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/toggle') {
    if (!controller.connectorToggle) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorToggle(
        typeof body.id === 'string' ? body.id : '',
        Boolean(body.enabled)
      );
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/test') {
    if (!controller.connectorTest) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorTest(typeof body.id === 'string' ? body.id : '');
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, result.ok === false ? 503 : 200, result);
    } catch (err) {
      sendJson(res, 503, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/actions') {
    if (!controller.connectorActionMutate) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorActionMutate(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/oauth/disconnect') {
    if (!controller.connectorOauthDisconnect) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorOauthDisconnect(typeof body.id === 'string' ? body.id : '');
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/connector/mcp/status') {
    if (!controller.getConnectorMcpStatus) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    try {
      const status = await controller.getConnectorMcpStatus();
      sendJson(res, 200, redact(req, { ok: true, ...status }));
    } catch (err) {
      sendJson(res, 500, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/mcp/refresh') {
    if (!controller.refreshConnectorMcp) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.refreshConnectorMcp(typeof body.id === 'string' ? body.id : '');
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/mcp/disconnect') {
    if (!controller.disconnectConnectorMcp) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.disconnectConnectorMcp(typeof body.id === 'string' ? body.id : '');
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  return false;
}
