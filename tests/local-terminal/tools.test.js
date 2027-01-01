// @ts-check
import assert from 'node:assert/strict';
import { test, describe, it } from 'node:test';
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
      signalSession: async (/** @type {string} */ id, /** @type {string} */ signal) => {
        calls.push({ method: 'signalSession', args: [id, signal] });
        return { signaled: true, pid: 12345, signal };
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

test('createTerminalTools returns expected tools with valid schemas', () => {
  const tools = createTerminalTools();
  const names = tools.map((t) => t.name);
  assert.deepEqual(names, [
    'terminal_list',
    'terminal_read',
    'terminal_create',
    'terminal_write',
    'terminal_resize',
    'terminal_kill',
    'terminal_signal',
    'terminal_exec',
    'terminal_run_preset',
    'terminal_create_preset',
    'terminal_run_checks',
    'terminal_read_batch',
    'terminal_exec_batch',
    'terminal_list_presets',
    'terminal_delete_preset',
    'terminal_search_scrollback',
    'terminal_export_transcript',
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
  await tools.get('terminal_read')?.handler({ session_id: 's1', offset: 0, max_chars: 100, strip_ansi: false }, ctx);
  await tools.get('terminal_create')?.handler({ shell: 'bash', cwd: '/tmp', cols: 80, rows: 24 }, ctx);
  await tools.get('terminal_write')?.handler({ session_id: 's1', input: 'ls\n', wait_ms: 50, strip_ansi: true }, ctx);
  await tools.get('terminal_resize')?.handler({ session_id: 's1', cols: 100, rows: 30 }, ctx);
  await tools.get('terminal_kill')?.handler({ session_id: 's1' }, ctx);
  await tools
    .get('terminal_exec')
    ?.handler({ command: 'echo hi', cwd: '/tmp', timeout_ms: 1000, strip_ansi: false }, ctx);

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

  await tools.get('terminal_read')?.handler({ session_id: 's1' }, ctx);
  await tools.get('terminal_create')?.handler({}, ctx);
  await tools.get('terminal_write')?.handler({ session_id: 's1', input: 'pwd\n' }, ctx);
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
  await assert.rejects(
    () => getTool('terminal_write').handler({ session_id: 's1', data: 'ls\n' }, roCtx),
    /Read-Only/i
  );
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
        max_total_chars: 1024,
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
        stop_on_error: true,
      },
      ctx
    )
  );
  assert.equal(stopRes.succeeded, 1);
  assert.equal(stopRes.failed, 1);
  assert.equal(stopRes.stoppedEarly, true);
  assert.equal(stopRes.results.length, 2);
});

/**
 * Creates a configurable mock context and tool map for `createTerminalTools`.
 *
 * @param {{
 *   presets?: import('../../src/local-terminal/tools.js').TerminalPreset[],
 *   addPreset?: (p: import('../../src/local-terminal/tools.js').TerminalPreset) => Promise<void> | void,
 *   readMap?: Record<string, { id: string, output: string, nextOffset: number, truncated: boolean, alive: boolean }>,
 *   execMap?: Record<string, { exitCode: number, output: string, timedOut: boolean } | Error>,
 * }} [opts]
 */
function makeTerminalHarness(opts = {}) {
  const presets = [...(opts.presets ?? [])];
  /** @type {string[]} */
  const approvals = [];
  const tools = createTerminalTools({
    getPresets: () => presets,
    addPreset:
      opts.addPreset ??
      ((p) => {
        presets.push(p);
      }),
  });
  const byName = new Map(tools.map((t) => [t.name, t]));

  const makeCtx = (/** @type {{ signal?: AbortSignal }} */ extra = {}) => ({
    signal: extra.signal,
    requireApproval: async (/** @type {string} */ toolName) => {
      approvals.push(toolName);
    },
    pty: {
      listSessions: () => [{ id: 's1', alive: true }],
      readSession: (/** @type {string} */ id, /** @type {{ maxChars?: number }} */ readOpts) => {
        if (id === 'throw') throw new Error('session missing');
        const entry = opts.readMap?.[id] ?? { id, output: 'hello', nextOffset: 5, truncated: false, alive: true };
        const out = readOpts?.maxChars ? entry.output.slice(0, readOpts.maxChars) : entry.output;
        return { ...entry, output: out };
      },
      createSession: (/** @type {Record<string, unknown>} */ params) => ({
        id: 's-new',
        shell: String(params.shell || 'bash'),
        cwd: String(params.cwd || '/tmp'),
        backend: 'mock',
        alive: true,
      }),
      writeSession: () => ({ output: 'ok\n', nextOffset: 3, alive: true }),
      resizeSession: (/** @type {string} */ _id, /** @type {number} */ cols, /** @type {number} */ rows) => ({
        cols,
        rows,
      }),
      killSession: async () => true,
      execOneShot: async (/** @type {string} */ cmd) => {
        const res = opts.execMap?.[cmd];
        if (res instanceof Error) throw res;
        return res ?? { exitCode: 0, output: `ran:${cmd}`, timedOut: false };
      },
    },
  });

  return { byName, makeCtx, approvals, presets };
}

