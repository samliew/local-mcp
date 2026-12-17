// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import stripAnsi from 'strip-ansi';
import { parseConfig } from '../../src/shared/config.js';
import { maskTunnelUrl, renderTopBar } from '../../src/shared/tui/ansi.js';
import { renderApprovalsView } from '../../src/shared/tui/views/approvals.js';
import { renderLogsView } from '../../src/shared/tui/views/logs.js';
import { renderOverviewView } from '../../src/shared/tui/views/overview.js';
import { renderReviewView } from '../../src/shared/tui/views/review.js';

test('TUI views: strip-ansi plain text assertions for top bar, overview, approvals, review, and logs', () => {
  const masked = maskTunnelUrl('https://secret-sub.trycloudflare.com', false);
  assert.equal(masked.includes('secret-sub'), false);
  assert.equal(maskTunnelUrl('https://secret-sub.trycloudflare.com', true), 'https://secret-sub.trycloudflare.com');

  const topPlain = stripAnsi(
    renderTopBar({
      activeTab: 'overview',
      tunnel: {
        provider: 'cloudflare-quick',
        active: true,
        publicBaseUrl: 'https://secret-sub.trycloudflare.com',
        details: { health: { state: 'HEALTHY' } },
      },
      proxy: { paused: false },
      pendingApprovalsCount: 2,
      urlRevealed: false,
      width: 110,
    }).join('\n')
  );
  assert.ok(topPlain.includes('local-mcp TUI'));
  assert.ok(topPlain.includes('cloudflare-quick (HEALTHY)'));
  assert.ok(topPlain.includes('[2] Approvals (2)'));
  assert.equal(topPlain.includes('secret-sub'), false);

  const overviewPlain = stripAnsi(
    renderOverviewView({
      services: [
        {
          id: 'folder',
          name: 'Local Folder',
          enabled: true,
          state: 'running',
          routePrefix: '/folder',
          totalRequests: 7,
          activeSessions: 1,
          details: { readOnly: true },
        },
      ],
      meshcentral: {
        enabled: true,
        state: 'running',
        port: 4430,
        agentEnrolled: true,
        agentOnline: true,
        lastError: null,
      },
      settings: { readOnlyMode: false },
      proxy: { paused: false },
    }).join('\n')
  );
  assert.ok(overviewPlain.includes('Local Folder'));
  assert.ok(overviewPlain.includes('READ-ONLY'));
  assert.ok(overviewPlain.includes('reqs=7'));
  assert.ok(overviewPlain.includes('MeshCentral'));
  assert.ok(overviewPlain.includes('RUNNING'));
  assert.ok(overviewPlain.includes(':4430'));
  assert.ok(overviewPlain.includes('agent=online'));

  const overviewMcDisabled = stripAnsi(
    renderOverviewView({
      services: [],
      meshcentral: { enabled: false, state: 'stopped', port: 4430 },
      settings: { readOnlyMode: false },
      proxy: { paused: false },
    }).join('\n')
  );
  assert.ok(overviewMcDisabled.includes('MeshCentral'));
  assert.ok(overviewMcDisabled.includes('DISABLED'));

  const overviewMcCrashed = stripAnsi(
    renderOverviewView({
      services: [],
      meshcentral: {
        enabled: true,
        state: 'crashed',
        port: 4430,
        agentEnrolled: false,
        agentOnline: false,
        lastError: 'Port busy',
      },
      settings: { readOnlyMode: false },
      proxy: { paused: false },
    }).join('\n')
  );
  assert.ok(overviewMcCrashed.includes('CRASHED'));
  assert.ok(overviewMcCrashed.includes('agent=not-enrolled'));
  assert.ok(overviewMcCrashed.includes('err=Port busy'));

  const now = 1_000_000;
  const approvalsPlain = stripAnsi(
    renderApprovalsView(
      [{ id: 'ap-1', toolName: 'terminal_exec', argsSummary: '{"command":"ls"}', expiresAt: now + 12_000 }],
      0,
      { nowMs: now }
    ).join('\n')
  );
  assert.ok(approvalsPlain.includes('terminal_exec'));
  assert.ok(approvalsPlain.includes('12s'));

  const reviewPlain = stripAnsi(
    renderReviewView(
      [
        {
          id: 'snap-1',
          mountName: 'app',
          relPath: 'index.js',
          tool: 'write_file',
          addedLines: 3,
          removedLines: 1,
          reverted: false,
          diff: '@@ -1,1 +1,3 @@\n-old\n+new',
        },
      ],
      0,
      true
    ).join('\n')
  );
  assert.ok(reviewPlain.includes('app/index.js'));
  assert.ok(reviewPlain.includes('+3 / -1'));
  assert.ok(reviewPlain.includes('Unified Diff'));

  const logsPlain = stripAnsi(
    renderLogsView(
      [
        {
          timestamp: '2026-12-14T10:00:00Z',
          transport: 'rest',
          toolName: 'read_file',
          statusCode: 200,
          outcome: 'allowed',
        },
        {
          timestamp: '2026-12-14T10:00:01Z',
          transport: 'rest',
          toolName: 'write_file',
          statusCode: 403,
          outcome: 'policy_blocked',
        },
      ],
      true
    ).join('\n')
  );
  assert.ok(logsPlain.includes('ERRORS ONLY'));
  assert.ok(logsPlain.includes('write_file'));
  assert.equal(logsPlain.includes('read_file'), false);
});

test('parseConfig: supports tui command, --tui, and --pick-folder', () => {
  const tmpDir = path.join(os.tmpdir(), `lmcp-tui-cfg-${Date.now()}`);
  const c1 = parseConfig(['tui', '--data-dir', tmpDir], {});
  assert.equal(c1.command, 'tui');

  const c2 = parseConfig(['start', '--tui', '--pick-folder', '--data-dir', tmpDir], {});
  assert.equal(c2.command, 'start');
  assert.equal(c2.tui, true);
  assert.equal(c2.pickFolder, true);
});

test('CLI: local-mcp tui exits cleanly with helpful message when no daemon is running', async () => {
  // Find an unused ephemeral loopback port.
  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });

  const res = spawnSync(
    process.execPath,
    ['bin/local-mcp.js', 'tui', '--dashboard-port', String(freePort), '--data-dir', os.tmpdir()],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(res.status, 1);
  assert.match(res.stderr, /not running/i);
});
