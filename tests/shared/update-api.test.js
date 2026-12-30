// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { parseConfig } from '../../src/shared/config.js';
import { renderDeveloperHubView } from '../../src/shared/dashboard-hub.js';
import { renderDashboardFooterHtml, renderDashboardShell } from '../../src/shared/dashboard-shell.js';
import { PACKAGE_VERSION } from '../../src/shared/version.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { expandDashboardClientBundles } from '../helpers/dom-harness.js';

/**
 * Issues an HTTP request to the local dashboard server.
 *
 * @param {number} port
 * @param {string} method
 * @param {string} reqPath
 * @param {{ body?: unknown, headers?: Record<string, string> }} [opts]
 * @returns {Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function request(port, method, reqPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : null;
    /** @type {Record<string, string>} */
    const headers = {
      host: `127.0.0.1:${port}`,
      ...(method === 'POST' ? { 'sec-fetch-site': 'same-origin' } : {}),
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
      ...(opts.headers ?? {}),
    };
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Update API (/api/update/*), CLI flags, Developer Hub System tab, and Global Banner/Footer', () => {
  /** @type {DashboardServer} */
  let dashboard;
  let port = 0;
  let nextApplyResult =
    /** @type {{ ok: boolean, statusCode?: number, reason?: string, error?: string, targetVersion?: string, installMethod?: string }} */ ({
      ok: true,
      targetVersion: '2.2.0',
      installMethod: 'git',
    });
  let dismissedVersion = /** @type {string | null} */ (null);

  before(async () => {
    const auditLog = new AuditLog(20);
    dashboard = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog,
      controller: {
        getStatusSnapshot: async () => ({
          proxy: { paused: false, running: true, port: 8932 },
          settings: { readOnlyMode: true },
        }),
        setPaused: async () => ({}),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({ secret: null }),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
        getUpdateStatus: () => ({
          currentVersion: '2.1.0',
          latestVersion: '2.2.0',
          updateAvailable: true,
          release: {
            version: '2.2.0',
            tagName: 'v2.2.0',
            releaseUrl: 'https://github.com/samliew/local-mcp/releases/tag/v2.2.0',
            publishedAt: '2026-12-20T00:00:00Z',
            releaseNotes: '## What is New\n- Added Startup Update Check',
            releaseNotesTruncated: false,
            tarballUrl: 'https://api.github.com/repos/samliew/local-mcp/tarball/v2.2.0',
            integrity: null,
            source: 'github',
          },
          checkedAt: '2026-12-24T00:00:00Z',
          fromCache: false,
          error: null,
          installMethod: 'git',
          checking: false,
          updating: false,
          updateCheckEnabled: true,
          autoUpdateEnabled: false,
          dismissedUpdateVersion: dismissedVersion,
          lastError: null,
        }),
        checkForUpdates: async () => ({
          currentVersion: '2.1.0',
          latestVersion: '2.2.0',
          updateAvailable: true,
          release: {
            version: '2.2.0',
            releaseUrl: 'https://github.com/samliew/local-mcp/releases/tag/v2.2.0',
            releaseNotes: '## Fresh Notes',
          },
          fromCache: false,
        }),
        dismissUpdate: async (ver) => {
          dismissedVersion = ver ?? '2.2.0';
          return { dismissedUpdateVersion: dismissedVersion };
        },
        requestUpdate: async () => nextApplyResult,
        getUpdateLogTail: async (lines) => ({
          exists: true,
          lines: [`[log] requested=${lines}`],
          text: `[log] requested=${lines}`,
          logPath: '/tmp/update.log',
        }),
      },
    });
    port = await dashboard.start();
  });

  after(async () => {
    await dashboard.stop();
  });

  it('parses update CLI subcommand and --no-update-check / LOCAL_MCP_NO_UPDATE_CHECK=1', () => {
    const cfg1 = parseConfig(['update', '--target-version', '2.2.0', '--force-clean'], {});
    assert.equal(cfg1.command, 'update');
    assert.equal(cfg1.updateTargetVersion, '2.2.0');
    assert.equal(cfg1.updateForceClean, true);

    const cfg2 = parseConfig(['start', '--no-update-check'], {});
    assert.equal(cfg2.updateCheckEnabled, false);

    const cfg3 = parseConfig(['start'], { LOCAL_MCP_NO_UPDATE_CHECK: '1' });
    assert.equal(cfg3.updateCheckEnabled, false);
  });

  it('serves GET /api/update/status, GET /api/update/log, POST /api/update/check, and POST /api/update/dismiss', async () => {
    const statusRes = await request(port, 'GET', '/api/update/status');
    assert.equal(statusRes.statusCode, 200);
    const statusJson = JSON.parse(statusRes.body);
    assert.equal(statusJson.updateAvailable, true);
    assert.equal(statusJson.latestVersion, '2.2.0');
    assert.match(statusJson.releaseNotesHtml, /Added Startup Update Check/);

    const logRes = await request(port, 'GET', '/api/update/log?lines=42');
    assert.equal(logRes.statusCode, 200);
    assert.equal(JSON.parse(logRes.body).text, '[log] requested=42');

    const checkRes = await request(port, 'POST', '/api/update/check', { body: {} });
    assert.equal(checkRes.statusCode, 200);
    assert.match(JSON.parse(checkRes.body).releaseNotesHtml, /Fresh Notes/);

    const dismissRes = await request(port, 'POST', '/api/update/dismiss', { body: { version: '2.2.0' } });
    assert.equal(dismissRes.statusCode, 200);
    assert.equal(JSON.parse(dismissRes.body).dismissedUpdateVersion, '2.2.0');
  });

  it('allows POST /api/update/apply on loopback even in Read-Only Mode, and returns 409 on pre-flight failure', async () => {
    nextApplyResult = { ok: true, targetVersion: '2.2.0', installMethod: 'git' };
    const okRes = await request(port, 'POST', '/api/update/apply', { body: {} });
    assert.equal(okRes.statusCode, 200);
    assert.equal(JSON.parse(okRes.body).ok, true);

    nextApplyResult = { ok: false, statusCode: 409, reason: 'dirty_git', error: 'Working tree is dirty' };
    const conflictRes = await request(port, 'POST', '/api/update/apply', { body: {} });
    assert.equal(conflictRes.statusCode, 409);
    assert.equal(JSON.parse(conflictRes.body).reason, 'dirty_git');
  });

  it('renders Developer Hub 4th System tab (/hub?tab=system), global update banner, and clickable version footer', async () => {
    const hubRes = await request(port, 'GET', '/hub?tab=system');
    assert.equal(hubRes.statusCode, 200);
    assert.ok(hubRes.body.includes('id="hub-tab-system"'));
    assert.ok(hubRes.body.includes('id="hub-panel-system"\n      class="hub-panel"'));
    assert.ok(hubRes.body.includes('id="hub-copy-sysinfo"'));
    assert.ok(hubRes.body.includes('id="hub-updates-card"'));
    assert.ok(hubRes.body.includes('id="toggle-update-check-enabled"'));
    assert.ok(hubRes.body.includes('id="toggle-auto-update-enabled"'));
    assert.ok(hubRes.body.includes('id="hub-release-notes-card"'));
    assert.ok(hubRes.body.includes('id="hub-update-log-card"'));
    assert.ok(hubRes.body.includes('id="global-update-banner"'));
    assert.ok(hubRes.body.includes('class="dashboard-footer"'));
    assert.ok(hubRes.body.includes('href="/hub?tab=system"'));

    // Verify every inline <script> parses cleanly
    const scripts = Array.from(hubRes.body.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
    assert.ok(scripts.length >= 4);
    for (const code of scripts) {
      assert.doesNotThrow(() => new Function(code));
    }
  });

  it('enforces UI consistency, XSS-safe banner escaping, loopback lock, and Command Palette update actions', async () => {
    const hubRes = await request(port, 'GET', '/hub?tab=system');
    assert.equal(hubRes.statusCode, 200);

    // 1. Standard switch toggles, localised timestamp, no duplicate GitHub link
    assert.match(
      hubRes.body,
      /<span class="switch">[\s\S]*?id="toggle-update-check-enabled"[\s\S]*?<span class="slider"><\/span>/
    );
    assert.match(
      hubRes.body,
      /<span class="switch">[\s\S]*?id="toggle-auto-update-enabled"[\s\S]*?<span class="slider"><\/span>/
    );
    assert.match(hubRes.body, /id="hub-update-checked"[^>]*data-local-ts=/);
    assert.ok(!hubRes.body.includes('id="link-hub-release-notes"'));
    assert.ok(hubRes.body.includes('id="hub-tab-system-dot"'));

    // 2. Shell update banner uses window.escapeHtml (never undefined esc()), banner-row, and https URL check
    assert.ok(!hubRes.body.includes('esc(updateStatus'));
    assert.ok(!hubRes.body.includes('esc(msg)'));
    assert.ok(!hubRes.body.includes('banner-card-head'));
    const expandedHub = expandDashboardClientBundles(hubRes.body);
    assert.ok(expandedHub.includes('window.escapeHtml(updateStatus.latestVersion)'));
    assert.ok(expandedHub.includes('nav-status-wrap'));

    // 3. Command Palette includes System & Software Updates and Check for Updates
    assert.ok(expandedHub.includes("id: 'nav-hub-system'"));
    assert.ok(expandedHub.includes("id: 'op-check-updates'"));

    // 4. Non-loopback (LAN) renders disabled Apply Update button with data-loopback-locked="true"
    const lanHtml = renderDeveloperHubView({
      services: [],
      tools: [],
      activeTab: 'system',
      readme: { html: '', headings: [] },
      runtime: {
        version: '2.1.0',
        nodeVersion: process.version,
        osPlatform: process.platform,
        osArch: process.arch,
        dashboardPort: 3847,
        gatewayPort: 3848,
        enabledServices: [],
        totalServices: 0,
      },
      update: {
        currentVersion: '2.1.0',
        latestVersion: '2.2.0',
        updateAvailable: true,
        release: { releaseUrl: 'javascript:alert(1)' },
      },
      isSameMachine: false,
    });
    assert.ok(lanHtml.includes('data-loopback-locked="true"'));
    assert.ok(!lanHtml.includes('javascript:alert(1)'));
  });

  it('renders shared reusable dashboard footer with dynamic package version', () => {
    const defaultFooter = renderDashboardFooterHtml();
    assert.ok(defaultFooter.includes('class="dashboard-footer"'));
    assert.ok(defaultFooter.includes(`Local MCP v${PACKAGE_VERSION}`));
    assert.ok(defaultFooter.includes('href="/hub?tab=system"'));

    const customFooter = renderDashboardFooterHtml({ version: '9.9.9-<tag>' });
    assert.ok(customFooter.includes('Local MCP v9.9.9-&lt;tag&gt;'));

    const shellHtml = renderDashboardShell({
      title: 'Test Page',
      activeId: 'shared',
      navItems: [{ id: 'shared', label: 'Shared', href: '/' }],
      bodyHtml: '<section>ok</section>',
    });
    assert.ok(shellHtml.includes(defaultFooter));
  });
});
