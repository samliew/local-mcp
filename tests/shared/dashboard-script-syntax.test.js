// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderAutomationDashboardView } from '../../src/local-automation/dashboard-view.js';
import { renderConnectorDashboardView } from '../../src/local-connector/dashboard-view.js';
import { renderDbDashboardView } from '../../src/local-db/dashboard-view.js';
import { renderDesktopDashboardView } from '../../src/local-desktop/dashboard-view.js';
import { renderDownloadDashboardView } from '../../src/local-download/dashboard-view.js';
import { renderFolderDashboardView } from '../../src/local-folder/dashboard-view.js';
import { renderSshDashboardHtml } from '../../src/local-ssh/dashboard-view.js';
import { renderTerminalDashboardView } from '../../src/local-terminal/dashboard-view.js';
import { renderDeveloperHubView } from '../../src/shared/dashboard-hub.js';
import { renderDashboardHtml } from '../../src/shared/dashboard-ui.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';

/**
 * Extracts all executable `<script>` blocks (ignoring `type="application/json"`)
 * and verifies each compiles cleanly via `new vm.Script(...)`.
 *
 * @param {string} label
 * @param {string} html
 */
function assertAllInlineScriptsCompile(label, html) {
  const regex = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
  let count = 0;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const attrs = match[1] || '';
    if (/type\s*=\s*["']application\/json["']/i.test(attrs)) continue;
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const code = match[2] || '';
    if (!code.trim()) continue;
    count += 1;
    assert.doesNotThrow(
      () => new vm.Script(code, { filename: `${label}.script-${count}.js` }),
      `${label} inline script #${count} must compile without SyntaxError`
    );
  }
  assert.ok(count >= 1, `${label} should emit at least one inline <script> block`);
}

describe('All dashboard views emit syntactically valid inline <script> blocks', () => {
  it('compiles inline scripts across Shared, Hub, and all 9 service dashboards', () => {
    const views = [
      [
        'shared',
        renderSharedDashboardView({
          services: [],
          tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
          linkMode: 'oauth',
          keys: [],
          pendingOAuth: [],
          oauthClients: [],
        }),
      ],
      [
        'hub',
        renderDeveloperHubView({
          services: [],
          tools: [],
          activeTab: 'docs',
          readme: { html: '<p>Docs</p>', headings: [] },
          runtime: {
            version: '1.0.0',
            nodeVersion: process.version,
            osPlatform: process.platform,
            osArch: process.arch,
            dashboardPort: 8933,
            gatewayPort: 8931,
            enabledServices: [],
            totalServices: 9,
          },
        }),
      ],
      ['browser', renderDashboardHtml()],
      [
        'folder',
        renderFolderDashboardView({
          services: [],
          mounts: [],
          presets: [],
          snapshots: [],
          audit: [],
          readOnly: false,
          shellEnabled: false,
        }),
      ],
      [
        'terminal',
        renderTerminalDashboardView({
          services: [],
          sessions: [],
          readOnly: false,
          approvalRequired: false,
          maxSessions: 5,
        }),
      ],
      [
        'desktop',
        renderDesktopDashboardView({
          services: [],
          readOnly: true,
          allowScreenCapture: true,
          allowClipboardWrite: false,
          maxImageWidth: 1280,
          imageQuality: 80,
        }),
      ],
      ['download', renderDownloadDashboardView({ services: [], readOnly: false, downloads: [] })],
      [
        'connector',
        renderConnectorDashboardView({ enabled: true, state: 'running', readOnly: false, connections: [] }),
      ],
      ['ssh', renderSshDashboardHtml({ settings: {}, status: { state: 'running', hosts: [] }, services: [] })],
      ['db', renderDbDashboardView({ settings: {}, status: { state: 'running', connections: [] }, services: [] })],
      ['automation', renderAutomationDashboardView({ settings: {}, status: { state: 'running' }, services: [] })],
    ];

    for (const [label, html] of views) {
      assertAllInlineScriptsCompile(label, html);
    }
  });

  it('compiles all built dashboard client bundles without SyntaxError', () => {
    const distDir = path.resolve(process.cwd(), 'src', 'shared', 'dist');
    const bundles = [
      'dashboard-shell.bundle.js',
      'shared-dashboard.bundle.js',
      'browser-dashboard.bundle.js',
      'service-dashboard.bundle.js',
    ];
    for (const file of bundles) {
      const code = fs.readFileSync(path.join(distDir, file), 'utf8');
      assert.ok(code.length > 0, `${file} must be non-empty`);
      assert.doesNotThrow(() => new vm.Script(code, { filename: file }), `${file} must compile without SyntaxError`);
    }
  });
});
