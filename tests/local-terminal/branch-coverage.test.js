// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderTerminalDashboardView } from '../../src/local-terminal/dashboard-view.js';
import { createTerminalTaskAgentTools } from '../../src/local-terminal/task-agent.js';

describe('local-terminal branch coverage', () => {
  it('renderTerminalDashboardView covers paused, disabled, read-only, approval-off, and live/exited sessions', () => {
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

    const htmlDefault = renderTerminalDashboardView({
      services: [],
      sessions: [],
      readOnly: false,
      approvalRequired: true,
      maxSessions: 3,
    });
    assert.match(htmlDefault, /RUNNING/);
    assert.match(htmlDefault, /GATED/);
  });

  it('createTerminalTaskAgentTools covers error, read-only, disabled, watch timeout/match, and diagnose branches', async () => {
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
          maxSteps: 3,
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

    // Router missing errors
    await assert.rejects(() => runTask.handler({ goal: 'hi' }, makeCtx()), /not configured/);
    await assert.rejects(() => watchUntil.handler({ sessionId: 's1', condition: 'ok' }, makeCtx()), /not configured/);
    await assert.rejects(() => diagnose.handler({ output: 'err' }, makeCtx()), /not configured/);

    // Configure mock router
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

    // Empty goal / condition / output errors
    await assert.rejects(() => runTask.handler({ goal: '   ' }, makeCtx()), /goal is required/);
    await assert.rejects(() => watchUntil.handler({ sessionId: '', condition: 'x' }, makeCtx()), /required/);
    await assert.rejects(() => diagnose.handler({ output: '', sessionId: '' }, makeCtx()), /Provide either sessionId/);

    // terminal_watch_until matched
    turnMode = 'matched';
    const watchMatch = await watchUntil.handler(
      { sessionId: 's1', condition: 'listening', timeoutMs: 1200, pollIntervalMs: 500 },
      makeCtx()
    );
    assert.equal(watchMatch.matched, true);
    assert.equal(watchMatch.status, 'matched');

    // terminal_watch_until timeout
    turnMode = 'waiting';
    const watchTimeout = await watchUntil.handler(
      { sessionId: 's1', condition: 'never', timeoutMs: 1000, pollIntervalMs: 900 },
      makeCtx()
    );
    assert.equal(watchTimeout.matched, false);
    assert.equal(watchTimeout.status, 'timeout');

    // terminal_diagnose_failure JSON + sessionId read + plain fallback
    turnMode = 'json';
    const diagJson = await diagnose.handler({ sessionId: 's1', command: 'npm test', exitCode: 1 }, makeCtx());
    assert.equal(diagJson.rootCause, 'missing file');
    turnMode = 'plain';
    const diagPlain = await diagnose.handler({ output: 'boom' }, makeCtx());
    assert.equal(diagPlain.category, 'unknown');
    assert.equal(diagPlain.rootCause, 'raw diagnosis text');

    // terminal_run_task with tool loop completion
    disabled.add('terminal_exec');
    toolsMap.set('terminal_list', {
      name: 'terminal_list',
      description: 'list',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ sessions: [] }),
    });
    readOnly = true;
    const taskRes = await runTask.handler(
      { goal: 'check status', sessionId: 's1', cwd: '/tmp', shell: 'sh' },
      makeCtx()
    );
    assert.ok(typeof taskRes.summary === 'string');
    assert.equal(taskRes.sessionId, 's1');
  });
});
