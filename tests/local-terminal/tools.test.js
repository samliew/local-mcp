// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTerminalTools } from '../../src/local-terminal/tools.js';

/**
 * @returns {{
 *   calls: Array<{ method: string, args: unknown[] }>,
 *   approvals: Array<{ tool: string, args: Record<string, unknown> }>,
 *   ctx: any,
 * }}
 */
function makeMockContext() {
  /** @type {Array<{ method: string, args: unknown[] }>} */
  const calls = [];
  /** @type {Array<{ tool: string, args: Record<string, unknown> }>} */
  const approvals = [];

  const ctx = {
    pty: {
      listSessions: () => {
        calls.push({ method: 'listSessions', args: [] });
        return [{ id: 's1', alive: true }];
      },
      readSession: (/** @type {string} */ id, /** @type {unknown} */ opts) => {
        calls.push({ method: 'readSession', args: [id, opts] });
        return { id, output: 'hello', nextOffset: 5, truncated: false, alive: true };
      },
      createSession: async (/** @type {unknown} */ opts) => {
        calls.push({ method: 'createSession', args: [opts] });
        return { id: 's2', shell: 'sh', cwd: '/tmp', backend: 'pty', alive: true };
      },
      writeSession: async (
        /** @type {string} */ id,
        /** @type {string} */ input,
        /** @type {number} */ waitMs,
        /** @type {boolean} */ strip
      ) => {
        calls.push({ method: 'writeSession', args: [id, input, waitMs, strip] });
        return { id, output: 'ok', nextOffset: 2, truncated: false, alive: true };
      },
      resizeSession: (/** @type {string} */ id, /** @type {number} */ cols, /** @type {number} */ rows) => {
        calls.push({ method: 'resizeSession', args: [id, cols, rows] });
        return { id, cols, rows };
      },
      killSession: async (/** @type {string} */ id) => {
        calls.push({ method: 'killSession', args: [id] });
        return { id, killed: true };
      },
      execOneShot: async (/** @type {string} */ command, /** @type {unknown} */ opts) => {
        calls.push({ method: 'execOneShot', args: [command, opts] });
        return { command, exitCode: 0, timedOut: false, output: 'done' };
      },
    },
    requireApproval: async (/** @type {string} */ tool, /** @type {Record<string, unknown>} */ args) => {
      approvals.push({ tool, args });
    },
  };

  return { calls, approvals, ctx };
}

test('createTerminalTools returns all 12 expected tools with valid schemas', () => {
  const tools = createTerminalTools();
  assert.equal(tools.length, 12);
  const names = tools.map((t) => t.name);
  assert.deepEqual(names, [
    'terminal_list',
    'terminal_read',
    'terminal_create',
    'terminal_write',
    'terminal_resize',
    'terminal_kill',
    'terminal_exec',
    'terminal_run_preset',
    'terminal_create_preset',
    'terminal_run_checks',
    'terminal_read_batch',
    'terminal_exec_batch',
  ]);
  for (const t of tools) {
    assert.ok(t.zodSchema);
    assert.ok(t.inputSchema);
    assert.ok(t.outputSchema);
    assert.equal(typeof t.handler, 'function');
  }
});

test('createTerminalTools handlers delegate to ctx.pty and enforce requireApproval on write/exec tools', async () => {
  const tools = new Map(createTerminalTools().map((t) => [t.name, t]));
  const { calls, approvals, ctx } = makeMockContext();

  await tools.get('terminal_list')?.handler({}, ctx);
  await tools.get('terminal_read')?.handler({ sessionId: 's1', offset: 0, maxChars: 100, stripAnsi: false }, ctx);
  await tools.get('terminal_create')?.handler({ shell: 'bash', cwd: '/tmp', cols: 80, rows: 24 }, ctx);
  await tools.get('terminal_write')?.handler({ sessionId: 's1', input: 'ls\n', waitMs: 50, stripAnsi: true }, ctx);
  await tools.get('terminal_resize')?.handler({ sessionId: 's1', cols: 100, rows: 30 }, ctx);
  await tools.get('terminal_kill')?.handler({ sessionId: 's1' }, ctx);
  await tools
    .get('terminal_exec')
    ?.handler({ command: 'echo hi', cwd: '/tmp', timeoutMs: 1000, stripAnsi: false }, ctx);

  assert.deepEqual(
    approvals.map((a) => a.tool),
    ['terminal_create', 'terminal_write', 'terminal_exec']
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ['listSessions', 'readSession', 'createSession', 'writeSession', 'resizeSession', 'killSession', 'execOneShot']
  );
  assert.deepEqual(calls[1].args, ['s1', { offset: 0, maxChars: 100, strip: false }]);
});

