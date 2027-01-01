// @ts-check
import { readJsonBody, sendJson } from '../dashboard-static.js';
import { sendCompressedJson } from '../http-utils.js';

/**
 * Registers loopback/trusted-local Operator Assistant HTTP/SSE routes on the dashboard server.
 *
 * @param {{
 *   on: import('../dashboard-static.js').DashboardRouteRegister,
 *   getAssistant: () => import('../operator-assistant.js').OperatorAssistant | null,
 *   isTrustedLocalRequest: (req: import('node:http').IncomingMessage) => boolean,
 *   isMaintenanceAuthorized: (req: import('node:http').IncomingMessage) => boolean,
 * }} deps
 */
export function registerDashboardAssistantRoutes(deps) {
  const { on, getAssistant, isTrustedLocalRequest, isMaintenanceAuthorized } = deps;

  /**
   * @param {import('node:http').ServerResponse} res
   * @returns {import('../operator-assistant.js').OperatorAssistant | null}
   */
  const requireAssistant = (res) => {
    const assistant = getAssistant();
    if (!assistant) {
      sendJson(res, 501, { error: 'Operator Assistant is not initialized.' });
      return null;
    }
    return assistant;
  };

  on('GET', '/api/assistant/info', async ({ req, res }) => {
    const assistant = requireAssistant(res);
    if (!assistant) return;
    const info = await assistant.getInfo({ canRunMaintenance: isMaintenanceAuthorized(req) });
    await sendCompressedJson(req, res, 200, info);
  });

  on('GET', '/api/assistant/history', async ({ req, res }) => {
    const assistant = requireAssistant(res);
    if (!assistant) return;
    const data = await assistant.getHistory();
    await sendCompressedJson(req, res, 200, data);
  });

  on('POST', '/api/assistant/chat', async ({ req, res }) => {
    const assistant = requireAssistant(res);
    if (!assistant) return;
    const body = await readJsonBody(req);
    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    if (!message) {
      sendJson(res, 400, { error: 'Field "message" is required.' });
      return;
    }
    const wantsStream =
      body?.stream === true ||
      String(req.headers.accept || '')
        .toLowerCase()
        .includes('text/event-stream');

    const abortController = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    if (!wantsStream) {
      try {
        const result = await assistant.chat(message, { signal: abortController.signal });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    req.setTimeout?.(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    /**
     * @param {string} eventName
     * @param {unknown} payload
     */
    const writeEvent = (eventName, payload) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      const result = await assistant.chat(message, {
        signal: abortController.signal,
        onProgress: (ev) => {
          if (ev.type === 'proposal' && ev.proposal) {
            writeEvent('proposal', ev.proposal);
          } else {
            writeEvent('progress', ev);
          }
        },
      });
      writeEvent('message', result);
      writeEvent('done', { ok: true });
    } catch (err) {
      writeEvent('error', { error: err instanceof Error ? err.message : String(err) });
      writeEvent('done', { ok: false });
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  on('POST', '/api/assistant/confirm', async ({ req, res }) => {
    if (!isTrustedLocalRequest(req)) {
      sendJson(res, 403, { error: 'Assistant actions are restricted to trusted local dashboard requests.' });
      return;
    }
    const assistant = requireAssistant(res);
    if (!assistant) return;
    const body = await readJsonBody(req);
    const actionId = typeof body?.actionId === 'string' ? body.actionId.trim() : '';
    const approved = body?.approved === true;
    if (!actionId) {
      sendJson(res, 400, { error: 'Field "actionId" is required.' });
      return;
    }
    try {
      const result = await assistant.confirmAction(actionId, approved, {
        canRunMaintenance: isMaintenanceAuthorized(req),
      });
      const statusCode = result.status === 'forbidden' ? 403 : result.status === 'expired' ? 404 : 200;
      sendJson(res, statusCode, result);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  on('POST', '/api/assistant/reset', async ({ res }) => {
    const assistant = requireAssistant(res);
    if (!assistant) return;
    const result = await assistant.reset();
    sendJson(res, 200, result);
  });
}
