// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTerminalTools } from '../../src/local-terminal/tools.js';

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
      { sessionId: 's1', offset: 0, maxChars: 512, stripAnsi: false },
      ctx
    );
    assert.equal(read1.id, 's1');
    const read2 = await /** @type {any} */ (byName.get('terminal_read')).handler({ sessionId: 's1' }, ctx);
    assert.equal(read2.id, 's1');

    const cr1 = await /** @type {any} */ (byName.get('terminal_create')).handler(
      { shell: 'sh', cwd: '/tmp', cols: 120, rows: 40 },
      ctx
    );
    assert.equal(cr1.shell, 'sh');
    const cr2 = await /** @type {any} */ (byName.get('terminal_create')).handler({}, ctx);
    assert.equal(cr2.id, 's-new');

    const wr1 = await /** @type {any} */ (byName.get('terminal_write')).handler(
      { sessionId: 's1', input: 'ls\n', waitMs: 50, stripAnsi: false },
      ctx
    );
    assert.equal(wr1.alive, true);
    await /** @type {any} */ (byName.get('terminal_write')).handler({ sessionId: 's1', input: '' }, ctx);

    const rs = await /** @type {any} */ (byName.get('terminal_resize')).handler(
      { sessionId: 's1', cols: 80, rows: 24 },
      ctx
    );
    assert.equal(rs.cols, 80);

    const kl = await /** @type {any} */ (byName.get('terminal_kill')).handler({ sessionId: 's1' }, ctx);
    assert.equal(kl.killed, true);

    const ex1 = await /** @type {any} */ (byName.get('terminal_exec')).handler(
      { command: 'echo hi', cwd: '/tmp', timeoutMs: 2000, stripAnsi: false },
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
      () => /** @type {any} */ (byName.get('terminal_run_preset')).handler({ presetId: 'missing' }, ctx),
      /Unknown command preset/
    );
    const rp = await /** @type {any} */ (byName.get('terminal_run_preset')).handler(
      { presetId: 'node-ok', cwd: process.cwd() },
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
        timeoutMs: 10_000,
        outputMode: 'full',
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
        maxTotalChars: 1024,
        stripAnsi: false,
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
        stopOnError: true,
        cwd: '/tmp',
        timeoutMs: 2000,
        stripAnsi: false,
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
      { stopOnError: true, commands: [{ command: 'ok' }] },
      makeCtx({ signal: ac.signal })
    );
    assert.equal(abortSeq.stoppedEarly, true);
    const abortConc = await eb.handler({ commands: [{ command: 'ok' }] }, makeCtx({ signal: ac.signal }));
    assert.equal(abortConc.stoppedEarly, true);
  });
});
