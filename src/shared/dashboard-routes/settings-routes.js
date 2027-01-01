// @ts-check
import {
  buildBackupInspectManifest,
  decryptBackupBundle,
  encryptBackupBundle,
  prepareBackupRestoreSettings,
} from '../backup-manager.js';

/**
 * Dashboard API routes for settings and encrypted backups (`/api/settings*`, `/api/backup/*`).
 */

/**
 * Handles `/api/settings*` and `/api/backup/*` dashboard routes. Returns `true` if handled.
 *
 * @param {import('./connector-routes.js').DomainRouteContext} ctx
 * @returns {Promise<boolean>}
 */
export async function handleSettingsRoutes(ctx) {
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
    isSameMachineRequest,
    isTrustedLocalRequest,
    redactForRequest,
    isUiOnlySettingsPatch,
    largeMaxJsonBodyBytes = 5 * 1024 * 1024,
  } = ctx;
  const isTrustedLocal = isTrustedLocalRequest ?? isSameMachineRequest;
  const redact = redactForRequest ?? ((_r, p) => p);
  const checkUiOnly = isUiOnlySettingsPatch ?? (() => false);

  if (pathname !== '/api/settings' && !pathname.startsWith('/api/settings/') && !pathname.startsWith('/api/backup/')) {
    return false;
  }

  if (method === 'GET' && pathname === '/api/settings/export') {
    const includeSecrets = parsedUrl.searchParams.get('includeSecrets') === '1';
    if (includeSecrets && !isTrustedLocal(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: exporting settings with secrets is restricted to same-machine loopback access.',
      });
      return true;
    }
    const data = controller.exportSettings
      ? await controller.exportSettings(includeSecrets)
      : /** @type {Record<string, unknown>} */ ((await controller.getStatusSnapshot()).settings ?? {});
    const body = `${JSON.stringify(data, null, 2)}\n`;
    const date = new Date().toISOString().slice(0, 10);
    const filename = `local-mcp-settings-${date}.json`;
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'content-length': String(Buffer.byteLength(body)),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
    return true;
  }

  if (method === 'POST' && pathname === '/api/settings/import') {
    req.setTimeout?.(0);
    const handler = controller.applySettings ?? controller.updateSettings;
    if (!handler) {
      sendJson(res, 501, { error: 'Settings import is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req, { maxBytes: largeMaxJsonBodyBytes });
    const status = await handler(body);
    broadcastState(status);
    sendJson(res, 200, { ok: true, status });
    return true;
  }

  if (method === 'POST' && pathname === '/api/settings') {
    if (!controller.updateSettings) {
      sendJson(res, 501, { error: 'Settings updates are not enabled.' });
      return true;
    }
    const body = await readJsonBody(req);
    if (!isTrustedLocal(req) && !checkUiOnly(body)) {
      sendJson(res, 403, {
        ok: false,
        error: 'Forbidden: non-UI settings changes require loopback or an allowlisted LAN IP.',
      });
      return true;
    }
    const status = await controller.updateSettings(body);
    broadcastState(status);
    sendJson(res, 200, { ok: true, status: redact(req, status) });
    return true;
  }

  if (method === 'POST' && pathname === '/api/backup/export') {
    req.setTimeout?.(0);
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: encrypted backup export is restricted to same-machine loopback access.',
      });
      return true;
    }
    const body = await readJsonBody(req);
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
    const includeSecrets = body.includeSecrets !== false;
    const snapshot = await controller.getStatusSnapshot();
    const settings = controller.exportSettings
      ? await controller.exportSettings(includeSecrets)
      : /** @type {Record<string, unknown>} */ (snapshot.settings ?? {});
    const appVersion = String(snapshot.version || '0.0.0');
    const knownHostKeys = /** @type {Record<string, any>} */ (settings)?.services?.ssh?.knownHostKeys;
    const recipeBackup = controller.exportBrowserRecipesForBackup
      ? await controller.exportBrowserRecipesForBackup()
      : null;
    const envelope = await encryptBackupBundle(
      {
        exportedAt: new Date().toISOString(),
        appVersion,
        settings,
        ...(knownHostKeys && typeof knownHostKeys === 'object' ? { knownHostKeys } : {}),
        ...(recipeBackup && recipeBackup.browserRecipes.length > 0
          ? { browserRecipes: recipeBackup.browserRecipes }
          : {}),
        ...(recipeBackup && recipeBackup.browserRecipeFiles.length > 0
          ? { browserRecipeFiles: recipeBackup.browserRecipeFiles }
          : {}),
      },
      passphrase
    );
    const payload = `${JSON.stringify(envelope, null, 2)}
`;
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const filename = `local-mcp-backup-${date}.enc.json`;
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'content-length': String(Buffer.byteLength(payload)),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(payload);
    return true;
  }

  if (method === 'POST' && pathname === '/api/backup/inspect') {
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: encrypted backup inspection is restricted to same-machine loopback access.',
      });
      return true;
    }
    const body = await readJsonBody(req, { maxBytes: largeMaxJsonBodyBytes });
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
    const decrypted = await decryptBackupBundle(body.backup, passphrase);
    const manifest = buildBackupInspectManifest(decrypted, { includeValues: body.includeValues === true });
    sendJson(res, 200, { ok: true, manifest });
    return true;
  }

  if (method === 'POST' && pathname === '/api/backup/restore') {
    req.setTimeout?.(0);
    if (!isTrustedLocal(req)) {
      sendJson(res, 403, {
        error: 'Forbidden: encrypted backup restore is restricted to same-machine loopback access.',
      });
      return true;
    }
    const handler = controller.applySettings ?? controller.updateSettings;
    if (!handler) {
      sendJson(res, 501, { error: 'Settings restore is not enabled.' });
      return true;
    }
    const body = await readJsonBody(req, { maxBytes: largeMaxJsonBodyBytes });
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
    const mode = body.mode === 'replace' ? 'replace' : 'merge';
    const decrypted = await decryptBackupBundle(body.backup, passphrase);
    const currentSettings = /** @type {Record<string, any>} */ (
      controller.exportSettings
        ? await controller.exportSettings(true)
        : ((await controller.getStatusSnapshot()).settings ?? {})
    );
    const nextSettings = prepareBackupRestoreSettings(
      currentSettings,
      /** @type {Record<string, any>} */ (decrypted.settings),
      mode,
      /** @type {Record<string, unknown> | undefined} */ (decrypted.knownHostKeys)
    );
    const status = await handler(nextSettings);
    if (
      controller.restoreBrowserRecipesFromBackup &&
      (mode === 'replace' || Array.isArray(decrypted.browserRecipes) || Array.isArray(decrypted.browserRecipeFiles))
    ) {
      await controller.restoreBrowserRecipesFromBackup({
        browserRecipes: decrypted.browserRecipes,
        browserRecipeFiles: decrypted.browserRecipeFiles,
        mode,
      });
    }
    broadcastState(status);
    sendJson(res, 200, { ok: true, mode, status });
    return true;
  }

  return false;
}
