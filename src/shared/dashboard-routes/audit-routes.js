// @ts-check
/**
 * Dashboard API routes for audit logs and telemetry history (`/api/audit*`, `/api/telemetry/*`).
 */

/**
 * Handles `/api/audit*` and `/api/telemetry/*` dashboard routes. Returns `true` if handled.
 *
 * @param {import('./connector-routes.js').DomainRouteContext} ctx
 * @returns {Promise<boolean>}
 */
export async function handleAuditRoutes(ctx) {
  const { req, res, method, pathname, parsedUrl, controller, broadcastState, sendJson, sendCompressedJson, auditLog } =
    ctx;
  if (!pathname.startsWith('/api/audit') && !pathname.startsWith('/api/telemetry/')) return false;
  if (!auditLog) {
    sendJson(res, 501, { error: 'Audit log is not enabled.' });
    return true;
  }

  if (method === 'GET' && pathname === '/api/audit') {
    const sp = parsedUrl.searchParams;
    const rawLimit = sp.has('limit') ? Number(sp.get('limit')) : undefined;
    const rawOffset = sp.has('offset') ? Number(sp.get('offset')) : undefined;
    const result = auditLog.query({
      service: sp.get('service') || undefined,
      tool: sp.get('tool') || undefined,
      outcome: sp.get('outcome') || undefined,
      status: sp.get('status') || undefined,
      q: sp.get('q') || undefined,
      from: sp.get('from') || undefined,
      to: sp.get('to') || undefined,
      limit: rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : undefined,
      offset: rawOffset !== undefined && Number.isFinite(rawOffset) ? rawOffset : undefined,
    });
    await sendCompressedJson(req, res, 200, result, { etag: true });
    return true;
  }

  if (method === 'GET' && pathname === '/api/telemetry/history') {
    const sp = parsedUrl.searchParams;
    const hours = sp.has('hours') ? Number(sp.get('hours')) : 24;
    const service = sp.get('service') || undefined;
    const rows = auditLog.queryTelemetryHistory(Number.isFinite(hours) ? hours : 24, service);
    await sendCompressedJson(req, res, 200, { hours: Number.isFinite(hours) ? hours : 24, rows }, { etag: true });
    return true;
  }

  if (method === 'GET' && pathname === '/api/telemetry/tools') {
    const sp = parsedUrl.searchParams;
    const hours = sp.has('hours') ? Number(sp.get('hours')) : 24;
    const service = sp.get('service') || undefined;
    const rawLimit = sp.has('limit') ? Number(sp.get('limit')) : 15;
    const hoursVal = Number.isFinite(hours) ? hours : 24;
    const result = auditLog.queryToolTelemetry({
      hours: hoursVal,
      service,
      limit: Number.isFinite(rawLimit) ? rawLimit : 15,
    });
    const sinceIso = new Date(Date.now() - Math.max(1, hoursVal) * 3600_000).toISOString();
    const latencyPercentiles = auditLog.getLatencyPercentiles({ service, sinceIso });
    await sendCompressedJson(req, res, 200, { ...result, latencyPercentiles }, { etag: true });
    return true;
  }

  if (method === 'GET' && pathname === '/api/audit/export') {
    const format = parsedUrl.searchParams.get('format') === 'csv' ? 'csv' : 'jsonl';
    /** @type {import('../audit-store.js').AuditQueryFilter} */
    const exportFilter = {};
    const from = parsedUrl.searchParams.get('from') || parsedUrl.searchParams.get('since');
    const to = parsedUrl.searchParams.get('to') || parsedUrl.searchParams.get('until');
    const service = parsedUrl.searchParams.get('service');
    const outcome = parsedUrl.searchParams.get('outcome');
    const tool = parsedUrl.searchParams.get('tool');
    const q = parsedUrl.searchParams.get('q');
    if (from) exportFilter.from = from;
    if (to) exportFilter.to = to;
    if (service) exportFilter.service = service;
    if (outcome) exportFilter.outcome = outcome;
    if (tool) exportFilter.tool = tool;
    if (q) exportFilter.q = q;
    const body = auditLog.exportEntries(format, exportFilter);
    const filename = `local-mcp-audit.${format}`;
    res.writeHead(200, {
      'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'content-length': String(Buffer.byteLength(body)),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
    return true;
  }

  if (method === 'POST' && pathname === '/api/audit/clear') {
    const status = await controller.clearAuditLog();
    broadcastState(status);
    sendJson(res, 200, { ok: true, status });
    return true;
  }

  return false;
}
