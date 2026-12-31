// @ts-check
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { renderFolderDashboardView } from '../../src/local-folder/dashboard-view.js';
import { renderDashboardHtml } from '../../src/shared/dashboard-ui.js';
import {
  formatPresetCommandLine,
  parsePresetCommandLine,
  renderPresetEditorClientJs,
} from '../../src/shared/service-dashboard-helpers.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { TrayManager } from '../../src/shared/tray-manager.js';
import { DesktopTray } from '../../src/shared/desktop-tray.js';
import { expandDashboardClientBundles } from '../helpers/dom-harness.js';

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
  assert.match(sharedHtml, /Reload All/);

  const folderHtml = renderFolderDashboardView({
    services,
    mounts: [],
    snapshots: [],
    presets: [],
    readOnly: false,
    shellEnabled: false,
  });
  assert.match(folderHtml, /id="brand-switcher-btn"/);
  assert.match(folderHtml, /Browse…/);
  assert.match(folderHtml, /id="set-folder-shell"/);

  // Validate inline <script> syntax in both views via vm.Script & ensure zero inline onclick handlers
  for (const [name, html] of [
    ['shared', sharedHtml],
    ['folder', folderHtml],
  ]) {
    assert.equal(/\sonclick="/i.test(html), false, `${name} view must not use inline onclick handlers`);
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scriptMatches.length >= 1);
    for (const m of scriptMatches) {
      new vm.Script(m[1], { filename: `${name}-inline.js` });
    }
  }
});