test('createTerminalTools aborts without calling ctx.pty when requireApproval rejects', async () => {
  const tools = new Map(createTerminalTools().map((t) => [t.name, t]));
  const { calls, ctx } = makeMockContext();
  ctx.requireApproval = async () => {
    throw new Error('denied');
  };

  for (const name of ['terminal_create', 'terminal_write', 'terminal_exec']) {
    await assert.rejects(
      () =>
        /** @type {any} */ (tools.get(name)).handler(
          { sessionId: 's1', command: 'ls', input: 'x', cols: 80, rows: 24 },
          ctx
        ),
      /denied/
    );
  }
  assert.equal(calls.length, 0);
});

test('createTerminalTools handlers handle omitted optional arguments with defaults', async () => {
  const tools = new Map(createTerminalTools().map((t) => [t.name, t]));
  const { calls, ctx } = makeMockContext();

  await tools.get('terminal_read')?.handler({ sessionId: 's1' }, ctx);
  await tools.get('terminal_create')?.handler({}, ctx);
  await tools.get('terminal_write')?.handler({ sessionId: 's1', input: 'pwd\n' }, ctx);
  await tools.get('terminal_exec')?.handler({ command: 'pwd' }, ctx);

  assert.deepEqual(calls[0].args, ['s1', { offset: undefined, maxChars: undefined, strip: true }]);
  assert.deepEqual(calls[1].args, [{ shell: undefined, cwd: undefined, cols: undefined, rows: undefined }]);
  assert.equal(calls[3].method, 'execOneShot');
});

test('createTerminalTools enforces Read-Only on mutations while allowing terminal_list', async () => {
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
  await assert.rejects(() => getTool('terminal_write').handler({ sessionId: 's1', data: 'ls\n' }, roCtx), /Read-Only/i);
});

test('terminal_read_batch reads multiple sessions, captures errors, and enforces maxTotalChars', async () => {
  const tools = new Map(createTerminalTools().map((t) => [t.name, t]));
  const { ctx } = makeMockContext();
  ctx.pty.readSession = (/** @type {string} */ id, /** @type {{ maxChars?: number }} */ opts) => {
    if (id === 'missing') throw new Error('Session not found');
    const text = 'x'.repeat(Math.min(600, opts?.maxChars ?? 600));
    return { id, output: text, nextOffset: text.length, truncated: text.length < 600, alive: true };
  };

  const res = /** @type {any} */ (
    await tools.get('terminal_read_batch')?.handler(
      {
        sessions: [{ sessionId: 's1' }, { sessionId: 'missing' }, { sessionId: 's2' }, { sessionId: 's3' }],
        maxTotalChars: 1024,
      },
      ctx
    )
  );
  assert.equal(res.results.length, 4);
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[0].output.length, 600);
  assert.equal(res.results[1].ok, false);
  assert.match(res.results[1].error, /not found/i);
  assert.equal(res.results[2].ok, true);
  assert.equal(res.results[2].output.length, 424);
  assert.equal(res.results[3].ok, false);
  assert.match(res.results[3].error, /budget exceeded/i);
  assert.equal(res.totalChars, 1024);
  assert.equal(res.truncated, true);
});

test('terminal_exec_batch supports concurrent execution, stopOnError, and approval enforcement', async () => {
  const tools = new Map(createTerminalTools().map((t) => [t.name, t]));
  const { approvals, ctx } = makeMockContext();
  ctx.pty.execOneShot = async (/** @type {string} */ cmd) => {
    if (cmd === 'fail') return { command: cmd, exitCode: 1, timedOut: false, output: 'err' };
    if (cmd === 'throw') throw new Error('spawn failed');
    return { command: cmd, exitCode: 0, timedOut: false, output: `ok:${cmd}` };
  };

  const batchRes = /** @type {any} */ (
    await tools.get('terminal_exec_batch')?.handler(
      {
        commands: [{ command: 'a' }, { command: 'fail' }, { command: 'throw' }],
        concurrency: 2,
      },
      ctx
    )
  );
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].tool, 'terminal_exec_batch');
  assert.equal(batchRes.succeeded, 1);
  assert.equal(batchRes.failed, 2);
  assert.equal(batchRes.stoppedEarly, false);

  const stopRes = /** @type {any} */ (
    await tools.get('terminal_exec_batch')?.handler(
      {
        commands: [{ command: 'a' }, { command: 'fail' }, { command: 'b' }],
        stopOnError: true,
      },
      ctx
    )
  );
  assert.equal(stopRes.succeeded, 1);
  assert.equal(stopRes.failed, 1);
  assert.equal(stopRes.stoppedEarly, true);
  assert.equal(stopRes.results.length, 2);
});
