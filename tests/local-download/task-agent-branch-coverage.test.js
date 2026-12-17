// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDownloadTaskAgentTools } from '../../src/local-download/task-agent.js';

describe('local-download task-agent branch coverage', () => {
  it('covers read-only, missing router, empty task, missing approvalQueue, denied approval, and loop execution', async () => {
    let readOnly = true;
    /** @type {any} */
    let router = null;
    /** @type {Set<string>} */
    const disabled = new Set();
    /** @type {Map<string, any>} */
    const toolsMap = new Map();

    const tools = createDownloadTaskAgentTools({
      getLlmRouter: () => router,
      getTaskAgentSettings: () =>
        /** @type {any} */ ({
          enabled: true,
          maxSteps: 3,
          timeoutMs: 2000,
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
      buildContext: () => ({}),
    });

    const runTask = /** @type {any} */ (tools.find((t) => t.name === 'download_run_task'));

    await assert.rejects(() => runTask.handler({ task: 'dl' }, {}), /Read-Only mode/);
    readOnly = false;

    await assert.rejects(() => runTask.handler({ task: 'dl' }, {}), /not configured/);

    router = {
      completeWithFallback: async () => ({
        text: 'Done',
        toolCalls: [],
        providerId: 'mock',
        model: 'm1',
      }),
    };

    await assert.rejects(() => runTask.handler({ task: '   ' }, {}), /task is required/);
    await assert.rejects(() => runTask.handler({ task: 'dl' }, {}), /approval queue is required/);
    await assert.rejects(
      () => runTask.handler({ task: 'dl' }, { requestApproval: async () => ({ approved: false, reason: 'nope' }) }),
      /Approval denied.*nope/
    );

    disabled.add('download_video');
    toolsMap.set('download_status', {
      name: 'download_status',
      description: 'status',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ state: 'running' }),
    });

    const res = await runTask.handler(
      { task: 'check status', maxSteps: 2 },
      { requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(res.summary, 'Done');
    assert.equal(res.steps, 1);
  });
});
