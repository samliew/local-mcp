// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OperatorAssistant } from '../../src/shared/operator-assistant.js';
import { redactAssistantText } from '../../src/shared/operator-assistant-tools.js';
import { createTempDir } from '../helpers/test-utils.js';

function createMockController() {
  /** @type {any[]} */
  const calls = [];
  return {
    calls,
    getStatusSnapshot: async () => ({
      version: '1.8.0',
      proxy: { port: 8932, paused: false },
      dashboard: { port: 8933 },
      settings: { readOnlyMode: false },
      tunnel: { enabled: false, provider: 'tailscale', state: 'stopped' },
      approvals: { pending: [] },
      services: [
        { id: 'browser', name: 'Local Browser', enabled: true, state: 'running', readOnly: false },
        { id: 'folder', name: 'Local Folder', enabled: true, state: 'running', readOnly: true },
      ],
    }),
    getUpdateStatus: () => ({ currentVersion: '1.8.0', latestVersion: '1.8.0', updateAvailable: false }),
    /** @param {string} id @param {boolean} enabled */
    setServiceEnabled: async (id, enabled) => calls.push(['setServiceEnabled', id, enabled]),
    /** @param {string} id */
    restartService: async (id) => calls.push(['restartService', id]),
    /** @param {any} opts */
    runSelfRepair: async (opts) => {
      calls.push(['runSelfRepair', opts]);
      return { ok: true };
    },
    /** @param {string} dirPath @param {boolean} readOnly */
    addFolderMount: async (dirPath, readOnly) => calls.push(['addFolderMount', dirPath, readOnly]),
    /** @param {string} name */
    removeFolderMount: async (name) => calls.push(['removeFolderMount', name]),
    requestShutdown: async () => calls.push(['requestShutdown']),
    /** @param {boolean} paused */
    setPaused: async (paused) => calls.push(['setPaused', paused]),
  };
}

