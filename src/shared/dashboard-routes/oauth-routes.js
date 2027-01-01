// @ts-check
import { escapeHtml as defaultEscapeHtml } from '../dashboard-shell.js';

/**
 * Dashboard routes for OAuth approval/revocation and Connector OAuth callbacks.
 */

/**
 * Handles `/connector/oauth/*` and `/api/oauth/*` dashboard routes. Returns `true` if handled.
 *
 * @param {import('./connector-routes.js').DomainRouteContext} ctx
 * @returns {Promise<boolean>}
 */
export async function handleOauthRoutes(ctx) {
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
    getPort,
    sendDashboardHtml,
    escapeHtml = defaultEscapeHtml,
  } = ctx;

  if (!pathname.startsWith('/connector/oauth/') && !pathname.startsWith('/api/oauth/')) {
    return false;
  }

  if (method === 'GET' && pathname === '/connector/oauth/start') {
    if (!isSameMachineRequest(req)) {
      sendJson(res, 403, { error: 'OAuth sign-in is only allowed from this computer (loopback).' });
      return true;
    }
    if (!controller.connectorOauthStart) {
      sendJson(res, 501, { error: 'Local Connector OAuth is not available.' });
      return true;
    }
    const connId = parsedUrl.searchParams.get('id') || '';
    const port = getPort ? getPort() : 0;
    const redirectUri = `http://127.0.0.1:${port}/connector/oauth/callback`;
    try {
      const { authorizeUrl } = await controller.connectorOauthStart(connId, redirectUri);
      if (typeof authorizeUrl !== 'string' || /[\r\n]/.test(authorizeUrl)) {
        throw new Error('Invalid OAuth authorizeUrl.');
      }
      const parsedAuthUrl = new URL(authorizeUrl);
      if (parsedAuthUrl.protocol !== 'https:' && parsedAuthUrl.protocol !== 'http:') {
        throw new Error('Unsupported OAuth authorizeUrl protocol.');
      }
      res.writeHead(302, {
        location: parsedAuthUrl.toString(),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      });
      res.end();
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      const html = `<!doctype html><meta charset="utf-8"><title>OAuth Error</title><p>${escapeHtml(msg)}</p><p><a href="/connector">Back to Local Connector</a></p>`;
      if (sendDashboardHtml) {
        await sendDashboardHtml(req, res, 400, html);
      } else {
        res.writeHead(400, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        });
        res.end(html);
      }
    }
    return true;
  }

  if (method === 'GET' && pathname === '/connector/oauth/callback') {
    if (!isSameMachineRequest(req)) {
      sendJson(res, 403, { error: 'OAuth callback is only allowed from this computer (loopback).' });
      return true;
    }
    if (!controller.connectorOauthCallback) {
      sendJson(res, 501, { error: 'Local Connector OAuth is not available.' });
      return true;
    }
    const stateParam = parsedUrl.searchParams.get('state') || undefined;
    const codeParam = parsedUrl.searchParams.get('code') || undefined;
    const errorParam = parsedUrl.searchParams.get('error') || undefined;
    const errorDescParam = parsedUrl.searchParams.get('error_description') || undefined;
    try {
      const result = await controller.connectorOauthCallback({
        state: stateParam,
        code: codeParam,
        error: errorParam,
        errorDescription: errorDescParam,
      });
      broadcastState(await controller.getStatusSnapshot());
      res.writeHead(302, {
        location: `/connector?oauth=ok&id=${encodeURIComponent(result.connectionId)}`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      });
      res.end();
    } catch (err) {
      const msg = formatSafeErrorMessage(err);
      const html = `<!doctype html><meta charset="utf-8"><title>OAuth Sign-In Failed</title><p>OAuth sign-in failed: ${escapeHtml(msg)}</p><p><a href="/connector">Back to Local Connector</a></p>`;
      if (sendDashboardHtml) {
        await sendDashboardHtml(req, res, 400, html);
      } else {
        res.writeHead(400, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        });
        res.end(html);
      }
    }
    return true;
  }

  const oauthDecideMatch = method === 'POST' ? /^\/api\/oauth\/pending\/([A-Za-z0-9_-]+)$/.exec(pathname) : null;
  if (oauthDecideMatch) {
    if (!controller.decideOAuth) {
      sendJson(res, 501, { error: 'OAuth server is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    if (typeof body.approve !== 'boolean') {
      sendJson(res, 400, { error: 'Missing boolean "approve" field.' });
      return true;
    }
    const grantedScopes = Array.isArray(body.grantedScopes) ? body.grantedScopes.map(String) : undefined;
    const result = await controller.decideOAuth(oauthDecideMatch[1], body.approve, grantedScopes);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
    return true;
  }

  const oauthRevokeMatch =
    method === 'POST' ? /^\/api\/oauth\/clients\/([A-Za-z0-9_-]+)\/revoke$/.exec(pathname) : null;
  if (oauthRevokeMatch) {
    if (!controller.revokeOAuthClient) {
      sendJson(res, 501, { error: 'OAuth server is not enabled.' });
      return true;
    }
    const result = await controller.revokeOAuthClient(oauthRevokeMatch[1]);
    broadcastState(await controller.getStatusSnapshot());
    sendJson(res, 200, { ok: true, result });
    return true;
  }

  return false;
}
