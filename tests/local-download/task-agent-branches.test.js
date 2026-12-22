// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { createDownloadTaskAgentTools } from '../../src/local-download/task-agent.js';

describe('local-download task-agent branch coverage', () => {
  /**
   * Builds a mock harness for `download_run_task`.
   *
   * @param {{ readOnly?: boolean, hasLlm?: boolean, disabled?: string[], toolCalls?: Array<{ name: string, arguments: Record<string, unknown> }> }} [opts]
   */
  function makeHarness(opts = {}) {
    let readOnly = opts.readOnly ?? false;
    let disabled = new Set(opts.disabled ?? []);
    let turn = 0;

    const llmRouter =
      opts.hasLlm === false
        ? null
        : /** @type {any} */ ({
            completeWithFallback: async () => {
              turn += 1;
              const planned = opts.toolCalls?.[turn - 1];
              if (planned) {
                return {
                  text: '',
                  toolCalls: [{ id: `tc_${turn}`, name: planned.name, arguments: planned.arguments }],
                  providerId: 'mock',
                  providerName: 'Mock',
                  kind: 'local',
                  model: 'mock-1',
                  latencyMs: 5,
                };
              }
              return {
                text: 'All done.',
                toolCalls: [],
                providerId: 'mock',
                providerName: 'Mock',
                kind: 'local',
                model: 'mock-1',
                latencyMs: 5,
              };
            },
          });

    const toolsMap = new Map();
    toolsMap.set('download_status', {
      name: 'download_status',
      description: 'Status',
      inputSchema: { type: 'object', properties: {} },
      zodSchema: z.object({}).strict(),
      handler: async () => ({ sidecarState: 'running' }),
    });
    toolsMap.set('download_add', {
      name: 'download_add',
      description: 'Add',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
      zodSchema: z.object({ url: z.string().min(1) }),
      handler: async (/** @type {any} */ a, /** @type {any} */ c) => {
        const appr = await c.requestApproval('download_add', {
          url: a.url,
          protocol: a.url.startsWith('magnet:') ? 'magnet:' : 'https:',
        });
        if (!appr.approved) throw new Error(`Inner denied: ${appr.reason}`);
        return { ok: true, id: 1 };
      },
    });
    toolsMap.set('download_video', {
      name: 'download_video',
      description: 'Video',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
      handler: async (/** @type {any} */ a, /** @type {any} */ c) => {
        const appr = await c.requestApproval('download_video', { url: a.url });
        return { ok: appr.approved };
      },
    });

    const tools = createDownloadTaskAgentTools({
      getLlmRouter: () => llmRouter,
      getTaskAgentSettings: () => /** @type {any} */ ({ timeoutMs: 10_000, llmTimeoutMs: 5_000, maxSteps: 10 }),
      getReadOnly: () => readOnly,
      getDisabledTools: () => disabled,
      getToolsMap: () => /** @type {any} */ (toolsMap),
      buildContext: () => ({}),
    });
    return {
      runTask: /** @type {any} */ (tools[0]),
      setReadOnly: (/** @type {boolean} */ v) => {
        readOnly = v;
      },
      setDisabled: (/** @type {string[]} */ list) => {
        disabled = new Set(list);
      },
    };
  }

  it('covers Read-Only, missing LLM, empty task, approval denial, and TOCTOU Read-Only flip', async () => {
    const hRo = makeHarness({ readOnly: true });
    await assert.rejects(() => hRo.runTask.handler({ task: 'check' }, {}), /Read-Only/i);

    const hNoLlm = makeHarness({ hasLlm: false });
    await assert.rejects(() => hNoLlm.runTask.handler({ task: 'check' }, {}), /not configured/i);

    const h = makeHarness();
    await assert.rejects(() => h.runTask.handler({ task: '   ' }, {}), /task is required/i);
    await assert.rejects(() => h.runTask.handler({ task: 'check' }, {}), /approval queue is required/i);
    await assert.rejects(
      () => h.runTask.handler({ task: 'check' }, { requestApproval: async () => ({ approved: false, reason: 'no' }) }),
      /Approval denied.*no/
    );

    // TOCTOU: Read-Only enabled during approval
    await assert.rejects(
      () =>
        h.runTask.handler(
          { task: 'check' },
          {
            requestApproval: async () => {
              h.setReadOnly(true);
              return { approved: true };
            },
          }
        ),
      /now in Read-Only mode/i
    );
  });

  it('covers inner tool loop: permitted, Zod validation failure, non-permitted, disabled, high-risk vs low-risk approval', async () => {
    const h = makeHarness({
      disabled: ['download_pause'],
      toolCalls: [
        { name: 'download_status', arguments: {} },
        { name: 'download_add', arguments: { url: 'https://example.com/a.zip' } },
        { name: 'download_add', arguments: { url: 'magnet:?xt=urn:btih:1234' } },
        { name: 'download_video', arguments: { url: 'https://example.com/v' } },
        { name: 'download_add', arguments: { url: '' } },
        { name: 'download_remove', arguments: { ids: [1] } },
        { name: 'download_pause', arguments: { ids: [1] } },
        { name: 'download_list', arguments: {} },
      ],
    });

    const res = await h.runTask.handler(
      { task: 'Run download workflow', maxSteps: 12 },
      {
        requestApproval: async () => ({ approved: true }),
        reportProgress: () => {},
      }
    );
    assert.equal(res.summary, 'All done.');
    assert.ok(res.steps >= 1);
  });
});
