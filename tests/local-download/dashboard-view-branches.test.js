// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderDownloadDashboardView } from '../../src/local-download/dashboard-view.js';

/**
 * Minimal service health entry for the download dashboard view.
 *
 * @param {Record<string, unknown>} [overrides]
 * @returns {import('../../src/shared/service-plugin.js').ServiceHealthStatus}
 */
function makeSvc(overrides = {}) {
  return /** @type {import('../../src/shared/service-plugin.js').ServiceHealthStatus} */ ({
    id: 'download',
    name: 'Local Download',
    enabled: true,
    state: 'running',
    toolCount: 19,
    ...overrides,
  });
}

/**
 * Minimal MDM snapshot helper for SSR branch tests.
 *
 * @param {Record<string, unknown>} overrides
 * @returns {import('../../src/local-download/mdm-manager.js').MdmSnapshot}
 */
function makeMdm(overrides) {
  return /** @type {import('../../src/local-download/mdm-manager.js').MdmSnapshot} */ ({
    enabled: true,
    installed: true,
    state: 'running',
    version: null,
    appBin: null,
    cliBin: null,
    pid: null,
    lastError: null,
    ...overrides,
  });
}

describe('LocalDownload dashboard-view branch coverage', () => {
  it('renders empty states for running, not_installed, stopped, and disabled MDM states', () => {
    const runningHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'running', version: '2.0.0' }),
    });
    assert.ok(runningHtml.includes('No downloads yet.'));
    assert.ok(runningHtml.includes('v2.0.0'));

    const notInstalledHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: false, state: 'not_installed' }),
    });
    assert.ok(notInstalledHtml.includes('Downloader Plugin is not installed.'));
    assert.ok(notInstalledHtml.includes('Install Downloader Plugin'));

    const stoppedHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'stopped' }),
    });
    assert.ok(stoppedHtml.includes('Downloader Plugin is not running.'));

    const disabledHtml = renderDownloadDashboardView({
      services: [makeSvc({ enabled: false, state: 'stopped' })],
      readOnly: true,
      globalReadOnly: true,
      proxy: { paused: true },
      downloadSettings: { enabled: false },
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'crashed' }),
    });
    assert.ok(disabledHtml.includes('DISABLED'));
    assert.ok(disabledHtml.includes('STOPPED'));

    const startingHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'starting' }),
    });
    assert.ok(startingHtml.includes('STARTING'));

    const crashedHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [],
      mdm: makeMdm({ installed: true, state: 'crashed', lastError: 'boom' }),
    });
    assert.ok(crashedHtml.includes('CRASHED'));
  });

  it('renders populated download rows across all statuses, byte units, and read-only toggles', () => {
    const html = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: false,
      downloads: [
        {
          id: 1,
          name: 'tiny.txt',
          status: 'Complete',
          size: 0,
          downloaded: 512,
          speed: 0,
          category: 'Docs',
          queue: 'main',
        },
        {
          id: 2,
          name: 'photo.jpg',
          status: 'Downloading',
          size: 2048 * 1024,
          downloaded: 1024 * 1024,
          speed: 512 * 1024,
          category: '',
          queue: '',
        },
        {
          id: 3,
          name: 'iso.img',
          status: 'Error',
          size: 2 * 1024 * 1024 * 1024,
          downloaded: 1024,
          speed: 0,
          error: 'Connection reset by peer',
        },
        {
          id: 4,
          url: 'https://example.com/queued.zip',
          status: 'Queued',
          size: -1,
          downloaded: null,
          speed: 2048,
        },
        {
          id: 5,
          status: 'Paused',
          size: 100,
          downloaded: 50,
          speed: 0,
        },
      ],
      speed: 512 * 1024,
      freeDiskBytes: 20 * 1024 * 1024 * 1024,
      queues: ['main', 'night'],
      categories: ['General', 'Video'],
      mdmLogs: [
        { timestamp: '2026-12-22T01:00:00Z', stream: 'stdout', text: 'Started ok' },
        { timestamp: '2026-12-22T01:00:01Z', stream: 'stderr', text: 'Minor warning' },
      ],
      mdm: makeMdm({ installed: true, state: 'running', version: '2.1.0' }),
      telemetry: { totalRequests: 5, downloadsAdded: 2, downloadsPaused: 1 },
    });

    assert.ok(html.includes('tiny.txt'));
    assert.ok(html.includes('100%'));
    assert.ok(html.includes('512 B'));
    assert.ok(html.includes('1.0 MB'));
    assert.ok(html.includes('2.00 GB'));
    assert.ok(html.includes('1 KB'));
    assert.ok(html.includes('Connection reset by peer'));
    assert.ok(html.includes('Download #5'));
    assert.ok(html.includes('pill ok'));
    assert.ok(html.includes('pill info'));
    assert.ok(html.includes('pill err'));
    assert.ok(html.includes('pill warn'));
    assert.ok(html.includes('Pause'));
    assert.ok(html.includes('Resume'));

    const roHtml = renderDownloadDashboardView({
      services: [makeSvc()],
      readOnly: true,
      downloads: [
        { id: 10, name: 'locked.bin', status: 'Paused', size: 100, downloaded: 10, speed: 0 },
        { id: 11, name: 'active.bin', status: 'Downloading', size: 100, downloaded: 50, speed: 10 },
      ],
      mdm: makeMdm({ installed: true, state: 'running' }),
    });
    assert.ok(roHtml.includes('disabled'));
  });
});
