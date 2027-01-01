// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { getCommandPaletteClientScript } from '../../src/shared/dashboard-command-palette.js';
import { createTempDir } from '../helpers/test-utils.js';
import { renderDeveloperHubView } from '../../src/shared/dashboard-hub.js';
import { isUiOnlySettingsPatch } from '../../src/shared/dashboard-security.js';
import { renderDashboardShell } from '../../src/shared/dashboard-shell.js';
import { renderDashboardHtml } from '../../src/shared/dashboard-ui.js';
import {
  renderAuditSection,
  renderExtraToolsCardHtml,
  renderTaskAgentSectionHtml,
  renderTelemetrySection,
  renderToolTogglesHtml,
} from '../../src/shared/service-dashboard-helpers.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';

const SAMPLE_SERVICES = [
  { id: 'browser', name: 'Local Browser', enabled: true, state: 'running', totalRequests: 2, activeSessions: 0 },
  { id: 'folder', name: 'Local Folder', enabled: true, state: 'running', totalRequests: 5, activeSessions: 0 },
  { id: 'terminal', name: 'Local Terminal', enabled: true, state: 'running', totalRequests: 1, activeSessions: 0 },
  { id: 'desktop', name: 'Local Desktop', enabled: true, state: 'running', totalRequests: 0, activeSessions: 0 },
  { id: 'download', name: 'Local Download', enabled: true, state: 'running', totalRequests: 0, activeSessions: 0 },
  { id: 'connector', name: 'Local Connector', enabled: true, state: 'running', totalRequests: 0, activeSessions: 0 },
  { id: 'db', name: 'Local DB', enabled: true, state: 'running', totalRequests: 0, activeSessions: 0 },
  { id: 'automation', name: 'Local Automation', enabled: true, state: 'running', totalRequests: 0, activeSessions: 0 },
  { id: 'ssh', name: 'Local SSH', enabled: true, state: 'running', totalRequests: 0, activeSessions: 0 },
  { id: 'agents', name: 'Local Agents', enabled: true, state: 'running', totalRequests: 0, activeSessions: 0 },
];

