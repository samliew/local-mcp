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
 * @property {import('../audit-log.js').AuditLog} [auditLog]
 * @property {import('../service-plugin.js').ServiceRegistry | null} [registry]
 * @property {() => number} [getPort]
 * @property {(eventName: string, payload: unknown) => void} [broadcastEvent]
 * @property {(body: unknown) => boolean} [isUiOnlySettingsPatch]
 * @property {(map: Map<string, number>, ip: string, res: import('node:http').ServerResponse) => void} [trackStreamClient]
 * @property {(map: Map<string, number>, res: import('node:http').ServerResponse) => void} [releaseStreamClient]
 * @property {Set<import('node:http').ServerResponse>} [terminalStreams]
 * @property {Map<string, number>} [terminalStreamsByIp]
 * @property {number} [maxSseClients]
 * @property {number} [maxSseClientsPerIp]
 * @property {number} [maxStreamBackpressureBytes]
 * @property {number} [maxTerminalReplayBytes]
 * @property {number} [defaultMaxJsonBodyBytes]
 * @property {number} [largeMaxJsonBodyBytes]
 * @property {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, statusCode: number, html: string, opts?: { etag?: boolean, csp?: string }) => Promise<void>} [sendDashboardHtml]
 * @property {(str: string) => string} [escapeHtml]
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

  if (method === 'POST' && pathname === '/api/connector/policy/dry-run') {
    if (!controller.connectorPolicyDryRun) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorPolicyDryRun(body);
      sendJson(res, 200, redact(req, result));
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      const code = /not found/i.test(msg) ? 404 : 400;
      sendJson(res, code, { ok: false, error: msg });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/playground') {
    if (!controller.connectorPlayground) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const isTrusted = ctx.isTrustedLocalRequest ? ctx.isTrustedLocalRequest(req) : ctx.isSameMachineRequest(req);
    if (!isTrusted) {
      sendJson(res, 403, { ok: false, error: 'Request Playground requires a trusted local dashboard request.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorPlayground(body);
      broadcastState(await controller.getStatusSnapshot());
      const status = result && result.blocked ? 403 : 200;
      sendJson(res, status, redact(req, result));
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      const code = /not found/i.test(msg) ? 404 : /blocked|loopback|metadata|read-only/i.test(msg) ? 403 : 400;
      sendJson(res, code, { ok: false, error: msg });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/cache/clear') {
    if (!controller.connectorClearCache) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const connId =
        typeof body.connectionId === 'string' ? body.connectionId : typeof body.id === 'string' ? body.id : undefined;
      const result = await controller.connectorClearCache(connId);
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/circuit/reset') {
    if (!controller.connectorResetCircuit) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const connId =
        typeof body.connectionId === 'string' ? body.connectionId : typeof body.id === 'string' ? body.id : '';
      const result = await controller.connectorResetCircuit(connId);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/webhooks/ack') {
    if (!controller.connectorAckWebhookEvent) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const eventId = typeof body.eventId === 'string' ? body.eventId : typeof body.id === 'string' ? body.id : '';
      const result = await controller.connectorAckWebhookEvent(eventId);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      sendJson(res, /not found/i.test(msg) ? 404 : 400, { ok: false, error: msg });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/webhooks/replay') {
    if (!controller.connectorReplayWebhookEvent) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const eventId = typeof body.eventId === 'string' ? body.eventId : typeof body.id === 'string' ? body.id : '';
      const result = await controller.connectorReplayWebhookEvent(eventId);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      sendJson(res, /not found/i.test(msg) ? 404 : 400, { ok: false, error: msg });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/connector/credentials') {
    if (!controller.connectorListCredentials) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    try {
      const result = await controller.connectorListCredentials();
      sendJson(res, 200, redact(req, { ok: true, ...result }));
    } catch (err) {
      sendJson(res, 500, { ok: false, error: formatSafeErrorMessage(err) });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/credentials') {
    if (!controller.connectorUpsertCredential) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorUpsertCredential(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      const code = /already exists|conflict/i.test(msg) ? 409 : /blocked|loopback|metadata/i.test(msg) ? 403 : 400;
      sendJson(res, code, { ok: false, error: msg });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/credentials/secrets') {
    if (!controller.connectorSetCredentialSecrets) {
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
      const result = await controller.connectorSetCredentialSecrets(id, secrets);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      const code = /not found/i.test(msg) ? 404 : 400;
      sendJson(res, code, { ok: false, error: msg });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/credentials/delete') {
    if (!controller.connectorDeleteCredential) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorDeleteCredential(typeof body.id === 'string' ? body.id : '');
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const errObj = /** @type {{ statusCode?: number, code?: string, dependentIds?: string[] }} */ (err);
      const msg = formatSafeErrorMessage(err);
      const code =
        errObj?.statusCode === 409 || errObj?.code === 'CREDENTIAL_IN_USE' ? 409 : /not found/i.test(msg) ? 404 : 400;
      sendJson(res, code, {
        ok: false,
        error: msg,
        ...(Array.isArray(errObj?.dependentIds) ? { dependentIds: errObj.dependentIds } : {}),
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/connector/credentials/from-connection') {
    if (!controller.connectorCreateCredentialFromConnection) {
      sendJson(res, 501, { ok: false, error: 'Local Connector service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    try {
      const result = await controller.connectorCreateCredentialFromConnection(body);
      broadcastState(await controller.getStatusSnapshot());
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      const code = /already exists|conflict/i.test(msg) ? 409 : /not found/i.test(msg) ? 404 : 400;
      sendJson(res, code, { ok: false, error: msg });
    }
    return true;
  }

  return false;
}
