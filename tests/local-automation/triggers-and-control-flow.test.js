// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { AutomationEventTriggerManager } from '../../src/local-automation/event-trigger-manager.js';
import { validateWorkflowDefinition } from '../../src/local-automation/schema.js';
import { createAutomationTools } from '../../src/local-automation/tools.js';
import { InternalEventBus } from '../../src/shared/internal-event-bus.js';
import { waitFor } from '../helpers/test-utils.js';

test('Phase 9: WorkflowDefinitionSchema validates onErrorStepId acyclicity, retryBackoffMs, forEach & event triggers', () => {
  const valid = validateWorkflowDefinition({
    id: 'deploy-check',
    name: 'Deploy Check',
    steps: [
      {
        id: 'step_a',
        service: 'folder',
        tool: 'git_status',
        onErrorStepId: 'step_catch',
        retryBackoffMs: 500,
        forEach: { items: '{{ inputs.mounts }}', maxItems: 10, concurrency: 2 },
      },
      {
        id: 'step_catch',
        service: 'folder',
        tool: 'read_file',
      },
    ],
    triggers: {
      fileWatch: { enabled: true, mount: 'ws', debounceMs: 500 },
      downloadComplete: { enabled: true, status: 'completed' },
      connectorWebhook: { enabled: true, connectionId: 'github' },
    },
  });
  assert.equal(valid.triggers?.fileWatch?.allowUnattendedWrite, false);
  assert.equal(valid.triggers?.downloadComplete?.allowUnattendedWrite, false);
  assert.equal(valid.triggers?.connectorWebhook?.allowUnattendedWrite, false);

  // Unknown onErrorStepId rejected
  assert.throws(
    () =>
      validateWorkflowDefinition({
        id: 'bad-catch',
        name: 'Bad Catch',
        steps: [{ id: 's1', service: 'folder', tool: 'git_status', onErrorStepId: 'missing' }],
      }),
    /unknown step.*missing/
  );

  // Cyclic onErrorStepId rejected
  assert.throws(
    () =>
      validateWorkflowDefinition({
        id: 'cyclic-catch',
        name: 'Cyclic Catch',
        steps: [
          { id: 's1', service: 'folder', tool: 'git_status', onErrorStepId: 's2' },
          { id: 's2', service: 'folder', tool: 'git_status', dependsOn: ['s1'], onErrorStepId: 's1' },
        ],
      }),
    /cycle/i
  );
});

test('Phase 9: AutomationEventTriggerManager enforces debounce, self-loop suppression & fail-closed unattended writes', async () => {
  const bus = new InternalEventBus();
  /** @type {Array<{ id: string, trigger: string, allowUnattendedWrite: boolean }>} */
  const fired = [];
  const wf = validateWorkflowDefinition({
    id: 'watch-ws',
    name: 'Watch WS',
    steps: [{ id: 's1', service: 'folder', tool: 'git_status' }],
    triggers: {
      fileWatch: { enabled: true, mount: 'ws', debounceMs: 50 },
      downloadComplete: { enabled: true, status: 'completed' },
    },
  });

  const mgr = new AutomationEventTriggerManager({
    eventBus: bus,
    getWorkflows: () => [wf],
    runWorkflow: async (w, opts) => {
      fired.push({ id: w.id, trigger: opts.trigger, allowUnattendedWrite: opts.allowUnattendedWrite });
    },
    selfLoopCooldownMs: 2_000,
  });
  mgr.start();
  try {
    // Self-loop suppressed
    mgr.recordOwnOutput('watch-ws', 'ws:out.txt');
    bus.publish('file_watch', { mount: 'ws', relPath: 'out.txt' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fired.length, 0);

    // Debounced burst fires once with allowUnattendedWrite: false
    bus.publish('file_watch', { mount: 'ws', relPath: 'src/a.js' });
    bus.publish('file_watch', { mount: 'ws', relPath: 'src/b.js' });
    await waitFor(() => fired.length === 1, { timeoutMs: 1000, intervalMs: 10 });
    assert.equal(fired.length, 1);
    assert.equal(fired[0].trigger, 'file_watch');
    assert.equal(fired[0].allowUnattendedWrite, false);

    // Download complete trigger fires immediately
    bus.publish('download_complete', { id: 'dl1' });
    await waitFor(() => fired.length === 2, { timeoutMs: 1000, intervalMs: 10 });
    assert.equal(fired.length, 2);
    assert.equal(fired[1].trigger, 'download_complete');
    assert.equal(fired[1].allowUnattendedWrite, false);
  } finally {
    mgr.stop();
  }
});

test('Phase 9: automation authoring MCP tools validate, create, update, configure webhook & delete', async () => {
  /** @type {Map<string, any>} */
  const mem = new Map();
  const mockStore = /** @type {any} */ ({
    get: (/** @type {string} */ id) => mem.get(id) ?? null,
    list: () => [...mem.values()],
    upsert: async (/** @type {any} */ wf) => {
      mem.set(wf.id, wf);
      return wf;
    },
    delete: async (/** @type {string} */ id) => mem.delete(id),
  });
  const tools = createAutomationTools({
    getStore: () => mockStore,
    getRunner: () =>
      /** @type {any} */ ({ analyzeWorkflow: () => ({ requiredScopes: ['folder:read'], writeSteps: [] }) }),
    getScheduler: () => /** @type {any} */ ({}),
    isEffectiveReadOnly: () => false,
    requireApproval: async () => {},
    getPanelState: () => ({}),
  });
  /** @type {Map<string, any>} */
  const byName = new Map(tools.map((t) => [t.name, t]));

  const doc = {
    id: 'daily-check',
    name: 'Daily Check',
    steps: [{ id: 's1', service: 'folder', tool: 'git_status' }],
  };
  const valRes = /** @type {any} */ (await byName.get('automation_workflow_validate')?.handler({ document: doc }, {}));
  assert.equal(valRes.structuredContent.valid, true);

  const createRes = /** @type {any} */ (await byName.get('automation_workflow_create')?.handler({ document: doc }, {}));
  assert.equal(createRes.structuredContent.ok, true);

  const whRes = /** @type {any} */ (
    await byName
      .get('automation_webhook_configure')
      ?.handler({ workflow_id: 'daily-check', enabled: true }, { isLocalhost: true })
  );
  assert.equal(whRes.structuredContent.webhook.enabled, true);

  const delRes = /** @type {any} */ (
    await byName.get('automation_workflow_delete')?.handler({ workflow_id: 'daily-check' }, { isLocalhost: true })
  );
  assert.equal(delRes.structuredContent.deleted, true);
});
