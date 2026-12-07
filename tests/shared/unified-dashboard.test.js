// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderFolderDashboardView } from '../../src/local-folder/dashboard-view.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { TrayManager } from '../../src/shared/tray-manager.js';

test('Unified dashboard renders H1 service-selector dropdown for Shared and Local Folder views', () => {
  const services = [
    {
      id: 'browser',
      name: 'Local Browser',
      enabled: true,
      state: /** @type {'running'} */ ('running'),
      port: 8932,
      routePrefix: '/browser',
      dashboardPath: '/browser',
      trayEnabled: true,
    },
    {
      id: 'folder',
      name: 'Local Folder',
      enabled: true,
      state: /** @type {'running'} */ ('running'),
      port: null,
      routePrefix: '/folder',
      dashboardPath: '/folder',
      trayEnabled: true,
    },
  ];

  const sharedHtml = renderSharedDashboardView({
    services,
    tunnel: {
      provider: 'tailscale',
      active: true,
      publicBaseUrl: 'https://sam-pc.pigeon-adelie.ts.net',
      lastError: null,
      details: {},
    },
    linkMode: 'oauth',
    keys: [],
    pendingOAuth: [],
    oauthClients: [],
  });
  assert.match(sharedHtml, /id="brand-switcher-btn"/);
  assert.match(sharedHtml, /href="\/browser"/);
  assert.match(sharedHtml, /href="\/folder"/);
  assert.match(sharedHtml, /URL Only \(OAuth 2\.1\)/);
  assert.match(sharedHtml, /Quick Restart All/);

  const folderHtml = renderFolderDashboardView({
    services,
    mounts: [],
    snapshots: [],
    presets: [],
    readOnly: false,
    shellEnabled: false,
  });
  assert.match(folderHtml, /id="brand-switcher-btn"/);
  assert.match(folderHtml, /Pick Folder/);
  assert.match(folderHtml, /Shell Execution: OFF/);
});

test('TrayManager manages one independent tray icon per active service', async () => {
  /** @type {string[]} */
  const started = [];
  /** @type {string[]} */
  const stopped = [];

  const mgr = new TrayManager({
    trayFactory: (cfg) => ({
      start: async () => {
        started.push(cfg.id);
        return true;
      },
      stop: async () => {
        stopped.push(cfg.id);
      },
    }),
  });

  await mgr.registerService({
    id: 'browser',
    name: 'Local Browser',
    dashboardUrl: 'http://127.0.0.1:8933/browser',
    enabled: true,
  });
  await mgr.registerService({
    id: 'folder',
    name: 'Local Folder',
    dashboardUrl: 'http://127.0.0.1:8933/folder',
    enabled: true,
  });
  assert.deepEqual(mgr.listActiveTrayServiceIds(), ['browser', 'folder']);

  await mgr.setServiceTrayEnabled('folder', false);
  assert.deepEqual(mgr.listActiveTrayServiceIds(), ['browser']);
  assert.deepEqual(stopped, ['folder']);

  await mgr.stopAll();
  assert.deepEqual(mgr.listActiveTrayServiceIds(), []);
  assert.deepEqual(stopped, ['folder', 'browser']);
});
