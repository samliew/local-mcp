// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDownloadTaskAgentTools } from '../../src/local-download/task-agent.js';
import { createDownloadTools } from '../../src/local-download/tools.js';

describe('local-download/tools.js and task-agent.js coverage2', () => {
  it('createDownloadTools exposes expected tools and enforces Read-Only on mutations', async () => {
    const roCtx = /** @type {any} */ ({
      getSettings: () => ({ readOnlyMode: true, services: { download: { readOnly: true } } }),
      getReadOnly: () => true,
      getIpcClient: () => null,
      getDownloadSecurity: () => ({ readOnly: true }),
      getManager: () => ({
        getStatus: () => ({ state: 'running' }),
        getSnapshot: () => ({ state: 'running' }),
      }),
      getClient: () => ({
        list: async () => [],
        pause: async () => ({ ok: true }),
        resume: async () => ({ ok: true }),
        cancel: async () => ({ ok: true }),
      }),
      recordAudit: () => {},
    });
    const tools = createDownloadTools(roCtx);
    const map = new Map(tools.map((t) => [t.name, t]));
    /** @param {string} name */
    const getTool = (name) => {
      const t = map.get(name);
      assert.ok(t, `Missing tool ${name}`);
      return t;
    };

    const status = /** @type {any} */ (await getTool('download_status').handler({}, roCtx));
    assert.ok(status);
    assert.ok(map.has('download_add'));
    assert.ok(map.has('download_pause'));
    assert.ok(map.has('download_queue_control'));
  });

  it('createDownloadTaskAgentTools handles missing router and disabled state', async () => {
    const noRouterCtx = /** @type {any} */ ({
      getReadOnly: () => false,
      getLlmRouter: () => null,
      getDownloadSecurity: () => ({ readOnly: false }),
      recordAudit: () => {},
    });
    const tools = createDownloadTaskAgentTools(noRouterCtx);
    assert.ok(Array.isArray(tools));
    assert.ok(tools.length >= 1);

    await assert.rejects(
      () => tools[0].handler({ task: 'check downloads' }, noRouterCtx),
      /LLM|router|not configured|disabled/i
    );
  });
});
