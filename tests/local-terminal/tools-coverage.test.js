// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTerminalTools } from '../../src/local-terminal/tools.js';

describe('local-terminal/tools.js coverage', () => {
  it('createTerminalTools exposes terminal tools and enforces Read-Only on mutations', async () => {
    const tools = createTerminalTools();
    const map = new Map(tools.map((t) => [t.name, t]));
    /** @param {string} name */
    const getTool = (name) => {
      const t = map.get(name);
      assert.ok(t, `Missing tool ${name}`);
      return t;
    };

    const roCtx = /** @type {any} */ ({
      getTerminalSecurity: () => ({ readOnly: true }),
      pty: {
        listSessions: () => [],
        getSession: () => null,
      },
      requireApproval: async () => {
        throw new Error('Read-Only mode');
      },
      recordAudit: () => {},
    });

    const listRes = /** @type {any} */ (await getTool('terminal_list').handler({}, roCtx));
    assert.ok(listRes);

    await assert.rejects(() => getTool('terminal_create').handler({}, roCtx), /Read-Only/i);
    await assert.rejects(
      () => getTool('terminal_write').handler({ sessionId: 's1', data: 'ls\n' }, roCtx),
      /Read-Only/i
    );
  });
});
