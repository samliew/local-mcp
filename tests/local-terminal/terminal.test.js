// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { renderTerminalDashboardView } from '../../src/local-terminal/dashboard-view.js';
import { LocalTerminalService, MCP_APP_TERMINAL_PANEL_URI } from '../../src/local-terminal/service.js';
import { createTerminalTaskAgentTools } from '../../src/local-terminal/task-agent.js';
import { expandDashboardClientBundles } from '../helpers/dom-harness.js';

/**
 * Starts LocalTerminalService behind an HTTP server and connects the official MCP SDK client.
 *
 * @param {import('node:test').TestContext} t
 * @param {ConstructorParameters<typeof LocalTerminalService>[0]} [opts]
 * @param {string[]} [scopes]
 */
async function connectTerminal(t, opts = {}, scopes = ['terminal:read', 'terminal:write']) {
  const svc = new LocalTerminalService(opts);
  await svc.start();
  const server = http.createServer((req, res) => {
    void svc.handleMcpRequest(req, res, '/mcp', { method: 'token', scopes });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  const client = new Client({ name: 'terminal-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`)));
  t.after(async () => {
    await client.close().catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    await svc.stop();
  });
  return { client, svc };
}

test('LocalTerminalService runs interactive sessions, strips ANSI, exposes resources, and cleans up', async (t) => {
  const { client } = await connectTerminal(t, { approvalRequired: false });
  const { tools } = await client.listTools();
  assert.ok(tools.some((x) => x.name === 'terminal_exec'));

  const execRes = await client.callTool({
    name: 'terminal_exec',
    arguments: { command: 'node -e "console.log(\'\\x1b[32mok-ansi\\x1b[0m\')"' },
  });
  const execSc = /** @type {{ exitCode: number, output: string }} */ (execRes.structuredContent);
  assert.equal(execSc.exitCode, 0);
  assert.equal(execSc.output.trim(), 'ok-ansi');

  const created = await client.callTool({ name: 'terminal_create', arguments: {} });
  const sid = /** @type {{ id: string }} */ (created.structuredContent).id;
  assert.ok(sid);

  const list = await client.callTool({ name: 'terminal_list', arguments: {} });
  assert.equal(/** @type {{ sessions: unknown[] }} */ (list.structuredContent).sessions.length, 1);

  const resList = await client.listResources();
  assert.ok(resList.resources.some((r) => r.uri.endsWith(`/${sid}`)));

  await client.callTool({ name: 'terminal_resize', arguments: { session_id: sid, cols: 100, rows: 30 } });
  const written = await client.callTool({
    name: 'terminal_write',
    arguments: { session_id: sid, input: 'echo hello_pty\n', wait_ms: 300 },
  });
  assert.equal(/** @type {{ alive: boolean }} */ (written.structuredContent).alive, true);

  const read = await client.callTool({ name: 'terminal_read', arguments: { session_id: sid } });
  assert.equal(/** @type {{ id: string }} */ (read.structuredContent).id, sid);

  const killed = await client.callTool({ name: 'terminal_kill', arguments: { session_id: sid } });
  assert.equal(/** @type {{ killed: boolean }} */ (killed.structuredContent).killed, true);
});

test('LocalTerminalService enforces Read-Only mode and ApprovalQueue gating', async (t) => {
  const queue = new ApprovalQueue(() => 2000);
  const { client } = await connectTerminal(t, { approvalRequired: true, approvalQueue: queue });

  // Deny once
  queue.once('requested', (item) => queue.decide(item.id, false, 'Nope'));
  const denied = await client.callTool({ name: 'terminal_exec', arguments: { command: 'echo blocked' } });
  assert.equal(denied.isError, true);
  assert.match(/** @type {Array<{ text: string }>} */ (denied.content)[0].text, /denied/i);

  // Approve once
  queue.once('requested', (item) => queue.decide(item.id, true));
  const ok = await client.callTool({ name: 'terminal_exec', arguments: { command: 'echo approved' } });
  assert.equal(ok.isError, false);

  // Fail closed when approvalRequired is true but no ApprovalQueue is configured
  const { client: noQueueClient } = await connectTerminal(t, { approvalRequired: true, approvalQueue: null });
  const noQueueCall = await noQueueClient.callTool({ name: 'terminal_exec', arguments: { command: 'echo hi' } });
  assert.equal(noQueueCall.isError, true);
  assert.match(/** @type {Array<{ text: string }>} */ (noQueueCall.content)[0].text, /approval queue is unavailable/i);

  // Read-only blocks write tools
  const { client: roClient } = await connectTerminal(t, { readOnly: true });
  const roTools = await roClient.listTools();
  assert.ok(!roTools.tools.some((x) => x.name === 'terminal_exec'));
  const roCall = await roClient.callTool({ name: 'terminal_exec', arguments: { command: 'echo hi' } });
  assert.equal(roCall.isError, true);
});

test('renderTerminalDashboardView renders Security Posture, Active PTY Sessions, and zero inline styles', async () => {
  const { renderTerminalDashboardView } = await import('../../src/local-terminal/dashboard-view.js');
  const html = renderTerminalDashboardView({
    services: [
      {
        id: 'terminal',
        name: 'Local Terminal',
        enabled: true,
        state: 'running',
        port: null,
        routePrefix: '/terminal',
        dashboardPath: '/terminal',
        trayEnabled: false,
      },
    ],
    sessions: [],
    readOnly: false,
    approvalRequired: true,
    maxSessions: 8,
    registeredTools: [{ name: 'terminal_list', category: 'read' }],
    audit: [],
  });
  assert.match(html, /id="sec-setup" class="card setup-card" data-setup-page="terminal"/);
  assert.match(html, /1\. Review Security Settings/);
  assert.match(html, /2\. Connect AI Services/);
  assert.match(html, /3\. Monitor Sessions &amp; Live Terminal/);
  assert.match(html, /href="\/#sec-shared-connector"/);
  assert.match(html, /href="#sec-terminal-live"/);
  assert.match(html, /lmcpPostJson\('\/api\/settings'/);
  assert.doesNotMatch(html, /dashboardSetupSteps[\s\S]*\/api\/shared\/settings/);
  assert.match(html, /Security Posture/);
  assert.match(html, /Security Settings/);
  assert.equal(/Security &amp; Terminal Controls/.test(html), false);
  assert.match(html, /Telemetry/);
  assert.doesNotMatch(html, /id="sec-terminal-connector"/);
  assert.match(html, /Skip Approval Prompts/);
  assert.match(html, /id="set-term-approval"[^>]*data-no-autosave="true"/);
  assert.match(html, /Skip Terminal Approval Prompts\?/);
  assert.match(html, /sec-terminal-security/);
  assert.equal(/sec-terminal-settings/.test(html), false);
  const defaultSvc = new LocalTerminalService({});
  assert.equal(defaultSvc.approvalRequired, true);
  assert.match(html, /Per-Tool Access/);
  assert.match(html, /Terminal Sessions/);
  assert.match(html, /Audit Log/);
  assert.match(html, /data-autosave-key="readOnly"/);
  assert.match(html, /id="sec-terminal-agent"/);
  assert.match(html, /id="terminal-local-fallback-order"/);
  assert.match(html, /id="terminal-cloud-fallback-order"/);
  assert.match(html, /lmcp:view-refreshed/);
  assert.match(expandDashboardClientBundles(html), /el\.children\.length > 0/);
  assert.equal(/<style\b/i.test(html), false);
  assert.equal(/>Save</i.test(html), false);
});

test('LocalTerminalService Task Agent tools handle run_task, watch_until, and diagnose_failure', async () => {
  const mockRouter = /** @type {any} */ ({
    hasAvailableProvider: async () => true,
    completeWithFallback: async (/** @type {any} */ req) => {
      if (req.tools?.length) {
        return {
          text: 'Completed terminal goal',
          toolCalls: [],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen',
          latencyMs: 5,
          fellBack: false,
          attempts: [],
        };
      }
      if (req.systemPrompt.includes('monitor terminal logs')) {
        return {
          text: '{"matched":true,"status":"matched","reason":"Server ready"}',
          toolCalls: [],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen',
          latencyMs: 5,
          fellBack: false,
          attempts: [],
        };
      }
      return {
        text: '{"rootCause":"Missing module","category":"dependency","suggestedFix":"npm install","relevantLines":["ERR_MODULE_NOT_FOUND"]}',
        toolCalls: [],
        providerId: 'ollama',
        providerName: 'Ollama',
        kind: 'local',
        model: 'qwen',
        latencyMs: 5,
        fellBack: false,
        attempts: [],
      };
    },
  });
  const svc = new LocalTerminalService({ approvalRequired: false, llmRouter: mockRouter });
  await svc._beforeListTools();
  const names = svc.listActiveTools(['terminal:read', 'terminal:write']).map((t) => t.name);
  assert.ok(names.includes('terminal_run_task'));
  assert.ok(names.includes('terminal_watch_until'));
  assert.ok(names.includes('terminal_diagnose_failure'));

  const runRes = /** @type {any} */ (
    await svc.callTool('terminal_run_task', { goal: 'Check status' }, { scopes: ['terminal:write'] })
  );
  assert.equal(runRes.summary, 'Completed terminal goal');

  const diagRes = /** @type {any} */ (
    await svc.callTool(
      'terminal_diagnose_failure',
      { output: 'Error: ERR_MODULE_NOT_FOUND', exit_code: 1 },
      { scopes: ['terminal:read'] }
    )
  );
  assert.equal(diagRes.rootCause, 'Missing module');
  await svc.stop();
});

test('LocalTerminalService preset tools (terminal_create_preset, terminal_run_preset, terminal_run_checks) & Command Presets card', async () => {
  const svc = new LocalTerminalService({ approvalRequired: false });
  // terminal_run_preset hidden until at least one preset exists
  let names = svc.listActiveTools(['terminal:read', 'terminal:write']).map((t) => t.name);
  assert.equal(names.includes('terminal_run_preset'), false);
  assert.equal(names.includes('terminal_create_preset'), true);
  assert.equal(names.includes('terminal_run_checks'), true);

  // Create a preset
  const created = /** @type {any} */ (
    await svc.callTool(
      'terminal_create_preset',
      { name: 'node-hi', command: process.execPath, args: ['-e', 'console.log("term_preset_ok")'] },
      { scopes: ['terminal:write'] }
    )
  );
  assert.equal(created.ok, true);
  assert.equal(created.preset.name, 'node-hi');

  // Duplicate preset name rejected (case-insensitive)
  await assert.rejects(
    () =>
      svc.callTool(
        'terminal_create_preset',
        { name: 'NODE-HI', command: process.execPath, args: ['-v'] },
        { scopes: ['terminal:write'] }
      ),
    /already exists/
  );

  // Now terminal_run_preset is visible and executes the preset
  names = svc.listActiveTools(['terminal:read', 'terminal:write']).map((t) => t.name);
  assert.equal(names.includes('terminal_run_preset'), true);

  const runRes = /** @type {any} */ (
    await svc.callTool('terminal_run_preset', { preset_id: 'node-hi' }, { scopes: ['terminal:write'] })
  );
  assert.equal(runRes.ok, true);
  assert.equal(runRes.preset, 'node-hi');
  assert.ok(runRes.stdout.includes('term_preset_ok'));

  // terminal_run_checks runs presets and raw commands concurrently
  const checksRes = /** @type {any} */ (
    await svc.callTool(
      'terminal_run_checks',
      {
        output_mode: 'full',
        checks: [
          { presetId: 'node-hi' },
          { name: 'node-ver', command: process.execPath, args: ['-e', 'console.log("raw_ok")'] },
        ],
      },
      { scopes: ['terminal:write'] }
    )
  );
  assert.equal(checksRes.ok, true);
  assert.equal(checksRes.passed, 2);
  assert.equal(checksRes.failed, 0);
  assert.ok(checksRes.results[0].stdout.includes('term_preset_ok'));
  assert.ok(checksRes.results[1].stdout.includes('raw_ok'));

  // Command Presets dashboard card omits Suggest from Mount and mount alias, places Run before Remove with confirm dialogs
  const html = renderTerminalDashboardView({
    services: [svc.getStatus()],
    sessions: [],
    presets: svc.presets,
    readOnly: false,
    approvalRequired: true,
    maxSessions: 8,
    disabledTools: [],
    registeredTools: svc.listRegisteredTools(),
    audit: [],
  });
  assert.match(html, /id="sec-terminal-presets"/);
  assert.match(html, /Command Presets \(1\)/);
  assert.doesNotMatch(html, /Suggest from Mount/);
  assert.doesNotMatch(html, /Optional mount alias/);
  assert.doesNotMatch(html, /id="preset-cwd"/);
  const runIdx = html.indexOf('data-action="run-preset"');
  const delIdx = html.indexOf('data-action="delete-preset"');
  assert.ok(runIdx > 0 && delIdx > runIdx, 'Run button should appear before Remove button');
  assert.match(html, /title:\s*'Run Command Preset'/);
  assert.match(html, /confirmLabel:\s*'Run'/);
  assert.match(html, /title:\s*'Remove Command Preset'/);
  assert.match(html, /confirmLabel:\s*'Remove'/);
  assert.match(html, /\/api\/terminal\/presets\/run/);

  await svc.stop();
});

test('LocalTerminalService exposes status, telemetry, capabilities, and _handleExtendedRpc', async () => {
  const svc = new LocalTerminalService(
    /** @type {any} */ ({
      settingsStore: {
        get: () => ({
          readOnlyMode: false,
          services: {
            terminal: {
              enabled: true,
              readOnly: false,
              requireApproval: false,
              taskAgent: { enabled: true },
            },
          },
        }),
      },
      auditLog: { record: async () => {} },
      approvalQueue: { requestApproval: async () => true },
      tokenStore: { verifyToken: () => ({ valid: true, scopes: ['terminal:read', 'terminal:write'] }) },
      llmRouter: { chat: async () => ({ content: 'ok' }) },
    })
  );

  const status = svc.getStatus();
  assert.equal(typeof status.enabled, 'boolean');

  const telemetry = svc.getTelemetry();
  assert.equal(typeof telemetry.totalRequests, 'number');

  const caps = svc._getServerCapabilities();
  assert.ok(caps.resources);

  const ctx = svc._buildToolContext({ signal: new AbortController().signal });
  assert.ok(ctx.pty);
  assert.equal(typeof ctx.requireApproval, 'function');

  svc._onToolExecuted(/** @type {any} */ ({ name: 'terminal_list' }));

  const auth = { scopes: ['terminal:read', 'terminal:write'] };

  const listRes = /** @type {any} */ (await svc._handleExtendedRpc(1, 'resources/list', {}, auth));
  assert.ok(listRes);
  assert.ok(Array.isArray(listRes.result?.resources));
  assert.ok(listRes.result.resources.some((/** @type {any} */ r) => r.uri === MCP_APP_TERMINAL_PANEL_URI));

  const readUnknown = await svc._handleExtendedRpc(2, 'resources/read', { uri: 'terminal://unknown' }, auth);
  assert.ok(readUnknown?.error);

  await svc._handleExtendedRpc(3, 'resources/subscribe', { uri: 'terminal://session/missing/output' }, auth);
  await svc._handleExtendedRpc(4, 'resources/unsubscribe', { uri: 'terminal://session/missing/output' }, auth);

  const unknownRes = await svc._handleExtendedRpc(5, 'unknown/method', {}, auth);
  assert.equal(unknownRes, undefined);

  await svc.stop();
});

test('renderTerminalDashboardView covers paused, disabled, read-only, approval-off, and live/exited sessions', () => {
  const htmlPaused = renderTerminalDashboardView({
    services: [
      {
        id: 'terminal',
        name: 'Local Terminal',
        enabled: false,
        state: 'stopped',
        port: null,
        routePrefix: '/terminal',
        dashboardPath: '/terminal',
        trayEnabled: true,
      },
    ],
    sessions: [
      {
        id: 's1',
        shell: 'powershell.exe',
        cwd: 'C:\\proj',
        backend: 'pty',
        pid: 1234,
        alive: true,
        exitCode: null,
        cols: 80,
        rows: 24,
        bufferedBytes: 0,
        nextOffset: 0,
        createdAt: '2026-12-17T00:00:00.000Z',
        lastActivityAt: '2026-12-17T00:00:00.000Z',
      },
      {
        id: 's2',
        shell: 'bash',
        cwd: '/tmp',
        backend: 'pipe',
        pid: null,
        alive: false,
        exitCode: 1,
        cols: 80,
        rows: 24,
        bufferedBytes: 0,
        nextOffset: 0,
        createdAt: '2026-12-17T00:00:00.000Z',
        lastActivityAt: '2026-12-17T00:00:00.000Z',
      },
    ],
    readOnly: true,
    globalReadOnly: true,
    approvalRequired: false,
    enableOpenApi: true,
    maxSessions: 4,
    idleTimeoutMs: 120_000,
    disabledTools: ['terminal_kill'],
    registeredTools: [
      { name: 'terminal_list', category: 'read' },
      { name: 'terminal_exec', category: 'write' },
    ],
    extraTools: [{ name: 'terminal_run_task', category: 'agent', active: true, reason: 'Active' }],
    proxy: { paused: true },
    telemetry: { totalRequests: 5, sessionsCreated: 2, commandsExecuted: 3, sampleCount: 2, p50Ms: 10, p95Ms: 25 },
    urls: { localMcp: 'http://127.0.0.1:8932/mcp', openApiUrl: 'http://127.0.0.1:8932/terminal/openapi.json' },
  });
  assert.match(htmlPaused, /STOPPED/);
  assert.match(htmlPaused, /READ-ONLY/);
  assert.match(htmlPaused, /ALIVE/);
  assert.match(htmlPaused, /EXITED \(1\)/);

  const htmlDisabled = renderTerminalDashboardView({
    services: [
      {
        id: 'terminal',
        name: 'Local Terminal',
        enabled: false,
        state: 'stopped',
        port: null,
        routePrefix: '/terminal',
        dashboardPath: '/terminal',
        trayEnabled: true,
      },
    ],
    sessions: [],
    readOnly: false,
    approvalRequired: false,
    maxSessions: 2,
  });
  assert.match(htmlDisabled, /DISABLED/);
  assert.match(htmlDisabled, /STANDARD/);
  assert.match(htmlDisabled, /No active terminal sessions/);
  assert.match(htmlDisabled, /class="col-id"/);
  assert.match(htmlDisabled, /class="toggle-field danger-state"/);
  assert.match(htmlDisabled, /btn-term-stop-persistent/);
  assert.match(htmlDisabled, /\/api\/terminal\/persistent\/stop-all/);
  assert.match(htmlDisabled, /let inputChain = Promise\.resolve\(\)/);
  assert.equal((expandDashboardClientBundles(htmlDisabled).match(/addEventListener\('beforeunload'/g) || []).length, 1);
  assert.match(htmlDisabled, /clearInterval\(metricsTimer\)/);

  const htmlDefault = renderTerminalDashboardView({
    services: [],
    sessions: [],
    readOnly: false,
    approvalRequired: true,
    maxSessions: 3,
  });
  assert.match(htmlDefault, /RUNNING/);
  assert.match(htmlDefault, /PROTECTED/);
  assert.doesNotMatch(htmlDefault, /toggle-field danger-state[\s\S]{0,120}id="set-term-approval"/);
});

test('createTerminalTaskAgentTools covers error, read-only, disabled, watch timeout/match, and diagnose branches', async () => {
  let readOnly = false;
  /** @type {Set<string>} */
  const disabled = new Set();
  /** @type {any} */
  let router = null;
  /** @type {Map<string, any>} */
  const toolsMap = new Map();

  const makeCtx = () => ({
    requireApproval: async () => {},
    pty: {
      readSession: () => ({ output: 'server listening on 3000\n', nextOffset: 26 }),
    },
  });

  const tools = createTerminalTaskAgentTools({
    getLlmRouter: () => router,
    getTaskAgentSettings: () =>
      /** @type {any} */ ({
        enabled: true,
        max_steps: 3,
        timeoutMs: 1200,
        llmTimeoutMs: 1000,
        approvalMode: 'auto',
        fallbackEnabled: true,
        visionFallback: false,
        localFallbackOrder: [],
        cloudFallbackOrder: [],
      }),
    getReadOnly: () => readOnly,
    getDisabledTools: () => disabled,
    getToolsMap: () => toolsMap,
    buildContext: () => makeCtx(),
  });

  const runTask = /** @type {any} */ (tools.find((t) => t.name === 'terminal_run_task'));
  const watchUntil = /** @type {any} */ (tools.find((t) => t.name === 'terminal_watch_until'));
  const diagnose = /** @type {any} */ (tools.find((t) => t.name === 'terminal_diagnose_failure'));

  await assert.rejects(() => runTask.handler({ goal: 'hi' }, makeCtx()), /not configured/);
  await assert.rejects(() => watchUntil.handler({ session_id: 's1', condition: 'ok' }, makeCtx()), /not configured/);
  await assert.rejects(() => diagnose.handler({ output: 'err' }, makeCtx()), /not configured/);

  let turnMode = 'json';
  router = {
    completeWithFallback: async () => {
      if (turnMode === 'matched') {
        return {
          text: '{"matched":true,"status":"matched","reason":"started"}',
          toolCalls: [],
          providerId: 'mock',
          model: 'm1',
        };
      }
      if (turnMode === 'waiting') {
        return {
          text: '{"matched":false,"status":"waiting","reason":"not yet"}',
          toolCalls: [],
          providerId: 'mock',
          model: 'm1',
        };
      }
      if (turnMode === 'plain') {
        return { text: 'raw diagnosis text', toolCalls: [], providerId: 'mock', model: 'm1' };
      }
      return {
        text: '{"rootCause":"missing file","category":"io","suggestedFix":"create it","relevantLines":["ENOENT"]}',
        toolCalls: [],
        providerId: 'mock',
        model: 'm1',
      };
    },
  };

  await assert.rejects(() => runTask.handler({ goal: '   ' }, makeCtx()), /goal is required/);
  await assert.rejects(() => watchUntil.handler({ session_id: '', condition: 'x' }, makeCtx()), /required/);
  await assert.rejects(() => diagnose.handler({ output: '', session_id: '' }, makeCtx()), /Provide either session_id/);

  turnMode = 'matched';
  const watchMatch = await watchUntil.handler(
    { session_id: 's1', condition: 'listening', timeout_ms: 1200, poll_interval_ms: 500 },
    makeCtx()
  );
  assert.equal(watchMatch.matched, true);
  assert.equal(watchMatch.status, 'matched');

  turnMode = 'waiting';
  const watchTimeout = await watchUntil.handler(
    { session_id: 's1', condition: 'never', timeout_ms: 1000, poll_interval_ms: 900 },
    makeCtx()
  );
  assert.equal(watchTimeout.matched, false);
  assert.equal(watchTimeout.status, 'timeout');

  turnMode = 'json';
  const diagJson = await diagnose.handler({ session_id: 's1', command: 'npm test', exit_code: 1 }, makeCtx());
  assert.equal(diagJson.rootCause, 'missing file');
  turnMode = 'plain';
  const diagPlain = await diagnose.handler({ output: 'boom' }, makeCtx());
  assert.equal(diagPlain.category, 'unknown');
  assert.equal(diagPlain.rootCause, 'raw diagnosis text');

  disabled.add('terminal_exec');
  toolsMap.set('terminal_list', {
    name: 'terminal_list',
    description: 'list',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => ({ sessions: [] }),
  });
  readOnly = true;
  const taskRes = await runTask.handler(
    { goal: 'check status', session_id: 's1', cwd: '/tmp', shell: 'sh' },
    makeCtx()
  );
  assert.ok(typeof taskRes.summary === 'string');
  assert.equal(taskRes.sessionId, 's1');
});

test('LocalTerminalService caps approval argsSummary at 200 chars with priority keys first', async (t) => {
  const queue = new ApprovalQueue(() => 2000);
  /** @type {string} */
  let capturedSummary = '';
  queue.once('requested', (item) => {
    capturedSummary = String(item.argsSummary || '');
    queue.decide(item.id, false, 'inspect only');
  });

  const { client } = await connectTerminal(t, { approvalRequired: true, approvalQueue: queue });
  const longCmd = `echo ${'x'.repeat(400)}`;
  const res = await client.callTool({
    name: 'terminal_exec',
    arguments: { command: longCmd, cwd: '/tmp' },
  });
  assert.equal(res.isError, true);
  assert.ok(capturedSummary.length > 0 && capturedSummary.length <= 200);
  assert.ok(capturedSummary.startsWith('{"cwd":"/tmp","command":'));
});

test('renderTerminalDashboardView renders Idiomorph-preserved preset run feedback banner with 65s timeout', () => {
  const html = renderTerminalDashboardView({
    services: [
      {
        id: 'terminal',
        name: 'Local Terminal',
        enabled: true,
        state: 'running',
        port: null,
        routePrefix: '/terminal',
        dashboardPath: '/terminal',
        trayEnabled: false,
      },
    ],
    readOnly: false,
    globalReadOnly: false,
    approvalRequired: false,
    allowElevated: false,
    maxSessions: 4,
    sessions: [],
    presets: [{ id: 'preset_0_shutdown', name: 'shutdown', command: 'echo', args: ['hi'] }],
    disabledTools: [],
    audit: [],
  });
  assert.match(html, /id="preset-run-feedback"[^>]*data-idiomorph-ignore/);
  assert.match(html, /Math\.max\(65000/);
  assert.match(html, /timeoutMs:\s*reqTimeout/);
  assert.match(html, /dismiss-preset-feedback/);
  assert.match(html, /Completed with exit code 0 \(no console output\)\./);
});

test('renderTerminalDashboardView renders Guided Command Preset Wizard modal and multi-step badges', () => {
  const html = renderTerminalDashboardView({
    services: [],
    sessions: [],
    readOnly: false,
    approvalRequired: true,
    allowElevated: false,
    maxSessions: 10,
    idleTimeoutMs: 900_000,
    presets: [
      {
        id: 'p_multi',
        name: 'build-and-test',
        command: 'npm',
        args: ['run', 'build'],
        steps: [
          { command: 'npm', args: ['run', 'build'] },
          { command: 'npm', args: ['test'] },
        ],
      },
    ],
    disabledTools: [],
    registeredTools: [],
    telemetry: { sessionsCreated: 0, commandsExecuted: 0 },
  });
  assert.match(html, /id="terminal-preset-wizard"/);
  assert.match(html, /data-action="open-preset-wizard"/);
  assert.match(html, /data-action="edit-preset-wizard"/);
  assert.match(html, /2 steps/);
  assert.match(html, /\/api\/terminal\/presets\/test/);
});

test('Wave 1 regressions: T-01 elevated session_id guard, T-02 signal/preset scoping, UI-H6 alive-only Kill & select', async () => {
  // T-01: terminal_run_task must check validated.session_id (snake_case) for elevated session guard and lastSessionId.
  let seenReadId = '';
  /** @type {string[]} */
  const writtenIds = [];
  let sawElevatedError = false;
  let step = 0;
  const mockRouter = {
    async completeWithFallback(/** @type {any} */ req) {
      step += 1;
      if (step === 2 && JSON.stringify(req?.messages || []).match(/Elevated terminal execution is not permitted/i)) {
        sawElevatedError = true;
      }
      if (step === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'c1', name: 'terminal_write', arguments: { session_id: 'elev-1', input: 'whoami\n' } }],
          providerId: 'mock',
          model: 'mock',
        };
      }
      if (step === 2) {
        return {
          text: '',
          toolCalls: [{ id: 'c2', name: 'terminal_write', arguments: { session_id: 'norm-1', input: 'echo ok\n' } }],
          providerId: 'mock',
          model: 'mock',
        };
      }
      return { text: 'done', toolCalls: [], providerId: 'mock', model: 'mock' };
    },
  };
  const writeToolEntry = {
    name: 'terminal_write',
    description: 'Write to PTY',
    inputSchema: { type: 'object', properties: { session_id: { type: 'string' }, input: { type: 'string' } } },
    zodSchema: /** @type {any} */ ({
      safeParse: (/** @type {any} */ v) => ({ success: true, data: v }),
    }),
    handler: async (/** @type {any} */ args) => {
      writtenIds.push(args.session_id);
      return { ok: true };
    },
  };
  const toolsMap = new Map([['terminal_write', writeToolEntry]]);
  const taTools = createTerminalTaskAgentTools({
    getLlmRouter: () => /** @type {any} */ (mockRouter),
    getTaskAgentSettings: () =>
      /** @type {any} */ ({
        enabled: true,
        maxSteps: 5,
        timeoutMs: 5000,
        llmTimeoutMs: 5000,
        approvalMode: 'auto',
      }),
    getReadOnly: () => false,
    getDisabledTools: () => new Set(),
    getToolsMap: () => /** @type {any} */ (toolsMap),
    buildContext: () => ({
      requireApproval: async () => {},
      pty: {
        isElevatedSession: (/** @type {string} */ sid) => sid === 'elev-1',
        readSession: (/** @type {string} */ sid) => {
          seenReadId = sid;
          return { output: 'tail-ok' };
        },
      },
    }),
  });
  const runTask = /** @type {any} */ (taTools.find((t) => t.name === 'terminal_run_task'));
  const taskOut = await runTask.handler(
    { goal: 'test elevated block' },
    {
      requireApproval: async () => {},
      pty: {
        isElevatedSession: (/** @type {string} */ sid) => sid === 'elev-1',
        readSession: (/** @type {string} */ sid) => {
          seenReadId = sid;
          return { output: 'tail-ok' };
        },
      },
    }
  );
  // Step 1 (elev-1) was blocked by guard; Step 2 (norm-1) ran and updated lastSessionId.
  assert.deepEqual(writtenIds, ['norm-1']);
  assert.equal(sawElevatedError, true);
  assert.equal(taskOut.sessionId, 'norm-1');
  assert.equal(seenReadId, 'norm-1');
  assert.equal(taskOut.outputTail, 'tail-ok');

  // T-02: terminal_signal must enforce elevated-session check, nonGrantable, and session:<id> scopeKey;
  // terminal_delete_preset must enforce nonGrantable and preset:<id> scopeKey.
  /** @type {Array<Record<string, unknown>>} */
  const approvalCalls = [];
  const svc = new LocalTerminalService({
    enabled: true,
    approvalRequired: true,
    allowElevated: false,
    approvalQueue: /** @type {any} */ ({
      requestApproval: async (/** @type {any} */ req) => {
        approvalCalls.push(req);
        return { approved: true, reason: '' };
      },
    }),
  });
  /** @type {any} */ (svc.pty).isElevatedSession = (/** @type {string} */ sid) => sid === 'elev-sess';
  const ctx = /** @type {any} */ (svc._buildToolContext({}));
  await assert.rejects(
    () => ctx.requireApproval('terminal_signal', { session_id: 'elev-sess', signal: 'SIGKILL' }),
    /Elevated Terminal execution is disabled/i
  );
  svc.allowElevated = true;
  await ctx.requireApproval('terminal_signal', { session_id: 'elev-sess', signal: 'SIGINT' });
  await ctx.requireApproval('terminal_signal', { session_id: 'norm-sess', signal: 'SIGINT' });
  await ctx.requireApproval('terminal_delete_preset', { presetId: 'preset_abc' });
  assert.equal(approvalCalls[0].elevated, true);
  assert.equal(approvalCalls[0].grantable, false);
  assert.equal(approvalCalls[0].scopeKey, 'session:elev-sess');
  assert.equal(approvalCalls[1].grantable, false);
  assert.equal(approvalCalls[1].scopeKey, 'session:norm-sess');
  assert.equal(approvalCalls[2].grantable, false);
  assert.equal(approvalCalls[2].scopeKey, 'preset:preset_abc');

  // UI-H6: render Kill only for alive sessions and filter SSR dropdown to alive sessions.
  const html = renderTerminalDashboardView({
    services: [],
    readOnly: false,
    approvalRequired: true,
    maxSessions: 4,
    sessions: [
      {
        id: 'live-1',
        shell: 'bash',
        cwd: '/tmp',
        backend: 'pty',
        pid: 101,
        alive: true,
        exitCode: null,
        cols: 120,
        rows: 32,
        bufferedBytes: 0,
        nextOffset: 0,
        createdAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
      },
      {
        id: 'dead-1',
        shell: 'bash',
        cwd: '/tmp',
        backend: 'pty',
        pid: 102,
        alive: false,
        exitCode: 0,
        cols: 120,
        rows: 32,
        bufferedBytes: 0,
        nextOffset: 0,
        createdAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
      },
    ],
  });
  assert.match(html, /data-action="kill-session" data-sid="live-1"/);
  assert.doesNotMatch(html, /data-action="kill-session" data-sid="dead-1"/);
  const selectMatch = html.match(/<select id="xterm-session-select">([\s\S]*?)<\/select>/);
  assert.ok(selectMatch);
  assert.match(selectMatch[1], /value="live-1"/);
  assert.doesNotMatch(selectMatch[1], /value="dead-1"/);
});
