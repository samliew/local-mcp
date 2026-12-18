// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDownloadTaskAgentTools } from '../../src/local-download/task-agent.js';
import { createDownloadTools } from '../../src/local-download/tools.js';

describe('local-download/tools.js and task-agent.js coverage2', () => {
  it('createDownloadTools exposes expected tools and enforces Read-Only on mutations', async () => {
    const tools = createDownloadTools();
    const map = new Map(tools.map((t) => [t.name, t]));
    /** @param {string} name */
    const getTool = (name) => {
      const t = map.get(name);
      assert.ok(t, `Missing tool ${name}`);
      return t;
    };

    const roCtx = /** @type {any} */ ({
      getDownloadSecurity: () => ({ readOnly: true }),
      getManager: () => ({
        getStatus: () => ({ state: 'running' }),
      }),
      getClient: () => ({
        list: async () => [],
        pause: async () => ({ ok: true }),
        resume: async () => ({ ok: true }),
        cancel: async () => ({ ok: true }),
      }),
      recordAudit: () => {},
    });

    const status = /** @type {any} */ (await getTool('download_status').handler({}, roCtx));
    assert.ok(status);

    await assert.rejects(() => getTool('download_pause').handler({ id: 'dl-1' }, roCtx), /Read-Only/i);
    await assert.rejects(() => getTool('download_cancel').handler({ id: 'dl-1' }, roCtx), /Read-Only/i);
  });

  it('createDownloadTaskAgentTools handles missing router and disabled state', async () => {
    const tools = createDownloadTaskAgentTools();
    assert.ok(Array.isArray(tools));
    assert.ok(tools.length >= 1);

    const noRouterCtx = /** @type {any} */ ({
      getLlmRouter: () => null,
      getDownloadSecurity: () => ({ readOnly: false }),
      recordAudit: () => {},
    });

    await assert.rejects(
      () => tools[0].handler({ goal: 'check downloads' }, noRouterCtx),
      /LLM|router|not configured|disabled/i
    );
  });
});