describe('LocalTerminal tools branch coverage', () => {
  it('covers basic session tools with explicit and omitted optional parameters', async () => {
    const { byName, makeCtx } = makeTerminalHarness();
    const ctx = makeCtx();

    const listRes = await /** @type {any} */ (byName.get('terminal_list')).handler({}, ctx);
    assert.equal(listRes.sessions.length, 1);

    const read1 = await /** @type {any} */ (byName.get('terminal_read')).handler(
      { session_id: 's1', offset: 0, max_chars: 512, strip_ansi: false },
      ctx
    );
    assert.equal(read1.id, 's1');
    const read2 = await /** @type {any} */ (byName.get('terminal_read')).handler({ session_id: 's1' }, ctx);
    assert.equal(read2.id, 's1');

    const cr1 = await /** @type {any} */ (byName.get('terminal_create')).handler(
      { shell: 'sh', cwd: '/tmp', cols: 120, rows: 40 },
      ctx
    );
    assert.equal(cr1.shell, 'sh');
    const cr2 = await /** @type {any} */ (byName.get('terminal_create')).handler({}, ctx);
    assert.equal(cr2.id, 's-new');

    const wr1 = await /** @type {any} */ (byName.get('terminal_write')).handler(
      { session_id: 's1', input: 'ls\n', wait_ms: 50, strip_ansi: false },
      ctx
    );
    assert.equal(wr1.alive, true);
    await /** @type {any} */ (byName.get('terminal_write')).handler({ session_id: 's1', input: '' }, ctx);

    const rs = await /** @type {any} */ (byName.get('terminal_resize')).handler(
      { session_id: 's1', cols: 80, rows: 24 },
      ctx
    );
    assert.equal(rs.cols, 80);

    const kl = await /** @type {any} */ (byName.get('terminal_kill')).handler({ session_id: 's1' }, ctx);
    assert.equal(kl.killed, true);

    const ex1 = await /** @type {any} */ (byName.get('terminal_exec')).handler(
      { command: 'echo hi', cwd: '/tmp', timeout_ms: 2000, strip_ansi: false },
      ctx
    );
    assert.equal(ex1.exitCode, 0);
    const ex2 = await /** @type {any} */ (byName.get('terminal_exec')).handler({ command: 'echo hi' }, ctx);
    assert.equal(ex2.exitCode, 0);
  });

  it('covers preset creation, execution, and terminal_run_checks validation and execution branches', async () => {
    const { byName, makeCtx, approvals } = makeTerminalHarness({
      presets: [{ id: 'p-node', name: 'node-ok', command: process.execPath, args: ['-e', 'console.log("ok")'] }],
    });
    const ctx = makeCtx();

    // terminal_run_preset unknown & valid (with and without cwd)
    await assert.rejects(
      () => /** @type {any} */ (byName.get('terminal_run_preset')).handler({ preset_id: 'missing' }, ctx),
      /Unknown command preset/
    );
    const rp = await /** @type {any} */ (byName.get('terminal_run_preset')).handler(
      { preset_id: 'node-ok', cwd: process.cwd() },
      ctx
    );
    assert.equal(rp.ok, true);

    // terminal_create_preset validation & duplicate & success
    await assert.rejects(
      () => /** @type {any} */ (byName.get('terminal_create_preset')).handler({ name: '  ', command: 'echo' }, ctx),
      /Preset name is required/
    );
    await assert.rejects(
      () => /** @type {any} */ (byName.get('terminal_create_preset')).handler({ name: 'x', command: '  ' }, ctx),
      /Preset command is required/
    );
    await assert.rejects(
      () =>
        /** @type {any} */ (byName.get('terminal_create_preset')).handler({ name: 'NODE-OK', command: 'echo' }, ctx),
      /already exists/
    );
    const cp = await /** @type {any} */ (byName.get('terminal_create_preset')).handler(
      { name: 'custom-p', command: process.execPath, args: ['-v'] },
      ctx
    );
    assert.equal(cp.ok, true);

    // terminal_run_checks error branches
    const runChecks = /** @type {any} */ (byName.get('terminal_run_checks'));
    await assert.rejects(() => runChecks.handler({ checks: [] }, ctx), /non-empty array/);
    await assert.rejects(
      () => runChecks.handler({ checks: Array.from({ length: 13 }, () => ({ command: 'echo' })) }, ctx),
      /at most 12 checks/
    );
    await assert.rejects(() => runChecks.handler({ checks: [{ presetId: 'no-such' }] }, ctx), /Unknown command preset/);
    await assert.rejects(() => runChecks.handler({ checks: [{}] }, ctx), /either presetId or command/);

    // terminal_run_checks mixed preset + raw command + outputMode='full'
    const chkRes = await runChecks.handler(
      {
        cwd: process.cwd(),
        concurrency: 2,
        timeout_ms: 10_000,
        output_mode: 'full',
        checks: [
          { presetId: 'p-node', name: 'named-preset' },
          { command: process.execPath, args: ['-e', 'console.log("raw")'], name: 'raw-check', cwd: process.cwd() },
        ],
      },
      ctx
    );
    assert.equal(chkRes.passed, 2);
    assert.ok(approvals.includes('terminal_run_checks'));
  });

  it('covers terminal_read_batch and terminal_exec_batch edge branches', async () => {
    const { byName, makeCtx } = makeTerminalHarness({
      readMap: {
        s1: { id: 's1', output: 'x'.repeat(1024), nextOffset: 1024, truncated: true, alive: true },
        s2: { id: 's2', output: 'y'.repeat(10), nextOffset: 10, truncated: false, alive: true },
      },
      execMap: {
        ok: { exitCode: 0, output: 'ok', timedOut: false },
        fail: { exitCode: 1, output: 'bad', timedOut: false },
        boom: new Error('spawn failed'),
      },
    });
    const ctx = makeCtx();

    // terminal_read_batch budget exhaustion + per-item error
    const rb = await /** @type {any} */ (byName.get('terminal_read_batch')).handler(
      {
        max_total_chars: 1024,
        strip_ansi: false,
        sessions: [
          { sessionId: 's1', offset: 0, maxChars: 1024, stripAnsi: true },
          { sessionId: 's2' },
          { sessionId: 'throw' },
        ],
      },
      ctx
    );
    assert.equal(rb.truncated, true);
    assert.equal(rb.results[1].ok, false);

    // Non-exhausted batch hitting throw branch
    const rbErr = await /** @type {any} */ (byName.get('terminal_read_batch')).handler(
      { sessions: [{ sessionId: 'throw' }] },
      ctx
    );
    assert.equal(rbErr.results[0].ok, false);
    assert.match(rbErr.results[0].error, /session missing/);

    // terminal_exec_batch empty error
    const eb = /** @type {any} */ (byName.get('terminal_exec_batch'));
    await assert.rejects(() => eb.handler({ commands: [] }, ctx), /non-empty array/);

    // stopOnError stops early on first failure
    const stopRes = await eb.handler(
      {
        stop_on_error: true,
        cwd: '/tmp',
        timeout_ms: 2000,
        strip_ansi: false,
        commands: [{ command: 'fail', cwd: '/tmp', timeoutMs: 1000, stripAnsi: true }, { command: 'ok' }],
      },
      ctx
    );
    assert.equal(stopRes.stoppedEarly, true);
    assert.equal(stopRes.failed, 1);

    // Concurrent batch with ok + boom
    const concRes = await eb.handler({ concurrency: 2, commands: [{ command: 'ok' }, { command: 'boom' }] }, ctx);
    assert.equal(concRes.succeeded, 1);
    assert.equal(concRes.failed, 1);

    // Aborted signal in both stopOnError and concurrent modes
    const ac = new AbortController();
    ac.abort();
    const abortSeq = await eb.handler(
      { stop_on_error: true, commands: [{ command: 'ok' }] },
      makeCtx({ signal: ac.signal })
    );
    assert.equal(abortSeq.stoppedEarly, true);
    const abortConc = await eb.handler({ commands: [{ command: 'ok' }] }, makeCtx({ signal: ac.signal }));
    assert.equal(abortConc.stoppedEarly, true);
  });
});
