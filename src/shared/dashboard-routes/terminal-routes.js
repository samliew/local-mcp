// @ts-check
import path from 'node:path';
import { collectHostMetrics } from '../host-metrics.js';

/**
 * Dashboard API routes for Local Terminal (`/api/terminal/*`).
 */

/**
 * Maps `PtyManager` session lookup/lifecycle errors to HTTP `404`/`400` status codes.
 * Returns `null` for unexpected internal errors.
 *
 * @param {unknown} err
 * @returns {400 | 404 | null}
 */
function getTerminalSessionErrorStatus(err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(unknown terminal session|not found)\b/i.test(msg)) return 404;
  if (/\b(closed|exited|not alive|invalid|required)\b/i.test(msg)) return 400;
  return null;
}

/**
 * Handles `/api/terminal/*` dashboard routes. Returns `true` if handled.
 *
 * @param {import('./connector-routes.js').DomainRouteContext} ctx
 * @returns {Promise<boolean>}
 */
export async function handleTerminalRoutes(ctx) {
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
    normalizeIp,
    registry,
    trackStreamClient,
    releaseStreamClient,
    terminalStreams,
    terminalStreamsByIp,
    maxSseClients = 50,
    maxSseClientsPerIp = 15,
    maxStreamBackpressureBytes = 1024 * 1024,
    maxTerminalReplayBytes = 256 * 1024,
  } = ctx;
  const isTrustedLocal = isTrustedLocalRequest ?? isSameMachineRequest;
  if (!pathname.startsWith('/api/terminal/')) return false;

  if (method === 'GET' && pathname === '/api/terminal/stream') {
    const streamIp = normalizeIp(req.socket?.remoteAddress || '127.0.0.1');
    if (
      terminalStreams &&
      terminalStreamsByIp &&
      (terminalStreams.size >= maxSseClients || (terminalStreamsByIp.get(streamIp) ?? 0) >= maxSseClientsPerIp)
    ) {
      sendJson(res, 503, { error: 'Too many terminal streams connected.' });
      return true;
    }
    const sid = parsedUrl.searchParams.get('id') || '';
    const termSvc = /** @type {{ pty?: import('../../local-terminal/pty-manager.js').PtyManager } | undefined} */ (
      registry?.get('terminal')
    );
    if (!termSvc?.pty || !sid) {
      sendJson(res, 404, { error: 'Terminal session not found.' });
      return true;
    }
    /** @type {string} */
    let replay;
    /** @type {() => void} */
    let unsub = () => {};
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      unsub();
      terminalStreams?.delete(res);
      if (terminalStreamsByIp && releaseStreamClient) {
        releaseStreamClient(terminalStreamsByIp, res);
      }
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore teardown write errors.
        }
      }
    };
    try {
      replay = termSvc.pty.getRawBuffer(sid);
      if (replay && Buffer.byteLength(replay, 'utf8') > maxTerminalReplayBytes) {
        const buf = Buffer.from(replay, 'utf8');
        let start = buf.length - maxTerminalReplayBytes;
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
          start += 1;
        }
        replay = buf.subarray(start).toString('utf8');
      }
      req.setTimeout?.(0);
      res.setTimeout(0);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-content-type-options': 'nosniff',
      });
      terminalStreams?.add(res);
      if (terminalStreamsByIp && trackStreamClient) {
        trackStreamClient(terminalStreamsByIp, streamIp, res);
      }
      if (replay) {
        res.write(`event: data\ndata: ${JSON.stringify({ chunk: replay })}\n\n`);
      }
      unsub = termSvc.pty.subscribe(sid, (chunk) => {
        if (cleaned || res.writableEnded || res.destroyed || res.writableLength > maxStreamBackpressureBytes) {
          cleanup();
          return;
        }
        try {
          res.write(`event: data\ndata: ${JSON.stringify({ chunk })}\n\n`);
        } catch {
          cleanup();
        }
      });
      req.once('close', cleanup);
      res.once('close', cleanup);
      res.once('error', cleanup);
    } catch {
      cleanup();
      if (!res.headersSent) {
        sendJson(res, 404, { error: `Terminal session "${sid}" not found.` });
      }
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/terminal/input') {
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, { error: 'Forbidden: terminal input is restricted to same-machine loopback access.' });
      return true;
    }
    const body = await readJsonBody(req);
    const sid = typeof body.id === 'string' ? body.id : '';
    const data = typeof body.data === 'string' ? body.data : '';
    const termSvc = /** @type {{ pty?: import('../../local-terminal/pty-manager.js').PtyManager } | undefined} */ (
      registry?.get('terminal')
    );
    if (!termSvc?.pty || !sid) {
      sendJson(res, 404, { error: 'Terminal session not found.' });
      return true;
    }
    try {
      await termSvc.pty.writeSession(sid, data, { waitMs: 0 });
    } catch (err) {
      const status = getTerminalSessionErrorStatus(err);
      if (status !== null) {
        sendJson(res, status, { error: formatSafeErrorMessage(err) });
        return true;
      }
      throw err;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (method === 'POST' && pathname === '/api/terminal/resize') {
    const body = await readJsonBody(req);
    const sid = typeof body.id === 'string' ? body.id : '';
    const cols = Math.min(500, Math.max(10, Math.floor(Number(body.cols) || 120)));
    const rows = Math.min(200, Math.max(4, Math.floor(Number(body.rows) || 32)));
    const termSvc = /** @type {{ pty?: import('../../local-terminal/pty-manager.js').PtyManager } | undefined} */ (
      registry?.get('terminal')
    );
    if (!termSvc?.pty || !sid) {
      sendJson(res, 404, { error: 'Terminal session not found.' });
      return true;
    }
    try {
      termSvc.pty.resizeSession(sid, cols, rows);
    } catch (err) {
      const status = getTerminalSessionErrorStatus(err);
      if (status !== null) {
        sendJson(res, status, { error: formatSafeErrorMessage(err) });
        return true;
      }
      throw err;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (method === 'GET' && pathname === '/api/terminal/host-metrics') {
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: host metrics are restricted to same-machine loopback access.',
      });
      return true;
    }
    const metrics = await collectHostMetrics({
      diskPath:
        process.platform === 'win32' && controller.getDataDir ? path.parse(controller.getDataDir()).root : undefined,
    });
    sendJson(res, 200, { ok: true, ...metrics });
    return true;
  }

  if (method === 'POST' && pathname === '/api/terminal/persistent/stop-all') {
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, { error: 'Forbidden: stopping persistent shells requires loopback access.' });
      return true;
    }
    if (!controller.stopAllPersistentTerminalSessions) {
      sendJson(res, 501, { error: 'Persistent terminal session control is not available.' });
      return true;
    }
    await controller.stopAllPersistentTerminalSessions();
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (method === 'POST' && pathname === '/api/terminal/settings') {
    if (!controller.updateTerminalSettings) {
      sendJson(res, 501, { error: 'Local Terminal service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    const result = await controller.updateTerminalSettings(body);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
    return true;
  }

  if (method === 'POST' && pathname === '/api/terminal/presets') {
    if (!controller.updateTerminalPresets) {
      sendJson(res, 501, { error: 'Local Terminal service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    if (!Array.isArray(body.presets)) {
      sendJson(res, 400, { error: 'Missing "presets" array.' });
      return true;
    }
    const result = await controller.updateTerminalPresets(/** @type {Array<Record<string, unknown>>} */ (body.presets));
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
    return true;
  }

  if (method === 'POST' && pathname === '/api/terminal/presets/run') {
    if (!controller.runTerminalPreset) {
      sendJson(res, 501, { error: 'Local Terminal service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    const presetId = typeof body.presetId === 'string' ? body.presetId.trim() : '';
    if (!presetId) {
      sendJson(res, 400, { error: 'Missing "presetId".' });
      return true;
    }
    const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
    const params =
      body.params && typeof body.params === 'object' && !Array.isArray(body.params)
        ? /** @type {Record<string, unknown>} */ (body.params)
        : undefined;
    const result = await controller.runTerminalPreset(presetId, cwd, params);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
    return true;
  }

  if (method === 'POST' && pathname === '/api/terminal/presets/test') {
    if (!controller.testTerminalPreset) {
      sendJson(res, 501, { error: 'Local Terminal service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    const result = await controller.testTerminalPreset(body);
    sendJson(res, 200, { ok: true, result });
    return true;
  }

  if (method === 'POST' && pathname === '/api/terminal/sessions/kill') {
    if (!controller.killTerminalSession) {
      sendJson(res, 501, { error: 'Local Terminal service is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    const sid = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sid) {
      sendJson(res, 400, { error: 'Missing "sessionId".' });
      return true;
    }
    /** @type {Record<string, unknown>} */
    let result;
    try {
      result = await controller.killTerminalSession(sid);
    } catch (err) {
      const status = getTerminalSessionErrorStatus(err);
      if (status !== null) {
        sendJson(res, status, { error: formatSafeErrorMessage(err) });
        return true;
      }
      throw err;
    }
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
    return true;
  }

  return false;
}
