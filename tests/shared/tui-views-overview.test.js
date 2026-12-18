// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import stripAnsi from 'strip-ansi';
import { renderOverviewView } from '../../src/shared/tui/views/overview.js';

test('renderOverviewView: null status renders waiting placeholder', () => {
  const lines = renderOverviewView(null);
  assert.match(stripAnsi(lines[0]), /Waiting for status snapshot\.\.\./);
});

test('renderOverviewView: renders services, read-only, paused, meshcentral, and mdm states', () => {
  const status = {
    settings: { readOnlyMode: true },
    proxy: { paused: false },
    services: [
      {
        id: 'browser',
        name: 'Browser',
        state: 'running',
        totalRequests: 12,
        activeSessions: 2,
        routePrefix: '/browser',
      },
      { id: 'folder', name: 'Folder', enabled: false, state: 'stopped' },
      {
        id: 'desktop',
        name: 'Desktop',
        state: 'not_installed',
        details: {
          meshcentral: { enabled: true, state: 'running', port: 4430, agentOnline: true },
        },
      },
      {
        id: 'download',
        name: 'Download',
        state: 'crashed',
        details: {
          mdm: { enabled: true, state: 'running', version: '1.2.3', ipcPort: 4555 },
        },
      },
    ],
  };

  const text = stripAnsi(renderOverviewView(status, { pendingApprovalsCount: 3, width: 120 }).join('\n'));
  assert.match(text, /Services \(4\)/);
  assert.match(text, /Browser\s+\/browser\s+READ-ONLY\s+reqs=12\s+sessions=2/);
  assert.match(text, /Folder\s+\/folder\s+DISABLED/);
  assert.match(text, /Desktop\s+\/desktop\s+NOT INSTALLED/);
  assert.match(text, /Download\s+\/download\s+CRASHED/);
  assert.match(text, /Pending Approvals: 3 waiting/);
  assert.match(text, /Global Read-Only : ON/);
  assert.match(text, /MeshCentral\s+: RUNNING\s+:4430\s+agent=online/);
  assert.match(text, /MDM Sidecar\s+: RUNNING v1\.2\.3\s+127\.0\.0\.1:4555/);
});

test('renderOverviewView: paused proxy overrides enabled service state', () => {
  const status = {
    settings: { readOnlyMode: false },
    proxy: { paused: true },
    services: [{ id: 'browser', name: 'Browser', state: 'running' }],
  };
  const text = stripAnsi(renderOverviewView(status).join('\n'));
  assert.match(text, /PAUSED/);
  assert.match(text, /Global Read-Only : OFF/);
  assert.match(text, /Pending Approvals: 0/);
});
