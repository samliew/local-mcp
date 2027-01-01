// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { renderAgentsDashboardView } from '../../src/local-agents/dashboard-view.js';
import { renderBrowserDashboardView } from '../../src/local-browser/dashboard-view.js';
import { renderConnectorDashboardView } from '../../src/local-connector/dashboard-view.js';
import { renderDownloadDashboardView } from '../../src/local-download/dashboard-view.js';
import { renderDashboardShell } from '../../src/shared/dashboard-shell.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

describe('Dashboard UI/UX/Accessibility audit regression checks', () => {
  it('sets aria-label on #lmcp-advanced-toggle for mobile screen readers', () => {
    const html = renderDashboardShell({
      title: 'Local MCP',
      activeId: 'shared',
      navItems: [],
      bodyHtml: '<p>ok</p>',
    });
    assert.match(html, /id="lmcp-advanced-toggle"[^>]*aria-label="Toggle Advanced Mode"/);
  });

  it('defines high-contrast --control-border and mobile chip wrapping in common.scss', () => {
    const scss = fs.readFileSync(path.join(ROOT, 'src/shared/css/common.scss'), 'utf8');
    assert.match(scss, /--control-border:\s*#5b6f91;/);
    assert.match(scss, /table td \.chip-wrap[\s\S]*@media \(max-width: 640px\)\s*\{\s*flex-wrap:\s*wrap;/);
    assert.match(scss, /a\.skip-link\s*\{\s*min-height:\s*44px;/);
  });

  it('renders Local Agents timestamps, topbar reopen button, .grid.mb-0 overview, and Security section cleanly', () => {
    const html = renderAgentsDashboardView({
      services: [{ id: 'agents', name: 'Local Agents', enabled: true, running: true, dashboardPath: '/agents' }],
      enabled: true,
      running: true,
      readOnly: true,
      globalReadOnly: false,
      setupDismissed: true,
      runs: [
        {
          run_id: 'run-1',
          profile: 'default',
          adapter: 'codex',
          status: 'completed',
          started_at: '2026-06-01T12:00:00Z',
        },
      ],
      adapters: [{ name: 'codex', available: true }],
      profiles: [{ name: 'default' }],
      tools: [],
      disabledTools: [],
      version: '4.0.0',
    });
    assert.doesNotMatch(html, /\[object Object\]/);
    assert.match(html, /data-local-ts="2026-06-01T12:00:00Z"/);
    assert.match(html, /data-setup-page="agents"/);
    assert.match(html, /id="sec-overview"[\s\S]*?<div class="grid mb-0">/);
    assert.match(html, /id="sec-agents-security"/);
    assert.match(html, /<label class="toggle-row" for="agents-allow-mount-profiles">/);
    assert.match(html, /id="toolset-profile-agents"[^>]*disabled/);
    assert.ok(html.indexOf('id="sec-setup"') < html.indexOf('id="sec-overview"'));
  });

  it('avoids nested <label> elements in Local Connector reliability switches', () => {
    const html = renderConnectorDashboardView({
      services: [],
      connections: [],
      credentials: [],
      presets: [],
      mcpServers: [],
      webhooks: [],
      tools: [],
      disabledTools: [],
      audit: [],
    });
    assert.doesNotMatch(html, /<label[^>]*>\s*<label[^>]*>/);
    assert.match(html, /<label class="toggle-row" for="conn-cache-enabled">/);
    assert.match(html, /<label class="toggle-row" for="conn-cb-enabled">/);
  });

  it('sets explicit for="dl-add-later" on Local Download Queue Later toggle', () => {
    const html = renderDownloadDashboardView({
      services: [],
      readOnly: false,
      downloads: [],
      disabledTools: [],
      audit: [],
    });
    assert.match(html, /<label class="inline-toggle" for="dl-add-later">/);
  });

  it('renders browser-profile-bar directly via dashboard-ui without string replacement', () => {
    const html = renderBrowserDashboardView([], {
      settings: { readOnlyMode: false, services: { browser: { toolsetProfile: 'compact' } } },
    });
    assert.match(html, /class="browser-profile-bar"/);
    assert.match(html, /id="toolset-profile-browser"/);
  });

  it('toggles .show (not .hidden) on #global-paused-banner and preserves prevDisabled on shared client', () => {
    const client = fs.readFileSync(path.join(ROOT, 'src/shared/client/shared-dashboard-client.js'), 'utf8');
    assert.match(client, /pausedBanner\.classList\.toggle\('show', paused\)/);
    assert.doesNotMatch(client, /pausedBanner\.classList\.toggle\('hidden'/);
    assert.match(client, /Encrypted backup restored'\);\s*await refreshSharedView\(\);/);
  });
});
