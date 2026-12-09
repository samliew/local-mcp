// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BrowserTaskAgent } from '../../src/local-browser/browser-agent.js';
import { quoteWindowsCmdArg } from '../../src/local-browser/playwright-manager.js';
import { checkUrlPolicy, checkUrlPolicyAsync } from '../../src/local-browser/policy-engine.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { renderDashboardShell } from '../../src/shared/dashboard-shell.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { isPrivateIpv6 } from '../../src/shared/ssrf-guard.js';

describe('Code Review Hardening Regressions', () => {
  it('blocks non-canonical IPv6 private/loopback/embedded addresses in isPrivateIpv6', () => {
    for (const priv of [
      '0::1',
      '0:0::ffff:127.0.0.1',
      '00fe80::1',
      '0100::1',
      '::2',
      '::ff',
      '0064:ff9b::10.0.0.1',
      '2002:0a00:0001::1',
    ]) {
      assert.equal(isPrivateIpv6(priv), true, `Expected ${priv} to be private`);
    }
    assert.equal(isPrivateIpv6('2606:4700:4700::1111'), false);
    assert.equal(isPrivateIpv6('2001:4860:4860::8888'), false);
  });

  it('rejects Windows cmd.exe quote-breakout and metacharacters in quoteWindowsCmdArg', () => {
    for (const bad of ['foo" & calc', 'a&b', 'a|b', 'a>b', 'a<b', 'a^b', '!PATH!']) {
      assert.throws(() => quoteWindowsCmdArg(bad), /metacharacters/i);
    }
    assert.equal(quoteWindowsCmdArg('--headless'), '--headless');
  });

  it('always blocks dangerous schemes and fails closed on DNS timeout in policy-engine', async () => {
    const relaxedPolicy = {
      readOnlyMode: false,
      blockInternalUrls: false,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    };
    assert.match(checkUrlPolicy('javascript:alert(1)', relaxedPolicy) ?? '', /restricted scheme/i);
    assert.match(checkUrlPolicy('file:///etc/passwd', relaxedPolicy) ?? '', /restricted scheme/i);

    const strictPolicy = { ...relaxedPolicy, blockInternalUrls: true };
    const timeoutErr = Object.assign(new Error('DNS lookup timed out'), { code: 'ETIMEOUT' });
    const dnsRes = await checkUrlPolicyAsync('https://example.com', strictPolicy, async () => {
      throw timeoutErr;
    });
    assert.match(dnsRes ?? '', /timeout/i);
  });

  it('enforces readOnlyMode inside BrowserTaskAgent.runWithReadOnly even when global policy is writable', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-agent-ro-'));
    try {
      const auditLog = new AuditLog({ logDir: tmpDir });
      const agent = new BrowserTaskAgent(
        /** @type {any} */ ({
          llmRouter: { hasAvailableProvider: async () => false },
          auditLog,
          getSettings: () => ({ agentEnabled: true, agentMaxSteps: 5, agentTimeoutMs: 10_000, humanizeMode: 'off' }),
          getPolicy: () => ({
            readOnlyMode: false,
            blockInternalUrls: true,
            blockedDomains: [],
            allowedDomains: [],
            approvalEnabled: false,
            approvalTools: [],
          }),
          getApprovalTimeoutMs: () => 5_000,
          getScreenshotOptions: () => ({ optimize: false, format: 'png', maxWidth: 1280, quality: 80 }),
          approvalQueue: null,
          isPaused: () => false,
        })
      );
      let upstreamCalled = false;
      const result = await agent.runWithReadOnly(true, () =>
        agent.runBatchSteps({
          args: {
            steps: [{ tool: 'browser_click', arguments: { element: 'Submit', ref: 'e1' } }],
          },
          clientIp: '127.0.0.1',
          activeToken: 'tok',
          upstreamCall: async () => {
            upstreamCalled = true;
            return { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ok' }] } };
          },
        })
      );
      assert.equal(upstreamCalled, false, 'Mutating tool must not reach upstream under forceReadOnly');
      assert.equal(result.isError, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces shellEnabled, readOnly mounts, edit_file line validation, and ReDoS guard in LocalFolderService', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-folder-hardening-'));
    try {
      const roDir = path.join(tmpRoot, 'ro-mount');
      const rwDir = path.join(tmpRoot, 'rw-mount');
      await mkdir(roDir, { recursive: true });
      await mkdir(rwDir, { recursive: true });
      await writeFile(path.join(rwDir, 'a.txt'), 'line1\nline2\nline3\n', 'utf8');

      const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
      await svc.start();
      svc.mounts.addMount(roDir, { readOnly: true });
      svc.mounts.addMount(rwDir, { readOnly: false });
      const auth = { scopes: ['folder:read', 'folder:write', 'folder:shell'] };

      // Job tools must be blocked centrally when shellEnabled is false
      await assert.rejects(() => svc.callTool('list_jobs', {}, auth), /Shell execution is disabled/i);
      await assert.rejects(() => svc.callTool('stop_job', { jobId: 'job_1' }, auth), /Shell execution is disabled/i);

      // Even with shellEnabled=true, execute_command & start_job must reject read-only mounts
      svc.shellEnabled = true;
      await assert.rejects(
        () => svc.callTool('execute_command', { mount: 'ro-mount', command: 'echo hi' }, auth),
        /read-only/i
      );
      await assert.rejects(
        () => svc.callTool('start_job', { mount: 'ro-mount', command: 'echo hi' }, auth),
        /read-only/i
      );

      // edit_file rejects invalid 0-based or reversed line ranges
      await assert.rejects(
        () =>
          svc.callTool('edit_file', { mount: 'rw-mount', path: 'a.txt', startLine: 0, endLine: 2, newText: 'x' }, auth),
        /Invalid line range/i
      );

      // search_files rejects nested-quantifier ReDoS patterns
      await assert.rejects(
        () => svc.callTool('search_files', { mount: 'rw-mount', query: '(a+)+$', isRegex: true }, auth),
        /nested-quantifier/i
      );
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('wires global approval /decide endpoint in dashboard-shell and res.result.secret in shared-dashboard-view', () => {
    const shellHtml = renderDashboardShell({
      title: 'Test',
      activeId: 'shared',
      navItems: [{ id: 'shared', label: 'Shared', href: '/' }],
      bodyHtml: '<p>ok</p>',
    });
    assert.match(shellHtml, /\/api\/approvals\/'\s*\+\s*encodeURIComponent\(approvalId\)\s*\+\s*'\/decide/);
    assert.match(shellHtml, /\{\s*approved:\s*approve\s*\}/);

    const sharedHtml = renderSharedDashboardView({
      services: [],
      tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
      keys: [],
      pendingOAuth: [],
      oauthClients: [],
      linkMode: 'oauth',
      settings: {
        linkMode: 'oauth',
        readOnlyMode: false,
        notifyEnabled: true,
        cloudflareHostname: '',
        tunnelSecrets: { cloudflareTokenConfigured: false },
      },
      audit: [],
    });
    assert.match(sharedHtml, /res\.result\?\.secret/);
  });
});
