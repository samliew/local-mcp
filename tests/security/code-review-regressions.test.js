// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BrowserTaskAgent } from '../../src/local-browser/browser-agent.js';
import { quoteWindowsCmdArg } from '../../src/local-browser/playwright-manager.js';
import { checkUrlPolicy, checkUrlPolicyAsync, evaluateToolCallPolicy } from '../../src/local-browser/policy-engine.js';
import { buildScrubbedEnv } from '../../src/local-folder/tools/preset-shell-tools.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { OAuthServer } from '../../src/shared/oauth-server.js';
import { KeyringStore } from '../../src/shared/keyring-store.js';
import { renderDashboardShell } from '../../src/shared/dashboard-shell.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { isPrivateIpv4, isPrivateIpv6 } from '../../src/shared/ssrf-guard.js';
import { extractClientIp } from '../../src/shared/rate-limiter.js';
import { runLlmToolLoop } from '../../src/shared/task-agent-runner.js';
import { LlmProviderRouter } from '../../src/shared/llm-providers.js';
import { parseResourceUri } from '../../src/local-folder/resources.js';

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

  it('validates {{secret}} startUrl in policy-engine, binary snapshot safety, move_file guards, and overlapping lineEdits', async () => {
    const policy = {
      readOnlyMode: false,
      blockInternalUrls: true,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    };
    const allowedReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'browser_run_task',
        arguments: {
          task: 'login',
          startUrl: '{{portalUrl}}',
          secrets: { portalUrl: 'https://example.com/login' },
        },
      },
    });
    assert.equal(evaluateToolCallPolicy(allowedReq, policy).action, 'allow');

    const ssrfReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'browser_run_task',
        arguments: {
          task: 'ssrf',
          startUrl: '{{portalUrl}}',
          secrets: { portalUrl: 'http://127.0.0.1:8080/admin' },
        },
      },
    });
    assert.equal(evaluateToolCallPolicy(ssrfReq, policy).action, 'block');

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-folder-reg2-'));
    try {
      const rwDir = path.join(tmpRoot, 'rw-mount');
      await mkdir(path.join(rwDir, 'subdir'), { recursive: true });
      await writeFile(path.join(rwDir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
      await writeFile(path.join(rwDir, 'existing.txt'), 'keep me', 'utf8');
      await writeFile(path.join(rwDir, 'lines.txt'), 'a\nb\nc\nd\n', 'utf8');

      const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
      await svc.start();
      svc.mounts.addMount(rwDir, { readOnly: false });
      const auth = { scopes: ['folder:read', 'folder:write'] };

      // Binary files must not have UTF-8 beforeContent captured on delete_file
      await svc.callTool('delete_file', { mount: 'rw-mount', path: 'bin.dat' }, auth);
      const snap = svc.snapshots.list()[0];
      assert.equal(snap.beforeContent, null);
      await assert.rejects(() => svc.snapshots.revert(snap.id), /exceeded 512 KB or was binary/i);

      // move_file rejects directories and existing destinations
      await assert.rejects(
        () => svc.callTool('move_file', { mount: 'rw-mount', from: 'subdir', to: 'subdir2' }, auth),
        /regular files/i
      );
      await assert.rejects(
        () => svc.callTool('move_file', { mount: 'rw-mount', from: 'lines.txt', to: 'existing.txt' }, auth),
        /already exists/i
      );

      // edit_file rejects overlapping lineEdits
      await assert.rejects(
        () =>
          svc.callTool(
            'edit_file',
            {
              mount: 'rw-mount',
              path: 'lines.txt',
              edits: [
                { startLine: 1, endLine: 3, newText: 'x' },
                { startLine: 2, endLine: 4, newText: 'y' },
              ],
            },
            auth
          ),
        /Overlapping lineEdits/i
      );

      // edit_file rejects binary NUL files, combined line+oldText edits, and missing newText
      await writeFile(path.join(rwDir, 'binary-nul.txt'), Buffer.from('abc\0def'));
      await assert.rejects(
        () =>
          svc.callTool(
            'edit_file',
            { mount: 'rw-mount', path: 'binary-nul.txt', oldText: 'abc', newText: 'xyz' },
            auth
          ),
        /binary file/i
      );
      await assert.rejects(
        () =>
          svc.callTool(
            'edit_file',
            { mount: 'rw-mount', path: 'lines.txt', startLine: 1, endLine: 1, oldText: 'a', newText: 'x' },
            auth
          ),
        /cannot combine/i
      );
      await assert.rejects(
        () => svc.callTool('edit_file', { mount: 'rw-mount', path: 'lines.txt', oldText: 'a' }, auth),
        /string newText/i
      );

      // read_file rejects negative endLine
      await assert.rejects(
        () => svc.callTool('read_file', { mount: 'rw-mount', path: 'lines.txt', endLine: -1 }, auth),
        /positive integer/i
      );

      // search_files rejects nested-quantifier ReDoS and backreferences
      await assert.rejects(
        () => svc.callTool('search_files', { mount: 'rw-mount', query: '(a+(b+))+', isRegex: true }, auth),
        /nested-quantifier|catastrophic/i
      );
      await assert.rejects(
        () => svc.callTool('search_files', { mount: 'rw-mount', query: '(a+)\\1+', isRegex: true }, auth),
        /backreferences/i
      );
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('scrubs password/database/cloud env vars in buildScrubbedEnv and ignores X-Forwarded-Host when tunnel is inactive', async () => {
    const prevPg = process.env.PGPASSWORD;
    const prevDb = process.env.DATABASE_URL;
    process.env.PGPASSWORD = 'secret-pg';
    process.env.DATABASE_URL = 'postgres://user:pass@localhost/db';
    try {
      const scrubbed = buildScrubbedEnv();
      assert.equal(scrubbed.PGPASSWORD, undefined);
      assert.equal(scrubbed.DATABASE_URL, undefined);
    } finally {
      if (prevPg === undefined) delete process.env.PGPASSWORD;
      else process.env.PGPASSWORD = prevPg;
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-oauth-origin-'));
    try {
      const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
      await keyring.ensure();
      const oauth = new OAuthServer({ oauthFile: path.join(tmpDir, 'oauth.json'), keyring });
      const origin = oauth._resolveOrigin(
        /** @type {any} */ ({
          socket: { remoteAddress: '127.0.0.1' },
          headers: {
            host: '127.0.0.1:8932',
            'x-forwarded-host': 'evil.attacker.com',
            'x-forwarded-proto': 'https',
          },
        }),
        null
      );
      assert.equal(origin, 'http://127.0.0.1:8932');
      const poisonedOrigin = oauth._resolveOrigin(
        /** @type {any} */ ({
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: 'evil.attacker.com:8932' },
        }),
        null
      );
      assert.equal(poisonedOrigin, 'http://127.0.0.1:8932');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks Teredo IPv6, test-net IPv4, spoofed XFF, and preserves toolCalls/toolName in runLlmToolLoop', async () => {
    assert.equal(isPrivateIpv6('2001:0000:4136:e378:8000:63bf:3fff:fdd2'), true);
    assert.equal(isPrivateIpv4('192.0.2.1'), true);
    assert.equal(isPrivateIpv4('198.51.100.42'), true);
    assert.equal(isPrivateIpv4('203.0.113.99'), true);

    const ip = extractClientIp({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': 'not-an-ip-spoof' },
    });
    assert.equal(ip, '127.0.0.1');

    /** @type {Array<Array<Record<string, unknown>>>} */
    const seenMessages = [];
    let callNum = 0;
    const mockRouter = /** @type {any} */ ({
      completeWithFallback: async (/** @type {{ messages: Array<Record<string, unknown>> }} */ req) => {
        seenMessages.push(structuredClone(req.messages));
        callNum += 1;
        if (callNum === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'tc_1', name: 'ping_tool', arguments: {} }],
            providerId: 'mock',
            model: 'mock-1',
            kind: 'local',
          };
        }
        return { text: 'Done.', toolCalls: [], providerId: 'mock', model: 'mock-1', kind: 'local' };
      },
    });
    const res = await runLlmToolLoop({
      llmRouter: mockRouter,
      serviceId: 'folder',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      tools: [{ name: 'ping_tool', description: 'ping', parameters: { type: 'object', properties: {} } }],
      maxSteps: 3,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true }),
    });
    assert.equal(res.summary, 'Done.');
    assert.equal(seenMessages.length, 2);
    const assistantMsg = seenMessages[1][1];
    const toolMsg = seenMessages[1][2];
    assert.equal(assistantMsg.role, 'assistant');
    assert.ok(Array.isArray(assistantMsg.toolCalls) && assistantMsg.toolCalls.length === 1);
    assert.equal(toolMsg.role, 'tool');
    assert.equal(toolMsg.toolName, 'ping_tool');
    assert.equal(toolMsg.toolCallId, 'tc_1');
  });

  it('rejects empty grantedScopes, blocks custom_cloud SSRF, serializes tool_calls, and handles malformed resource URIs', async () => {
    assert.throws(() => parseResourceUri('lmcp-folder:///mount/%ZZ'), /Invalid resource URI/);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-r2-'));
    try {
      const keyring = new KeyringStore(path.join(tmpDir, 'keys.json'));
      await keyring.ensure();
      const oauth = new OAuthServer({ oauthFile: path.join(tmpDir, 'oauth.json'), keyring });
      oauth.pendingAuths.set('req-1', {
        requestId: 'req-1',
        userCode: 'ABCD-1234',
        clientId: 'c1',
        clientName: 'Test Client',
        redirectUri: 'http://127.0.0.1:9999/cb',
        codeChallenge: 'abc',
        codeChallengeMethod: 'S256',
        resource: null,
        state: 's1',
        requestedScopes: ['browser:read'],
        grantedScopes: [],
        status: 'pending',
        statusSecret: 'sec',
        createdAt: new Date().toISOString(),
        expiresAt: Date.now() + 60_000,
        authCode: null,
      });
      assert.throws(() => oauth.approvePendingAuthorization('req-1', []), /At least one valid scope must be granted/);

      /** @type {Array<Record<string, unknown>>} */
      const sentBodies = [];
      const router = new LlmProviderRouter({
        getSettings: () => /** @type {any} */ ({ agentCustomCloudUrl: 'http://127.0.0.1:8080/v1', services: {} }),
        secretsStore: /** @type {any} */ ({
          getSecret: () => ({ value: 'sk-test' }),
          getMaskedSummary: () => ({}),
        }),
        fetchFn: /** @type {any} */ (
          async (/** @type {any} */ _url, /** @type {any} */ init) => {
            sentBodies.push(JSON.parse(String(init.body)));
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
            };
          }
        ),
      });

      await assert.rejects(
        () =>
          router._callOpenAiCompatible(
            /** @type {any} */ ({
              id: 'custom_cloud',
              name: 'Custom Cloud',
              kind: 'cloud',
              protocol: 'openai',
              baseUrl: 'http://127.0.0.1:8080/v1',
              model: 'gpt-4o',
              apiKey: 'sk-test',
            }),
            {
              systemPrompt: 'sys',
              messages: [{ role: 'user', content: 'hi' }],
            },
            new AbortController().signal
          ),
        /SSRF guard/i
      );

      await router._callOpenAiCompatible(
        /** @type {any} */ ({
          id: 'ollama',
          name: 'Ollama',
          kind: 'local',
          protocol: 'openai',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen',
          apiKey: '',
        }),
        {
          systemPrompt: 'sys',
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'ping', arguments: { a: 1 } }] },
            { role: 'tool', toolCallId: 'call_1', toolName: 'ping', content: '{"ok":true}' },
          ],
        },
        new AbortController().signal
      );
      const sentMsgs = /** @type {Array<Record<string, unknown>>} */ (sentBodies[0].messages);
      assert.ok(Array.isArray(sentMsgs[2].tool_calls));
      assert.equal(sentMsgs[3].role, 'tool');
      assert.equal(sentMsgs[3].tool_call_id, 'call_1');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