test('common.css exists and maintains >=12px font sizes for readability', async () => {
  const css = await readFile(path.resolve('src/shared/css/dist/common.css'), 'utf8');
  const sizes = [...css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length > 0);
  for (const sz of sizes) {
    assert.ok(sz >= 12, `Expected font-size >= 12px, got ${sz}px`);
  }
  assert.match(css, /\.lmcp-tooltip/);
  assert.match(css, /\.url-val\{[^}]*text-overflow:ellipsis/);
  assert.match(css, /table th,table td\{[^}]*vertical-align:middle/);
  assert.match(css, /\.audit-table td\{[^}]*vertical-align:top/);
  assert.match(css, /\.audit-detail-cell\{[^}]*min-width:220px/);
  assert.match(css, /\.col-sm\{min-width:120px\}/);
  assert.match(css, /\.col-md\{min-width:160px\}/);
  assert.match(css, /\.col-lg\{min-width:220px\}/);
  assert.match(css, /\.col-xl\{min-width:280px\}/);
  assert.match(css, /\.panel\{background:var\(--surface\)/);
  assert.match(css, /\.btn-label-hide-sm\{display:none\}/);
  assert.match(css, /\.audit-table\{[^}]*font-size:12px/);
  assert.match(css, /\.nowrap\{[^}]*white-space:nowrap/);
  assert.match(css, /dialog\.lmcp-payload-dialog/);
  assert.match(css, /\.pill\.ok,|\.pill\.allowed/);
  assert.match(css, /\.pill\.err,|\.pill\.denied/);
  assert.match(css, /\.pill\.warn,|\.pill\.paused/);
  assert.match(css, /\.pill\.disabled\{/);
  assert.match(css, /input\.w-auto/);
  assert.match(css, /\.switch:has\(input:disabled\)/);
});

test('All three dashboards place Security Posture first, simplify titles, and include long-press tooltip', () => {
  const sharedHtml = renderSharedDashboardView({
    services: [],
    tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
    linkMode: 'oauth',
    keys: [],
    pendingOAuth: [],
    oauthClients: [],
  });
  assert.ok(
    sharedHtml.indexOf('<h2>Security Posture</h2>') < sharedHtml.indexOf('Access Gateway'),
    'Shared Overview must place Security Posture first'
  );
  assert.match(sharedHtml, /id="btn-overview-global-readonly"/);
  assert.match(sharedHtml, /id="setup-progress" class="pill\b/);
  assert.match(sharedHtml, />Hide</);
  assert.match(sharedHtml, /data-action="setup-step" data-step-id="shared-tunnel"/);
  assert.match(sharedHtml, /class="card overview-card"/);
  assert.match(sharedHtml, /id="lmcp-longpress-tooltip"/);
  assert.match(sharedHtml, /<span class="chevron">▾<\/span>Overview</);
  assert.match(sharedHtml, /<span class="chevron">▾<\/span>Audit Log</);

  const browserHtml = expandDashboardClientBundles(renderDashboardHtml());
  assert.ok(
    browserHtml.indexOf('<h2>Security Posture</h2>') < browserHtml.indexOf('<h2>Service Status</h2>'),
    'Browser Overview must place Security Posture before Service Status'
  );
  assert.match(browserHtml, /id="browser-svc-status"/);
  assert.match(browserHtml, /id="setup-progress" class="pill\b/);
  assert.match(browserHtml, />Hide</);
  assert.match(browserHtml, /class="card overview-card"/);
  assert.doesNotMatch(browserHtml, /data-setup-val="skipped"/);
  assert.doesNotMatch(browserHtml, /' \/ ' \+ steps\.length \+ ' done'/);
  assert.match(browserHtml, /<span class="chevron">▾<\/span>Telemetry</);
  assert.doesNotMatch(browserHtml, /id="sec-connector"/);
  assert.match(browserHtml, /<span class="chevron">▾<\/span>Security Settings</);
  assert.match(browserHtml, /<span class="chevron">▾<\/span>Audit Log</);
  assert.doesNotMatch(browserHtml, /\.url-val\s*\{[^}]*overflow-x:\s*auto/);

  const folderHtml = renderFolderDashboardView({
    services: [],
    mounts: [],
    snapshots: [],
    presets: [],
    readOnly: false,
    shellEnabled: false,
  });
  assert.ok(
    folderHtml.indexOf('<h2>Security Posture</h2>') < folderHtml.indexOf('<h2>Service Status</h2>'),
    'Folder Overview must place Security Posture first'
  );
  assert.match(folderHtml, /id="setup-progress" class="pill\b/);
  assert.match(folderHtml, />Hide</);
  assert.match(folderHtml, /data-action="setup-step" data-step-id="folder-mount"/);
  assert.match(folderHtml, /class="card overview-card"/);
  assert.doesNotMatch(folderHtml, /\.url-val\s*\{/);
  assert.match(folderHtml, /<span class="chevron">▾<\/span>Telemetry</);
  assert.doesNotMatch(folderHtml, /id="sec-connector"/);
  assert.match(folderHtml, /<span class="chevron">▾<\/span>Security Settings</);
  assert.match(folderHtml, /<span class="chevron">▾<\/span>Modified Files</);
  assert.match(folderHtml, /<span class="chevron">▾<\/span>Audit Log</);

  // Master Keyring new key row in <tfoot> and Shared Audit Log Browser/Folder parity
  assert.match(sharedHtml, /<tfoot>[\s\S]*id="new-key-name"[\s\S]*data-action="add-key"[\s\S]*<\/tfoot>/);
  assert.match(sharedHtml, /id="search-shared-audit"/);
  assert.match(sharedHtml, /id="filter-shared-outcome"/);
  assert.match(sharedHtml, /href="\/api\/audit\/export\?format=jsonl"/);
  assert.match(sharedHtml, /id="btn-clear-shared-audit"/);
  assert.match(
    sharedHtml,
    /<th scope="col" class="col-md">RPC Method \/ Tool<\/th>\s*<th scope="col" class="col-lg">Args \/ Note<\/th>\s*<th scope="col" class="nowrap text-right">Latency<\/th>/
  );
  assert.doesNotMatch(sharedHtml, /<th>Outcome<\/th>/);
  assert.match(sharedHtml, /Pause Access/);
  assert.match(sharedHtml, /Enable Public Access/);
  assert.match(sharedHtml, /class="card overview-card status-ok"/);
  assert.match(sharedHtml, /<body data-service="shared">/);
  assert.match(browserHtml, /id="btn-browser-toggle"/);
  assert.match(browserHtml, /id="btn-browser-quick-restart"/);
  assert.match(browserHtml, /id="btn-browser-full-restart"/);
  assert.match(folderHtml, /id="btn-folder-toggle"/);
  assert.match(folderHtml, /data-action="restart-service" data-service="folder" data-mode="quick"/);
  assert.match(folderHtml, /data-action="restart-service" data-service="folder" data-mode="full"/);

  const folderStoppedHtml = renderFolderDashboardView({
    services: [],
    mounts: [],
    snapshots: [],
    presets: [],
    readOnly: false,
    shellEnabled: false,
    proxy: { paused: true },
  });
  assert.match(folderStoppedHtml, /id="folder-svc-status"[^>]*>STOPPED</);
  assert.match(folderStoppedHtml, /id="global-paused-banner"[^>]*class="banner show"/);
  assert.match(sharedHtml, /id="global-paused-banner"/);
  assert.match(browserHtml, /id="global-paused-banner"/);
  assert.match(browserHtml, /Local MCP is paused/);
  assert.doesNotMatch(browserHtml, /KILL-SWITCH ENGAGED/);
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

test('DesktopTray separates service-specific items from Global items and syncs per-service Read-Only', () => {
  const dt = new DesktopTray({
    enabled: false,
    serviceId: 'folder',
    serviceName: 'Local Folder',
    callbacks: {
      onOpenDashboard: () => {},
      onTogglePause: () => {},
      onToggleReadOnly: () => {},
      onToggleFunnel: () => {},
      onQuit: () => {},
    },
  });

  dt.updateState({ paused: false, readOnlyMode: false, serviceReadOnly: true, funnelActive: false });
  assert.equal(dt._statusItem.title, 'Local Folder: READ-ONLY • Local Only');
  assert.equal(dt._serviceReadOnlyItem.title, 'Local Folder Read-Only');
  assert.equal(dt._serviceReadOnlyItem.checked, true);
  assert.equal(dt._serviceReadOnlyItem.enabled, true);
  assert.equal(dt._disableItem.title, 'Disable Local Folder');
  assert.equal(dt._sharedItem.title, 'Global: Open Shared Settings');
  assert.equal(dt._pauseItem.title, 'Global: Pause Proxy');
  assert.equal(dt._readOnlyItem.title, 'Global: Read-Only Mode');
  assert.equal(dt._readOnlyItem.checked, false);
  assert.equal(dt._funnelItem.title, 'Global: Public Tunnel (ON/OFF)');

  dt.updateState({ paused: false, readOnlyMode: true, serviceReadOnly: false, funnelActive: true });
  assert.equal(dt._serviceReadOnlyItem.checked, true);
  assert.equal(dt._serviceReadOnlyItem.enabled, false);
  assert.equal(dt._readOnlyItem.checked, true);
  assert.equal(dt._funnelItem.checked, true);
});

test('Service Status Disable/Enable toggle updates status text and button immediately with rollback', async () => {
  const { readFileSync } = await import('node:fs');
  const { renderServiceClientScript } = await import('../../src/shared/service-dashboard-helpers.js');
  const svcBoot = renderServiceClientScript({
    serviceId: 'terminal',
    serviceLabel: 'Local Terminal',
    snippetServerName: 'local-mcp',
    settingsEndpoint: '/api/terminal/settings',
    localUrl: 'http://127.0.0.1:8932/mcp',
    disabledTools: [],
    auditEntries: [],
    refreshSectionIds: ['sec-overview'],
  });
  assert.match(svcBoot, /lmcpInitServiceDashboard/);
  const svcScript = readFileSync(
    new URL('../../src/shared/client/service-dashboard-client.js', import.meta.url),
    'utf8'
  );
  assert.match(svcScript, /metricEl\.textContent = enabled \? 'RUNNING' : 'DISABLED'/);
  assert.match(svcScript, /targetSpan\.textContent = labelText/);
  assert.match(svcScript, /btn\.classList\.toggle\('danger', isOn\)/);
  assert.match(svcScript, /if \(metricEl && prevMetricText !== null\) metricEl\.textContent = prevMetricText/);

  const browserHtml = expandDashboardClientBundles(renderDashboardHtml());
  assert.match(browserHtml, /svcStatusEl\.textContent = enabled \? 'RUNNING' : 'DISABLED'/);
  assert.match(browserHtml, /if \(labelSpan\) labelSpan\.textContent = nextVerb/);
  assert.match(browserHtml, /btn\.classList\.toggle\('btn-danger-hover', enabled\)/);
  assert.match(browserHtml, /if \(svcStatusEl && prevStatusText !== null\) svcStatusEl\.textContent = prevStatusText/);

  const sharedHtml = expandDashboardClientBundles(
    renderSharedDashboardView({
      services: [
        {
          id: 'terminal',
          name: 'Local Terminal',
          enabled: true,
          state: /** @type {'running'} */ ('running'),
          port: null,
          routePrefix: '/terminal',
          dashboardPath: '/terminal',
          trayEnabled: true,
        },
      ],
      tunnel: {
        provider: 'none',
        active: false,
        publicBaseUrl: null,
        lastError: null,
        details: {},
      },
      linkMode: 'oauth',
      keys: [],
      pendingOAuth: [],
      oauthClients: [],
    })
  );
  assert.match(sharedHtml, /pill\.textContent = enabled \? 'RUNNING' : 'DISABLED'/);
  assert.match(sharedHtml, /if \(labelSpan\) labelSpan\.textContent = nextVerb/);
  assert.match(sharedHtml, /el\.classList\.toggle\('btn-danger-hover', enabled\)/);
  assert.match(sharedHtml, /pill\.className = prevPillClass/);
});

test('Preset command line parser and formatter preserve quoted paths with spaces', () => {
  assert.deepEqual(parsePresetCommandLine('"C:\\Google Drive\\My App\\tool.exe" --flag "hello world"'), [
    'C:\\Google Drive\\My App\\tool.exe',
    '--flag',
    'hello world',
  ]);
  assert.deepEqual(parsePresetCommandLine("'C:\\Google Drive\\run.bat' /q"), ['C:\\Google Drive\\run.bat', '/q']);
  assert.deepEqual(parsePresetCommandLine('npm run test'), ['npm', 'run', 'test']);
  assert.deepEqual(parsePresetCommandLine('   '), []);
  assert.throws(() => parsePresetCommandLine('"C:\\Google Drive\\unclosed.exe'), /Unclosed quote/);

  const formatted = formatPresetCommandLine('C:\\Google Drive\\My App\\tool.exe', ['--flag', 'hello world']);
  assert.equal(formatted, '"C:\\Google Drive\\My App\\tool.exe" --flag "hello world"');
  assert.deepEqual(parsePresetCommandLine(formatted), ['C:\\Google Drive\\My App\\tool.exe', '--flag', 'hello world']);

  const clientJs = renderPresetEditorClientJs({
    presetsDataElId: 'terminal-presets-data',
    presetsEndpoint: '/api/terminal/presets',
    runEndpoint: '/api/terminal/presets/run',
    refreshFnName: 'refreshView',
  });
  const sandbox = /** @type {any} */ ({});
  vm.runInNewContext(
    clientJs + '; this.__parse = parsePresetCommandLine; this.__format = formatPresetCommandLine;',
    sandbox
  );
  assert.deepEqual(Array.from(sandbox.__parse('"C:\\Google Drive\\My App\\tool.exe" --flag "a b"')), [
    'C:\\Google Drive\\My App\\tool.exe',
    '--flag',
    'a b',
  ]);
  assert.equal(
    sandbox.__format('C:\\Google Drive\\My App\\tool.exe', ['--flag', 'a b']),
    '"C:\\Google Drive\\My App\\tool.exe" --flag "a b"'
  );
  assert.throws(() => sandbox.__parse('"C:\\Google Drive\\unclosed'), /Unclosed quote/);
});