describe('OperatorAssistant', () => {
  it('handles offline slash commands and no-LLM fallback guide cleanly', async () => {
    const dir = await createTempDir('lmcp-asst-slash-');
    const controller = createMockController();
    const assistant = new OperatorAssistant({ dataDir: dir, mode: 'daemon', controller });

    const help = await assistant.chat('/help');
    assert.match(help.assistantEntry.content, /\/status/);

    const status = await assistant.chat('/status');
    assert.match(status.assistantEntry.content, /Local Browser/);

    const version = await assistant.chat('/version');
    assert.match(version.assistantEntry.content, /Local MCP v/);

    const setup = await assistant.chat('/setup cursor');
    assert.match(setup.assistantEntry.content, /Connection Setup \(cursor\)/);

    const noLlm = await assistant.chat('Why is my browser slow?');
    assert.match(noLlm.assistantEntry.content, /No local or cloud LLM provider/);

    const cleared = await assistant.chat('/clear');
    assert.match(cleared.assistantEntry.content, /cleared/i);
  });

  it('queues confirmation-gated mutations and enforces maintenance authorization', async () => {
    const dir = await createTempDir('lmcp-asst-confirm-');
    const controller = createMockController();

    let turn = 0;
    const mockLlmRouter = /** @type {any} */ ({
      resolveCandidates: async () => [{ id: 'ollama', name: 'Ollama', kind: 'local', model: 'qwen2.5' }],
      completeWithFallback: async () => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'tc1', name: 'restart_service', arguments: { serviceId: 'browser' } },
              { id: 'tc2', name: 'shutdown_daemon', arguments: {} },
              { id: 'tc3', name: 'add_folder_mount', arguments: { path: '/tmp/docs', readOnly: true } },
            ],
            providerId: 'ollama',
            providerName: 'Ollama',
            kind: 'local',
            model: 'qwen2.5',
            latencyMs: 5,
            fellBack: false,
            attempts: [],
          };
        }
        return {
          text: 'I queued those actions for your confirmation.',
          toolCalls: [],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen2.5',
          latencyMs: 5,
          fellBack: false,
          attempts: [],
        };
      },
    });

    /** @type {any[]} */
    const progressEvents = [];
    const assistant = new OperatorAssistant({ dataDir: dir, mode: 'daemon', controller, llmRouter: mockLlmRouter });
    const res = await assistant.chat('Restart browser, mount /tmp/docs read-only, and shut down', {
      onProgress: (ev) => progressEvents.push(ev),
    });

    assert.equal(res.proposals.length, 3);
    assert.equal(controller.calls.length, 0);
    assert.ok(progressEvents.some((e) => e.type === 'proposal'));

    // Normal proposal executes on confirmation
    const restartProp = res.proposals.find((p) => p.tool === 'restart_service');
    assert.ok(restartProp);
    const execRestart = await assistant.confirmAction(restartProp.actionId, true, { canRunMaintenance: false });
    assert.equal(execRestart.status, 'executed');
    assert.deepEqual(controller.calls[0], ['restartService', 'browser']);

    // High-risk mount proposal
    const mountProp = res.proposals.find((p) => p.tool === 'add_folder_mount');
    assert.equal(mountProp?.risk, 'high');
    const cancelMount = await assistant.confirmAction(mountProp.actionId, false, { canRunMaintenance: true });
    assert.equal(cancelMount.status, 'cancelled');

    // Maintenance-gated shutdown rejected without maintenance auth, then allowed with it
    const shutProp = res.proposals.find((p) => p.tool === 'shutdown_daemon');
    assert.equal(shutProp?.risk, 'high');
    assert.equal(shutProp?.requiresMaintenance, true);
    const denied = await assistant.confirmAction(shutProp.actionId, true, { canRunMaintenance: false });
    assert.equal(denied.status, 'forbidden');
    const allowed = await assistant.confirmAction(shutProp.actionId, true, { canRunMaintenance: true });
    assert.equal(allowed.status, 'executed');
  });

  it('supports read-only MCP playground bridge and blocks mutating MCP tools', async () => {
    const dir = await createTempDir('lmcp-asst-pg-');
    const controller = createMockController();
    const mockRegistry = /** @type {any} */ ({
      /** @param {string} id */
      get: (id) =>
        id === 'folder'
          ? {
              scopes: ['folder:read'],
              getStatus: () => ({ enabled: true, state: 'running' }),
              /** @param {any} rpc */
              _dispatchRpc: async (rpc) => ({
                jsonrpc: '2.0',
                id: rpc.id,
                result: { content: [{ type: 'text', text: 'files: a.txt, b.txt' }] },
              }),
            }
          : null,
    });
    const collectPlaygroundTools = async () => [
      { service: 'folder', name: 'folder_list', description: 'List files', annotations: { readOnlyHint: true } },
      { service: 'folder', name: 'folder_delete', description: 'Delete file', annotations: { readOnlyHint: false } },
    ];

    let step = 0;
    const mockLlmRouter = /** @type {any} */ ({
      resolveCandidates: async () => [{ id: 'ollama', name: 'Ollama', kind: 'local', model: 'qwen2.5' }],
      completeWithFallback: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 't1', name: 'list_mcp_tools', arguments: { serviceId: 'folder' } },
              {
                id: 't2',
                name: 'invoke_readonly_mcp_tool',
                arguments: { serviceId: 'folder', toolName: 'folder_list' },
              },
              {
                id: 't3',
                name: 'invoke_readonly_mcp_tool',
                arguments: { serviceId: 'folder', toolName: 'folder_delete' },
              },
            ],
            providerId: 'ollama',
            providerName: 'Ollama',
            kind: 'local',
            model: 'qwen2.5',
            latencyMs: 5,
            fellBack: false,
            attempts: [],
          };
        }
        return {
          text: 'Read-only folder_list succeeded; folder_delete was blocked.',
          toolCalls: [],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen2.5',
          latencyMs: 5,
          fellBack: false,
          attempts: [],
        };
      },
    });

    const assistant = new OperatorAssistant({
      dataDir: dir,
      mode: 'daemon',
      controller,
      registry: mockRegistry,
      llmRouter: mockLlmRouter,
      collectPlaygroundTools,
    });
    const res = await assistant.chat('Test folder tools');
    assert.equal(res.assistantEntry.toolSteps?.length, 3);
    assert.equal(res.assistantEntry.toolSteps?.[0].ok, true);
    assert.equal(res.assistantEntry.toolSteps?.[1].ok, true);
    assert.equal(res.assistantEntry.toolSteps?.[2].ok, false);
  });

  it('redacts bearer tokens and path tokens from assistant text', () => {
    const out = redactAssistantText(
      'Authorization: Bearer supersecrettoken123456 url=http://127.0.0.1:8932/mcp/abcdef1234567890abcdef'
    );
    assert.doesNotMatch(out, /supersecrettoken123456/);
    assert.doesNotMatch(out, /abcdef1234567890abcdef/);
  });
});
