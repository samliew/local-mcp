// @ts-check
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { httpRequestJson } from '../helpers/test-utils.js';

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
        testFolderPreset: ok,
        suggestFolderPresets: async () => ({ presets: [] }),
        rebuildFolderIndex: ok,
        listFolderSnapshots: async () => [],
        revertFolderSnapshot: ok,
        // Terminal
        getTerminalDashboardState: async () => ({ sessions: [] }),
        updateTerminalSettings: ok,
        updateTerminalPresets: ok,
        runTerminalPreset: ok,
        testTerminalPreset: ok,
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

  it('dispatches all privileged local route families on loopback with expected 2xx responses', async () => {
    /** @type {Array<[string, string, unknown]>} */
    const routes = [
      ['POST', '/api/elevated-worker/task', { action: 'install' }],
      ['POST', '/api/tunnel/provider', { provider: 'tailscale' }],
      ['POST', '/api/tunnel/regenerate', {}],
      ['POST', '/api/keyring/rotate', {}],
      ['POST', '/api/keyring/add', { label: 'k1' }],
      ['POST', '/api/keyring/active', { keyId: 'k1' }],
      ['POST', '/api/keyring/delete', { keyId: 'k1' }],
      ['POST', '/api/folder/mounts', { mounts: [] }],
      ['POST', '/api/folder/mounts/pick', {}],
      ['POST', '/api/folder/mounts/add', { name: 'ws', path: '/tmp' }],
      ['POST', '/api/folder/mounts/remove', { name: 'ws' }],
      ['POST', '/api/folder/security', { secretGuardEnabled: true }],
      ['POST', '/api/folder/presets', { presets: [] }],
      ['POST', '/api/folder/presets/run', { presetId: 'p1', mount: 'ws' }],
      ['POST', '/api/folder/presets/test', { name: 't', command: 'echo', args: ['hi'], mount: 'ws' }],
      ['GET', '/api/folder/presets/suggest?mount=ws', undefined],
      ['POST', '/api/folder/index/rebuild', { mount: 'ws' }],
      ['GET', '/api/folder/snapshots?mount=ws', undefined],
      ['POST', '/api/terminal/settings', { readOnly: true }],
      ['POST', '/api/terminal/presets', { presets: [] }],
      ['POST', '/api/terminal/presets/run', { presetId: 'p1' }],
      ['POST', '/api/terminal/presets/test', { name: 't', command: 'echo', args: ['hi'] }],
      ['POST', '/api/terminal/sessions/kill', { sessionId: 's1' }],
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
      const res = await httpRequestJson(port, m, p, body);
      if (p === '/api/elevated-worker/task' && process.platform !== 'win32') {
        assert.equal(res.statusCode, 400, `Expected 400 on non-Windows for ${m} ${p}, got ${res.statusCode}`);
        continue;
      }
      assert.ok(
        res.statusCode >= 200 && res.statusCode < 300,
        `Expected 2xx for ${m} ${p}, got ${res.statusCode}: ${res.body.slice(0, 120)}`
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
      const res = await httpRequestJson(port, 'POST', p, {}, lanHdrs);
      assert.equal(res.statusCode, 403, `Expected 403 for LAN POST ${p}, got ${res.statusCode}`);
    }
  });
});
