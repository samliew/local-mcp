// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { renderDashboardShell, resolveServiceStatusPill } from '../../src/shared/dashboard-shell.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { renderDesktopDashboardView } from '../../src/local-desktop/dashboard-view.js';
import { renderTerminalDashboardView } from '../../src/local-terminal/dashboard-view.js';

test('McpServiceBase.stop sets state to stopped and start restores running when enabled', async () => {
  const svc = new McpServiceBase({
    id: 'desktop',
    name: 'Local Desktop',
    description: 'test',
    routePrefix: '/desktop',
    dashboardPath: '/desktop',
    scopes: ['desktop:read'],
    enabled: true,
  });
  assert.equal(svc.state, 'running');
  svc.enabled = false;
  await svc.stop();
  assert.equal(svc.state, 'stopped');
  assert.equal(svc.getStatus().state, 'stopped');

  svc.enabled = true;
  await svc.start();
  assert.equal(svc.state, 'running');
  assert.equal(svc.getStatus().state, 'running');
});

test('renderDashboardShell adds data-nav-badge and updates service picker badges on SSE state', () => {
  const html = renderDashboardShell({
    title: 'Test',
    activeId: 'desktop',
    navItems: [
      { id: 'shared', label: 'Local MCP Dashboard', href: '/' },
      { id: 'desktop', label: 'Local Desktop', href: '/desktop', badge: 'RUNNING' },
    ],
    bodyHtml: '<p>Body</p>',
  });
  assert.match(html, /data-nav-badge="desktop"[^>]*data-tooltip="Local Desktop: RUNNING"/);
  assert.match(html, /data-nav-badge="/);
});

test('Shared, Desktop, and Terminal views show DISABLED when enabled is false and RUNNING when true', () => {
  const services = [
    {
      id: 'desktop',
      name: 'Local Desktop',
      enabled: false,
      state: 'stopped',
      port: 8932,
      routePrefix: '/desktop',
      dashboardPath: '/desktop',
      trayEnabled: true,
      lastError: null,
    },
    {
      id: 'terminal',
      name: 'Local Terminal',
      enabled: true,
      state: 'running',
      port: 8932,
      routePrefix: '/terminal',
      dashboardPath: '/terminal',
      trayEnabled: true,
      lastError: null,
    },
  ];

  const sharedHtml = renderSharedDashboardView(
    /** @type {Parameters<typeof renderSharedDashboardView>[0]} */ ({
      settings: {},
      services,
      tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
      linkMode: 'oauth',
      keys: [],
      pendingOAuth: [],
      oauthClients: [],
      urls: {},
      startup: { supported: false, enabled: false },
      proxy: { paused: false, totalRequests: 0 },
      agent: null,
      audit: [],
    })
  );
  assert.match(sharedHtml, /data-nav-badge="desktop"[^>]*>[\s\S]*?DISABLED<\/span>/);
  assert.match(sharedHtml, /data-nav-badge="terminal"[^>]*data-tooltip="Local Terminal: RUNNING"/);
  assert.match(sharedHtml, /data-service-card="desktop"[\s\S]*?<span class="pill warn">DISABLED<\/span>/);
  assert.match(sharedHtml, /data-service-card="terminal"[\s\S]*?<span class="pill ok">RUNNING<\/span>/);

  const desktopHtml = renderDesktopDashboardView(
    /** @type {Parameters<typeof renderDesktopDashboardView>[0]} */ ({
      services,
      readOnly: false,
      globalReadOnly: false,
      allowScreenCapture: true,
      allowClipboardWrite: true,
      maxImageWidth: 1280,
      imageQuality: 80,
      disabledTools: [],
      availableTools: [],
      registeredTools: [],
      audit: [],
      urls: { localMcp: '/desktop/mcp' },
      linkMode: 'oauth',
      proxy: { paused: false },
      telemetry: {},
      settings: {},
    })
  );
  assert.match(desktopHtml, /<h2>Service Status<\/h2>\s*<div class="metric"[^>]*>DISABLED<\/div>/);
  assert.match(desktopHtml, /data-nav-badge="desktop"[^>]*>[\s\S]*?DISABLED<\/span>/);

  const terminalHtml = renderTerminalDashboardView(
    /** @type {Parameters<typeof renderTerminalDashboardView>[0]} */ ({
      services,
      sessions: [],
      readOnly: false,
      globalReadOnly: false,
      approvalRequired: true,
      maxSessions: 8,
      idleTimeoutMs: 900_000,
      disabledTools: [],
      availableTools: [],
      registeredTools: [],
      audit: [],
      urls: { localMcp: '/terminal/mcp' },
      linkMode: 'oauth',
      proxy: { paused: false },
      telemetry: {},
      settings: {},
    })
  );
  assert.match(terminalHtml, /<h2>Service Status<\/h2>\s*<div class="metric"[^>]*>RUNNING<\/div>/);
  assert.match(terminalHtml, /data-nav-badge="terminal"[^>]*data-tooltip="Local Terminal: RUNNING"/);
});

test('resolveServiceStatusPill and Shared dashboard show READ-ONLY (warn) when running in read-only mode', () => {
  const runningRw = {
    id: 'folder',
    name: 'Local Folder',
    enabled: true,
    state: /** @type {const} */ ('running'),
    port: null,
    routePrefix: '/folder',
    dashboardPath: '/folder',
    trayEnabled: true,
    details: { readOnly: false },
  };
  const runningRo = {
    id: 'terminal',
    name: 'Local Terminal',
    enabled: true,
    state: /** @type {const} */ ('running'),
    port: null,
    routePrefix: '/terminal',
    dashboardPath: '/terminal',
    trayEnabled: true,
    details: { readOnly: true },
  };
  const disabledRo = {
    ...runningRo,
    id: 'desktop',
    name: 'Local Desktop',
    enabled: false,
    state: /** @type {const} */ ('stopped'),
  };

  assert.deepEqual(resolveServiceStatusPill(runningRw, false), { text: 'RUNNING', pillClass: 'ok' });
  assert.deepEqual(resolveServiceStatusPill(runningRo, false), { text: 'READ-ONLY', pillClass: 'warn' });
  assert.deepEqual(resolveServiceStatusPill(runningRo, true), { text: 'STOPPED', pillClass: 'warn' });
  assert.deepEqual(resolveServiceStatusPill(disabledRo, false), { text: 'DISABLED', pillClass: 'warn' });

  const sharedHtml = renderSharedDashboardView(
    /** @type {Parameters<typeof renderSharedDashboardView>[0]} */ ({
      settings: {},
      services: [runningRw, runningRo],
      tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
      linkMode: 'oauth',
      keys: [],
      pendingOAuth: [],
      oauthClients: [],
      urls: {},
      startup: { supported: false, enabled: false },
      proxy: { paused: false, totalRequests: 0 },
      agent: null,
      audit: [],
    })
  );

  assert.match(
    sharedHtml,
    /data-nav-badge="folder"[^>]*data-tooltip="Local Folder: RUNNING"[^>]*><span class="nav-status-dot dot-ok"/
  );
  assert.match(
    sharedHtml,
    /data-nav-badge="terminal"[^>]*>[\s\S]*?<span class="nav-status-tag warn">READ-ONLY<\/span>/
  );
  assert.match(sharedHtml, /data-service-card="folder"[\s\S]*?<span class="pill ok">RUNNING<\/span>/);
  assert.match(sharedHtml, /data-service-card="terminal"[\s\S]*?<span class="pill warn">READ-ONLY<\/span>/);
});
