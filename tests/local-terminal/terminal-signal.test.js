// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTerminalTools } from '../../src/local-terminal/tools.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('local-terminal Wave 4 tool (terminal_signal)', () => {
  it('validates schema and sends allowed signals with approval', async (t) => {
    await createTempDir('lmcp-w4-term-', t);
    const tool = createTerminalTools().find((entry) => entry.name === 'terminal_signal');
    assert.ok(tool);
    assert.equal(tool.category, 'write');
    assert.equal(tool.requiredScope, 'terminal:write');
    assert.equal(tool.readOnlyAllowed, false);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });

    for (const sig of ['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGHUP', 'SIGTSTP', 'SIGCONT']) {
      assert.equal(tool.zodSchema?.safeParse({ sessionId: 's1', signal: sig }).success, true);
    }
    assert.equal(tool.zodSchema?.safeParse({ sessionId: 's1', signal: 'SIGUSR1' }).success, false);

    /** @type {Array<{ tool: string, args: unknown }>} */
    const approvals = [];
    /** @type {Array<{ id: string, signal: string }>} */
    const sent = [];
    const ctx = {
      getSecurity: () => ({ readOnly: false }),
      requireApproval: async (/** @type {string} */ name, /** @type {unknown} */ args) => {
        approvals.push({ tool: name, args });
      },
      pty: {
        signalSession: async (/** @type {string} */ id, /** @type {string} */ signal) => {
          sent.push({ id, signal });
          return { signaled: true, pid: 4242, signal };
        },
      },
    };

    const res = /** @type {any} */ (await tool.handler({ sessionId: 's1', signal: 'SIGINT' }, ctx));
    assert.deepEqual(res, { ok: true, sessionId: 's1', signal: 'SIGINT', signaled: true });
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].tool, 'terminal_signal');
    assert.deepEqual(sent, [{ id: 's1', signal: 'SIGINT' }]);
  });

  it('blocks terminal_signal when read-only mode is active', async (t) => {
    await createTempDir('lmcp-w4-term-ro-', t);
    const tool = createTerminalTools().find((entry) => entry.name === 'terminal_signal');
    assert.ok(tool);

    let called = false;
    const ctx = {
      getSecurity: () => ({ readOnly: true }),
      requireApproval: async () => {},
      pty: {
        signalSession: async () => {
          called = true;
          return { signaled: true };
        },
      },
    };

    await assert.rejects(() => tool.handler({ sessionId: 's1', signal: 'SIGTERM' }, ctx), /Read-Only Mode/i);
    assert.equal(called, false);
  });
});
