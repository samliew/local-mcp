// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
import { startAutoRefresh } from '../../src/shared/mcp-app-shell.js';
import { renderDashboardShell } from '../../src/shared/dashboard-shell.js';
import {
  renderServiceClientScript,
  renderTelemetrySparklineHtml,
  renderToolsetProfileControlHtml,
} from '../../src/shared/service-dashboard-helpers.js';
import { createDomHarness, expandDashboardClientBundles, SERVICE_DASHBOARD_CLIENT_JS } from '../helpers/dom-harness.js';
import { renderBrowserDashboardView } from '../../src/local-browser/dashboard-view.js';

test('Phase 12: startAutoRefresh guards overlapping calls and stops cleanly', async () => {
  let count = 0;
  let release = () => {};
  const handle = startAutoRefresh(async () => {
    count += 1;
    await new Promise((r) => {
      release = () => r(undefined);
    });
  }, 60_000);

  const p1 = handle.trigger();
  const p2 = handle.trigger(); // skipped because inFlight === true
  assert.equal(count, 1);
  release();
  await Promise.all([p1, p2]);
  handle.stop();
  await handle.trigger(); // skipped because stopped === true
  assert.equal(count, 1);
});

test('Phase 12: toolsetProfile selector, telemetry sparklines, and dedicated local-browser view render safely', () => {
  const ctrl = renderToolsetProfileControlHtml({
    serviceId: 'browser',
    currentProfile: 'compact',
    disabled: false,
  });
  assert.ok(ctrl.includes('data-toolset-profile-service="browser"'));
  assert.ok(ctrl.includes('role="status"'));
  assert.ok(!ctrl.includes('style="min-height:44px"'), 'touch target height should be styled in common.scss');
  assert.ok(ctrl.includes('value="compact" selected'));

  const spark = renderTelemetrySparklineHtml({
    id: 'db-query-latency',
    title: 'Query Latency',
    unit: ' ms',
    values: [12, 18, 9],
  });
  assert.ok(spark.includes('data-sparkline-id="db-query-latency"'));
  assert.ok(spark.includes('9 ms'));

  const html = renderBrowserDashboardView([{ id: 'browser', href: '/browser', label: 'Browser' }], {
    paused: false,
    settings: { readOnlyMode: false, services: { browser: { toolsetProfile: 'full' } } },
    serviceStatus: 'RUNNING',
    serviceEnabled: true,
    hasIssue: false,
  });
  assert.ok(html.includes('data-browser-dedicated-view="true"'));
  assert.ok(html.includes('data-toolset-profile-service="browser"'));
});

test('Phase 4 parity: all 10 service dashboard views wire renderToolsetProfileControlHtml', async () => {
  const serviceFiles = [
    'src/shared/dashboard-ui.js',
    'src/local-folder/dashboard-view.js',
    'src/local-agents/dashboard-view.js',
    'src/local-terminal/dashboard-view.js',
    'src/local-desktop/dashboard-view.js',
    'src/local-download/dashboard-view.js',
    'src/local-connector/dashboard-view.js',
    'src/local-db/dashboard-view.js',
    'src/local-automation/dashboard-view.js',
    'src/local-ssh/dashboard-view.js',
  ];
  for (const fp of serviceFiles) {
    const src = await fs.readFile(path.join(ROOT, fp), 'utf8');
    assert.ok(src.includes('renderToolsetProfileControlHtml'), `${fp} should render toolsetProfile control`);
  }
});

test('Phase 5 a11y: empty telemetry sparkline omits role="img" and aria-hidden', () => {
  const empty = renderTelemetrySparklineHtml({ id: 'empty-test', title: 'Latency', unit: ' ms', values: [] });
  assert.ok(!empty.includes('role="img"'), 'empty sparkline should omit role="img"');
  assert.ok(
    !empty.includes('aria-hidden="true"'),
    'empty sparkline should leave fallback text visible to screen readers'
  );

  const populated = renderTelemetrySparklineHtml({
    id: 'pop-test',
    title: 'Latency',
    unit: ' ms',
    values: [12, 24, 18],
  });
  assert.ok(populated.includes('role="img"'), 'populated sparkline should include role="img"');
  assert.ok(populated.includes('aria-label="Latency sparkline (18 ms)"'));
});

