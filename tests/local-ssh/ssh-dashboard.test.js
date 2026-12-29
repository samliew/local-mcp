// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { renderSshDashboardHtml } from '../../src/local-ssh/dashboard-view.js';
import { VALID_SETUP_PAGE_IDS } from '../../src/shared/settings-store.js';
import { SshHostStore } from '../../src/local-ssh/host-store.js';
import { LocalSshService } from '../../src/local-ssh/service.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('Local SSH Dashboard & Service', () => {
  it('renders /ssh dashboard HTML with valid inline scripts and no native alert/confirm/prompt', () => {
    const html = renderSshDashboardHtml({
      services: [{ id: 'ssh', label: 'Local SSH', dashboardPath: '/ssh', running: true }],
      paused: false,
      settings: { allowAiCommands: false, allowAiFiles: false, disabledTools: [] },
      hosts: [
        {
          id: 'pq-vps',
          name: 'pq-vps',
          hostname: '203.0.113.10',
          port: 22,
          username: 'ubuntu',
          group: 'prod',
          tags: ['web'],
          knownHostPinned: true,
          knownHostFingerprint: 'SHA256:abc123',
          allowAiCommands: true,
          allowAiFiles: false,
          allowRemoteMcp: false,
        },
      ],
      tools: [{ name: 'ssh_list_hosts', description: 'List SSH hosts' }],
      telemetry: { totalRequests: 5, commandsExecuted: 2, sftpReads: 1, sftpWrites: 0 },
      auditEntries: [],
      dashboardSections: {},
      sharedSettings: {},
      readOnly: false,
    });

    assert.match(html, /pq-vps/);
    assert.match(html, /203\.0\.113\.10/);
    assert.match(html, /data-setup-page="ssh"/);
    assert.match(html, /id="ssh-secret-modal"/);
    assert.match(html, /ssh-secret-clear-password/);
    assert.match(html, /ssh-secret-clear-privatekey/);
    assert.match(html, /ssh-secret-clear-passphrase/);
    assert.match(html, /merge:\s*true/);
    assert.match(html, /class="col-host"/);
    assert.match(html, /class="col-badges"/);
    assert.match(html, /class="chip-wrap"/);
    assert.match(html, /class="row-actions"/);
    assert.match(html, /class="btn primary btn-sm"/);
    assert.match(html, /async function refreshSshView\(\)/);
    assert.doesNotMatch(html, /<style[\s>]/i);
    assert.doesNotMatch(html, /\bwindow\.(alert|confirm|prompt)\s*\(/);

    const roHtml = renderSshDashboardHtml({
      services: [{ id: 'ssh', label: 'Local SSH', dashboardPath: '/ssh', running: true }],
      paused: false,
      settings: { allowAiCommands: false, allowAiFiles: false, readOnly: false, disabledTools: [] },
      hosts: [],
      tools: [],
      telemetry: { totalRequests: 2, sampleCount: 2, p50Ms: 12, p95Ms: 28 },
      auditEntries: [],
      dashboardSections: {},
      sharedSettings: { readOnlyMode: true },
      globalReadOnly: true,
      readOnly: true,
    });
    assert.match(roHtml, /id="ssh-global-allow-cmd"[^>]*disabled/);
    assert.match(roHtml, /id="ssh-global-allow-files"[^>]*disabled/);
    assert.doesNotMatch(roHtml, /class="lock-hint"/);
    assert.doesNotMatch(roHtml, /Add a host below/);

    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(scripts.length >= 1, 'must include inline script');
    for (let i = 0; i < scripts.length; i += 1) {
      if (/type="application\/json"/i.test(scripts[i][0])) continue;
      assert.doesNotThrow(
        () => new vm.Script(scripts[i][1], { filename: `ssh-dashboard-script-${i}.js` }),
        `inline script #${i} must compile`
      );
    }
  });

  it('registers 7 SSH MCP tools plus MCP App panel tools on LocalSshService', async (t) => {
    const tmpDir = await createTempDir('lmcp-ssh-svc-', t);
    const settingsStore = new SettingsStore(path.join(tmpDir, 'settings.json'));
    const hostStore = new SshHostStore({ settingsStore });
    const service = new LocalSshService({ enabled: true, settingsStore, hostStore });
    await service.start();
    const tools = service.listActiveTools();
    const names = tools.map((tool) => tool.name);
    for (const expected of [
      'ssh_list_hosts',
      'ssh_exec',
      'ssh_exec_batch',
      'ssh_read_file',
      'ssh_list_dir',
      'ssh_upload_file',
      'ssh_download_file',
      'open_ssh_panel',
      'ssh_panel_state',
    ]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }
    const status = service.getStatus();
    assert.equal(status.id, 'ssh');
    assert.equal(status.state, 'running');
    await service.stop();
  });
});

describe('Local SSH setup page registration', () => {
  it('includes ssh in VALID_SETUP_PAGE_IDS so /ssh setup guide can be dismissed', () => {
    assert.ok(VALID_SETUP_PAGE_IDS.includes('ssh'));
  });
});