test('Dashboard Advanced Mode — settings store default, persistence, and UI-only allowlist', async () => {
  const dir = await createTempDir('lmcp-adv-mode-');
  try {
    const store = new SettingsStore(path.join(dir, 'settings.json'));
    await store.load();
    assert.equal(store.get().dashboardAdvancedMode, false, 'defaults to Simple mode (false)');
    assert.equal(store.getPublic().dashboardAdvancedMode, false);

    assert.equal(isUiOnlySettingsPatch({ dashboardAdvancedMode: true }), true);
    assert.equal(isUiOnlySettingsPatch({ dashboardAdvancedMode: false }), true);

    await store.update({ dashboardAdvancedMode: true });
    assert.equal(store.get().dashboardAdvancedMode, true);

    const reloaded = new SettingsStore(path.join(dir, 'settings.json'));
    await reloaded.load();
    assert.equal(reloaded.get().dashboardAdvancedMode, true, 'persists across restarts');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Dashboard Advanced Mode — shell SSR attribute, topbar toggle, and CSS rule', () => {
  const simpleHtml = renderDashboardShell({
    title: 'Shared Settings',
    activeId: 'shared',
    navItems: [{ id: 'shared', label: 'Shared', href: '/' }],
    bodyHtml: '<section id="sec-demo">Hello</section>',
    advancedMode: false,
  });
  assert.match(simpleHtml, /<html lang="en">/, 'Simple mode omits data-advanced="true" on <html>');
  assert.doesNotMatch(simpleHtml, /<html[^>]+data-advanced="true"/);
  assert.match(simpleHtml, /id="lmcp-advanced-toggle"[^>]*aria-pressed="false"/);

  const advHtml = renderDashboardShell({
    title: 'Shared Settings',
    activeId: 'shared',
    navItems: [{ id: 'shared', label: 'Shared', href: '/' }],
    bodyHtml: '<section id="sec-demo">Hello</section>',
    advancedMode: true,
  });
  assert.match(advHtml, /<html lang="en" data-advanced="true">/, 'Advanced mode emits data-advanced="true" on <html>');
  assert.match(advHtml, /id="lmcp-advanced-toggle"[^>]*aria-pressed="true"/);

  const cssPath = path.join(process.cwd(), 'src/shared/css/dist/common.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(css, /html:not\(\[data-advanced=.*true.*\]\)\s*\[data-advanced-only=.*true.*\]/);
  assert.match(css, /html\[data-advanced=.*true.*\]\s*\.hub-advanced-notice/);
});

test('Dashboard Advanced Mode — Shared Overview keeps all services & safety banners visible and tags advanced sections', () => {
  const html = renderSharedDashboardView(
    /** @type {any} */ ({
      services: SAMPLE_SERVICES,
      proxy: { paused: false, totalRequests: 8 },
      tunnel: { active: true, provider: 'cloudflare-quick', publicBaseUrl: 'https://demo.trycloudflare.com' },
      keys: [{ id: 'k1', name: 'Primary', active: true, allowedServices: ['*'], toolProfile: 'all' }],
      oauthClients: [],
      auditEntries: [],
      settings: { dashboardAdvancedMode: false, notifyEnabled: true, trayEnabled: true, autoOpenDashboard: false },
      urls: { sharedLocalMcp: 'http://127.0.0.1:8932/mcp' },
      isSameMachine: true,
      isLoopback: true,
      canRunMaintenance: true,
    })
  );

  // Invariants: Services section & all 10 service cards are NOT marked data-advanced-only
  assert.match(html, /<div id="sec-services" class="card section">/);
  assert.doesNotMatch(html, /<div id="sec-services"[^>]*data-advanced-only="true"/);
  for (const svc of SAMPLE_SERVICES) {
    assert.ok(html.includes(`data-service-card="${svc.id}"`), `service card ${svc.id} is rendered`);
  }

  // Invariants: Global safety/status banners are NOT marked data-advanced-only
  for (const bannerId of [
    'global-paused-banner',
    'global-oauth-banner',
    'global-approval-banner',
    'global-diagnostics-banner',
    'global-update-banner',
  ]) {
    assert.ok(html.includes(`id="${bannerId}"`), `banner ${bannerId} is rendered`);
    assert.doesNotMatch(html, new RegExp(`id="${bannerId}"[^>]*data-advanced-only="true"`));
  }

  // Invariant: Mirrored Advanced Mode toggle in Shared Settings is always visible
  assert.match(html, /id="set-dashboard-advanced-mode"/);
  assert.doesNotMatch(html, /id="advanced-mode-toggle-field"[^>]*data-advanced-only="true"/);

  // Advanced-only Overview cards and Shared sections ARE tagged
  assert.match(html, /<div class="card overview-card" data-advanced-only="true">\s*<h2>Master Controls<\/h2>/);
  assert.match(html, /<div class="card overview-card" data-advanced-only="true">\s*<h2>Task Agent<\/h2>/);
  assert.match(html, /id="btn-regenerate-tunnel" data-advanced-only="true"/);
  for (const secId of [
    'sec-shared-providers',
    'sec-oauth-clients',
    'sec-keyring',
    'sec-shared-telemetry',
    'sec-shared-audit',
    'sec-settings-io',
    'sec-shared-webhooks',
  ]) {
    assert.match(
      html,
      new RegExp(`id="${secId}"[^>]*data-advanced-only="true"`),
      `${secId} should be tagged data-advanced-only="true"`
    );
  }
});

test('Dashboard Advanced Mode — Developer Hub keeps Documentation & System visible and gates API/Playground tabs', () => {
  const html = renderDeveloperHubView({
    services: /** @type {any} */ (SAMPLE_SERVICES),
    tools: [],
    activeTab: 'api',
    readme: { html: '<p>Docs</p>', headings: [] },
    runtime: {
      version: '4.0.0',
      nodeVersion: process.version,
      osPlatform: process.platform,
      osArch: process.arch,
      osRelease: 'test',
      dashboardPort: 8933,
      gatewayPort: 8932,
      enabledServices: ['browser'],
      totalServices: SAMPLE_SERVICES.length,
      portableMode: false,
    },
    advancedMode: false,
  });

  // Documentation and System tabs are NEVER hidden
  assert.match(html, /id="hub-tab-docs"/);
  assert.doesNotMatch(html, /id="hub-tab-docs"[\s\S]{0,200}data-advanced-only="true"/);
  assert.match(html, /id="hub-tab-system"/);
  assert.doesNotMatch(html, /id="hub-tab-system"[\s\S]{0,200}data-advanced-only="true"/);

  // API Reference and Tool Playground tabs ARE tagged data-advanced-only="true"
  assert.match(html, /id="hub-tab-api"[\s\S]{0,200}data-advanced-only="true"/);
  assert.match(html, /id="hub-tab-playground"[\s\S]{0,200}data-advanced-only="true"/);

  // Deep-link notice with one-click Enable Advanced Mode button is present in both panels
  assert.match(html, /class="hub-advanced-notice"[\s\S]*data-action="enable-advanced-mode"/);
});

test('Dashboard Advanced Mode — service dashboard helpers default to advanced-only and Browser engine controls are gated', () => {
  const telemetryHtml = renderTelemetrySection({
    sectionId: 'sec-test-telemetry',
    totalRequests: 10,
    sampleCount: 10,
    p50Ms: 5,
    p95Ms: 12,
    metrics: [{ label: 'Calls', value: 10 }],
  });
  assert.match(telemetryHtml, /id="sec-test-telemetry" class="card section" data-advanced-only="true"/);

  const telemetryOptOut = renderTelemetrySection({
    sectionId: 'sec-test-telemetry',
    totalRequests: 10,
    sampleCount: 10,
    p50Ms: 5,
    p95Ms: 12,
    metrics: [{ label: 'Calls', value: 10 }],
    advancedOnly: false,
  });
  assert.doesNotMatch(telemetryOptOut, /data-advanced-only="true"/);

  const auditHtml = renderAuditSection({
    serviceId: 'folder',
    sectionId: 'sec-folder-audit',
    auditEntries: [],
  });
  assert.match(auditHtml, /id="sec-folder-audit" class="card section" data-advanced-only="true"/);

  const extraHtml = renderExtraToolsCardHtml([{ name: 'folder_agent_task', category: 'agent', active: true }]);
  assert.match(extraHtml, /<div class="card overview-card" data-advanced-only="true">/);

  const togglesHtml = renderToolTogglesHtml([{ name: 'folder_read', category: 'read' }], [], false);
  assert.match(togglesHtml, /<div class="mt-12" data-advanced-only="true">/);

  const agentHtml = renderTaskAgentSectionHtml({
    serviceId: 'folder',
    enabledLabel: 'Enable Task Agent',
    enabledDesc: 'Delegate multi-step tasks to local or cloud AI.',
  });
  assert.match(agentHtml, /id="sec-folder-agent" class="card section" data-advanced-only="true"/);

  const browserHtml = renderDashboardHtml([{ id: 'browser', label: 'Browser', href: '/browser' }], {
    advancedMode: false,
  });
  assert.match(browserHtml, /data-section-id="sec-browser-engine-controls" data-advanced-only="true"/);
});

test('Dashboard Advanced Mode — command palette exposes Toggle Advanced Mode and Hub deep links', () => {
  const script = getCommandPaletteClientScript();
  assert.ok(script.includes('Enable Advanced Mode'));
  assert.ok(script.includes('Switch to Simple Mode'));
  assert.ok(script.includes('Developer Hub — API Reference'));
  assert.ok(script.includes('Developer Hub — Tool Playground'));
  assert.ok(script.includes('lmcpSetAdvancedMode'));
});