test('all 9 service dashboard views wire renderTelemetrySparklineHtml', async () => {
  const serviceFiles = [
    'src/shared/dashboard-ui.js',
    'src/local-folder/dashboard-view.js',
    'src/local-terminal/dashboard-view.js',
    'src/local-desktop/dashboard-view.js',
    'src/local-download/dashboard-view.js',
    'src/local-connector/dashboard-view.js',
    'src/local-db/dashboard-view.js',
    'src/local-automation/dashboard-view.js',
    'src/local-ssh/dashboard-view.js',
  ];
  for (const fp of serviceFiles) {
    const src = await fs.readFile(path.join(ROOT, fp), 'utf8');
    assert.ok(src.includes('renderTelemetrySparklineHtml'), `${fp} should render telemetry sparkline`);
  }
});

test('window.lmcpWithButtonLock preserves prevDisabled on success and error, and lmcpGetJson handles 200 and errors', async () => {
  const shellHtml = expandDashboardClientBundles(
    renderDashboardShell({
      title: 'Test',
      activeId: 'shared',
      navItems: [],
      bodyHtml: '<main></main>',
    })
  );
  const lockMatch = shellHtml.match(/window\.lmcpWithButtonLock = async function \(btn, asyncFn\) \{[\s\S]*?\n {2}\};/);
  const getMatch = shellHtml.match(/window\.lmcpGetJson = async function \(url, timeoutMsOrOpts\) \{[\s\S]*?\n {2}\};/);
  assert.ok(lockMatch, 'window.lmcpWithButtonLock must be defined in dashboard-shell');
  assert.ok(getMatch, 'window.lmcpGetJson must be defined in dashboard-shell');

  /** @type {any} */
  const win = {};
  let nextResp = { ok: true, status: 200, text: async () => '{"ok":true,"count":7}' };
  vm.runInNewContext(`${lockMatch[0]}\n${getMatch[0]}`, {
    window: win,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    fetch: async () => nextResp,
  });

  // 1. Enabled button -> disabled in-flight -> restored to false on success
  const enabledBtn = { disabled: false };
  let observedDuring = false;
  const result = await win.lmcpWithButtonLock(enabledBtn, async () => {
    observedDuring = enabledBtn.disabled;
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(observedDuring, true);
  assert.equal(enabledBtn.disabled, false);

  // 2. Previously disabled button -> stays disabled even after rejection
  const lockedBtn = { disabled: true };
  await assert.rejects(
    win.lmcpWithButtonLock(lockedBtn, async () => {
      throw new Error('boom');
    }),
    /boom/
  );
  assert.equal(lockedBtn.disabled, true);

  // 3. lmcpGetJson 200 and non-OK structured error
  assert.deepEqual(JSON.parse(JSON.stringify(await win.lmcpGetJson('/api/test'))), { ok: true, count: 7 });
  nextResp = { ok: false, status: 503, text: async () => '{"error":"Service unavailable"}' };
  await assert.rejects(win.lmcpGetJson('/api/test'), (/** @type {any} */ err) => {
    assert.equal(err.status, 503);
    assert.equal(err.message, 'Service unavailable');
    return true;
  });
});

test('window.lmcpInitSparklines renders SVG polyline fallback without uPlot and empty-state text cleanly', () => {
  const harness = createDomHarness({ pathname: '/folder' });
  const El = harness.FakeHTMLElement;
  const populatedCanvas = new El({ tagName: 'div', classes: ['telemetry-sparkline-canvas'] });
  const populatedCard = new El({ tagName: 'div', classes: ['telemetry-sparkline-card'] });
  populatedCard.setAttribute('data-sparkline-id', 'test-latency');
  populatedCard.setAttribute('data-sparkline-values', '[10,25,15,40]');
  populatedCard.setAttribute('data-sparkline-unit', ' ms');
  populatedCard.setQuerySelector('.telemetry-sparkline-canvas', populatedCanvas);

  const emptyCanvas = new El({ tagName: 'div', classes: ['telemetry-sparkline-canvas'] });
  const emptyCard = new El({ tagName: 'div', classes: ['telemetry-sparkline-card'] });
  emptyCard.setAttribute('data-sparkline-id', 'test-empty');
  emptyCard.setAttribute('data-sparkline-values', '[]');
  emptyCard.setAttribute('data-sparkline-unit', ' ms');
  emptyCard.setQuerySelector('.telemetry-sparkline-canvas', emptyCanvas);

  harness.document.body.setQuerySelectorAll('.telemetry-sparkline-card[data-sparkline-id]', [populatedCard, emptyCard]);

  const rawScript = renderServiceClientScript({
    serviceId: 'folder',
    serviceLabel: 'Local Folder',
    snippetServerName: 'local-folder',
    settingsEndpoint: '/api/folder/settings',
    localUrl: 'http://127.0.0.1:8932/mcp',
    disabledTools: [],
    auditEntries: [],
    refreshSectionIds: [],
  });
  const script = rawScript.replace(/^\s*<script[^>]*>/i, '').replace(/<\/script>\s*$/i, '');
  vm.runInNewContext(SERVICE_DASHBOARD_CLIENT_JS + '\n' + script, harness.context);

  assert.equal(typeof (/** @type {any} */ (harness.window).lmcpInitSparklines), 'function');
  assert.ok(populatedCanvas.innerHTML.includes('<svg'), 'populated sparkline should render SVG fallback');
  assert.ok(populatedCanvas.innerHTML.includes('<polyline'), 'populated sparkline should include polyline points');
  assert.ok(emptyCanvas.innerHTML.includes('No data yet'), 'empty sparkline should render fallback text');
  assert.equal(emptyCanvas.getAttribute('aria-hidden'), null);
});

test('UI-C2 & UI-H11: renderToolTogglesHtml supports idPrefix, sparklines default to advanced-only, and shell loads uPlot once', async () => {
  const { renderToolTogglesHtml } = await import('../../src/shared/service-dashboard-helpers.js');
  const html = renderToolTogglesHtml(
    [{ name: 'desktop_click', category: 'write', description: 'Click' }],
    [],
    false,
    [],
    [{ key: 'write', label: 'Write' }],
    { idPrefix: 'desktop-remote-' }
  );
  assert.ok(html.includes('id="desktop-remote-tool-group-toggle-write"'));
  assert.ok(html.includes('for="desktop-remote-tool-group-toggle-write"'));
  assert.ok(html.includes('id="desktop-remote-tool-toggle-desktop_click"'));
  assert.ok(html.includes('for="desktop-remote-tool-toggle-desktop_click"'));

  const advSpark = renderTelemetrySparklineHtml({ id: 'adv', title: 'Latency', values: [1, 2] });
  assert.ok(advSpark.includes('data-advanced-only="true"'));
  const alwaysSpark = renderTelemetrySparklineHtml({
    id: 'all',
    title: 'Latency',
    values: [1, 2],
    advancedOnly: false,
  });
  assert.ok(!alwaysSpark.includes('data-advanced-only="true"'));

  const shellHtml = renderDashboardShell({
    title: 'Test',
    activeId: 'folder',
    navItems: [],
    bodyHtml: '<main></main>',
  });
  assert.ok(shellHtml.includes('/assets/uplot.css'));
  assert.ok(shellHtml.includes('/assets/uplot.bundle.js'));
  assert.ok(
    shellHtml.indexOf('/assets/uplot.bundle.js') < shellHtml.indexOf('/assets/service-dashboard.bundle.js'),
    'uplot.bundle.js must load before service-dashboard.bundle.js'
  );
  const sharedViewSrc = await fs.readFile(path.join(ROOT, 'src/shared/shared-dashboard-view.js'), 'utf8');
  assert.ok(!sharedViewSrc.includes('/assets/uplot.bundle.js'), 'shared view should not double-load uplot.bundle.js');
});
