// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalTerminalService, MCP_APP_TERMINAL_PANEL_URI } from '../../src/local-terminal/service.js';
import { createTerminalTaskAgentTools } from '../../src/local-terminal/task-agent.js';

/**
 * @returns {any}
 */
function makeMinimalServiceDeps() {
  return {
    settingsStore: {
      get: () => ({
        readOnlyMode: false,
        services: {
          terminal: {
            enabled: true,
            readOnly: false,
            requireApproval: false,
            allowedShells: [],
            taskAgent: { enabled: true },
          },
        },
      }),
    },
    auditLog: { record: async () => {} },
    approvalQueue: { requestApproval: async () => true },
    tokenStore: { verifyToken: () => ({ valid: true, scopes: ['terminal:read', 'terminal:write'] }) },
    llmRouter: { chat: async () => ({ content: 'ok' }) },
  };
}

test('LocalTerminalService exposes status, telemetry, capabilities, and _handleExtendedRpc', async () => {
  const svc = new LocalTerminalService(makeMinimalServiceDeps());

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

  // resources/list
  const listRes = /** @type {any} */ (await svc._handleExtendedRpc(1, 'resources/list', {}, auth));
  assert.ok(listRes);
  assert.ok(Array.isArray(listRes.result?.resources));
  assert.ok(listRes.result.resources.some((/** @type {any} */ r) => r.uri === MCP_APP_TERMINAL_PANEL_URI));

  // resources/read unknown URI
  const readUnknown = await svc._handleExtendedRpc(2, 'resources/read', { uri: 'terminal://unknown' }, auth);
  assert.ok(readUnknown?.error);

  // resources/subscribe & unsubscribe
  await svc._handleExtendedRpc(3, 'resources/subscribe', { uri: 'terminal://session/missing/output' }, auth);
  await svc._handleExtendedRpc(4, 'resources/unsubscribe', { uri: 'terminal://session/missing/output' }, auth);

  // unknown method returns undefined
  const unknownRes = await svc._handleExtendedRpc(5, 'unknown/method', {}, auth);
  assert.equal(unknownRes, undefined);

  await svc.stop();
});

test('createTerminalTaskAgentTools handles terminal_diagnose_failure and terminal_run_task', async () => {
  const tools = new Map(
    createTerminalTaskAgentTools({
      getLlmRouter: () =>
        /** @type {any} */ ({
          completeWithFallback: async () => ({ text: 'diagnosis: missing file' }),
        }),
      getTaskAgentSettings: () => /** @type {any} */ ({ enabled: true, maxIterations: 3 }),
      getToolsMap: () => new Map(),
      buildContext: () => ({}),
    }).map((t) => [t.name, t])
  );

  assert.ok(tools.has('terminal_run_task'));
  assert.ok(tools.has('terminal_watch_until'));
  assert.ok(tools.has('terminal_diagnose_failure'));

  const diag = await tools
    .get('terminal_diagnose_failure')
    ?.handler(
      { command: 'npm test', exitCode: 1, output: 'ENOENT: no such file' },
      /** @type {any} */ ({ signal: new AbortController().signal })
    );
  assert.ok(diag);
});
