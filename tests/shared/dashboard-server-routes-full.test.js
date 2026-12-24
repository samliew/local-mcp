// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';

/**
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {unknown} [jsonBody]
 * @param {Record<string, string>} [extraHeaders]
 * @returns {Promise<{ statusCode: number, body: string, json: any }>}
 */
function apiReq(port, method, reqPath, jsonBody, extraHeaders = {}) {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  /** @type {Record<string, string>} */
  const headers = {
    Host: `127.0.0.1:${port}`,
    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
    ...extraHeaders,
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {
          // non-JSON
        }
        resolve({ statusCode: res.statusCode ?? 0, body, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('DashboardServer folder, terminal, desktop, download, keyring, and tunnel routes', () => {
  /** @type {DashboardServer} */
  let dashboard;
  let port = 0;

  const ok = async (/** @type {unknown} */ arg) => ({ ok: true, arg });

  before(async () => {
    dashboard = new DashboardServer({
      auditLog: new AuditLog(),
      listenPort: 0,
      screenshotGallery: new ScreenshotGallery(),
      approvalQueue: new ApprovalQueue(),
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => ({ settings: {}, proxy: {}, tailscale: {}, urls: {}, services: {} }),
        setPaused: ok,
        setFunnelEnabled: ok,
        rotateToken: ok,
        restartPlaywright: ok,
        clearAuditLog: ok,
        // Elevated worker, tunnel, keyring
        manageElevatedWorkerTask: ok,
        setTunnelProvider: ok,
        regenerateTunnel: ok,
        rotateKeyringKey: ok,
        addKeyringKey: ok,
        setActiveKeyringKey: ok,
        deleteKeyringKey: ok,
        // Folder
        replaceFolderMounts: ok,
        getFolderDashboardState: async () => ({ mounts: [] }),
        pickFolderMount: async () => ({ cancelled: true }),
        addFolderMount: ok,
        removeFolderMount: ok,
        updateFolderSecurity: ok,
        updateFolderPresets: ok,
        runFolderPreset: ok,
        suggestFolderPresets: async () => ({ presets: [] }),
        rebuildFolderIndex: ok,
        listFolderSnapshots: async () => [],
        revertFolderSnapshot: ok,
        // Terminal
        getTerminalDashboardState: async () => ({ sessions: [] }),
        updateTerminalSettings: ok,
        updateTerminalPresets: ok,
        runTerminalPreset: ok,
        killTerminalSession: ok,
        // Desktop
        getDesktopDashboardState: async () => ({ ok: true }),
        updateDesktopSettings: ok,
        // Download
        getDownloadDashboardState: async () => ({ running: false, state: 'stopped' }),
        getMdmLogs: async () => ({ lines: [] }),
        updateDownloadSettings: ok,
        installMdmSidecar: ok,
        runMdmSelfCheck: ok,
        updateMdmHelpers: ok,
        restartMdmSidecar: ok,
        pickDownloadFolder: async () => ({ cancelled: true }),
        addDownloadFromDashboard: ok,
        actDownloadFromDashboard: ok,
        controlDownloadQueueFromDashboard: ok,
      }),
    });
    port = await dashboard.start();
  });

  after(async () => {
    await dashboard.stop();
  });

  it('dispatches all privileged local route families on loopback without 5xx errors', async () => {
    /** @type {Array<[string, string, unknown]>} */
    const routes = [
      ['POST', '/api/elevated-worker/task', { action: 'status' }],
      ['POST', '/api/tunnel/provider', { provider: 'tailscale' }],
      ['POST', '/api/tunnel/regenerate', {}],
      ['POST', '/api/keyring/rotate', {}],
      ['POST', '/api/keyring/add', { label: 'k1' }],
      ['POST', '/api/keyring/active', { id: 'k1' }],
      ['POST', '/api/keyring/delete', { id: 'k1' }],
      ['POST', '/api/folder/mounts', { mounts: [] }],
      ['POST', '/api/folder/mounts/pick', {}],
      ['POST', '/api/folder/mounts/add', { name: 'ws', rootPath: '/tmp' }],
      ['POST', '/api/folder/mounts/remove', { name: 'ws' }],
      ['POST', '/api/folder/security', { secretGuardEnabled: true }],
      ['POST', '/api/folder/presets', { presets: [] }],
      ['POST', '/api/folder/presets/run', { presetId: 'p1', mount: 'ws' }],
      ['GET', '/api/folder/presets/suggest?mount=ws', undefined],
      ['POST', '/api/folder/index/rebuild', { mount: 'ws' }],
      ['GET', '/api/folder/snapshots?mount=ws', undefined],
      ['POST', '/api/terminal/settings', { readOnly: true }],
      ['POST', '/api/terminal/presets', { presets: [] }],
      ['POST', '/api/terminal/presets/run', { presetId: 'p1' }],
      ['POST', '/api/terminal/sessions/kill', { id: 's1' }],
      ['POST', '/api/desktop/settings', { readOnly: true }],
      ['GET', '/api/download/status', undefined],
      ['GET', '/api/download/logs', undefined],
      ['POST', '/api/download/settings', { readOnly: true }],
      ['POST', '/api/download/install', {}],
      ['POST', '/api/download/self-check', {}],
      ['POST', '/api/download/update-helpers', {}],
      ['POST', '/api/download/restart', {}],
      ['POST', '/api/download/pick-folder', {}],
      ['POST', '/api/download/add', { url: 'https://example.com/file.zip' }],
    ];

    for (const [m, p, body] of routes) {
      const res = await apiReq(port, m, p, body);
      assert.ok(
        res.statusCode < 500,
        `Expected non-5xx for ${m} ${p}, got ${res.statusCode}: ${res.body.slice(0, 120)}`
      );
    }
  });

  it('rejects non-loopback LAN calls on mutating routes with 403', async () => {
    const lanHdrs = { 'X-Forwarded-For': '192.168.1.99' };
    for (const p of [
      '/api/keyring/rotate',
      '/api/folder/mounts/add',
      '/api/terminal/settings',
      '/api/desktop/settings',
      '/api/download/settings',
      '/api/download/add',
    ]) {
      const res = await apiReq(port, 'POST', p, {}, lanHdrs);
      assert.equal(res.statusCode, 403, `Expected 403 for LAN POST ${p}, got ${res.statusCode}`);
    }
  });
});
