// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { LocalTerminalService } from '../../src/local-terminal/service.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';

function createFakeElevatedHelper() {
  const ee = new EventEmitter();
  /** @type {Set<string>} */
  const caps = new Set(['terminal.exec', 'terminal.pty']);
  /** @type {Array<{ method: string, params: Record<string, unknown> }>} */
  const calls = [];
  const helper = /** @type {any} */ (
    Object.assign(ee, {
      getStatus: () => ({ active: true, method: 'scheduled-task', capabilities: [...caps] }),
      hasCapability: (/** @type {string} */ c) => caps.has(c),
      request: async (/** @type {string} */ method, /** @type {Record<string, unknown>} */ params) => {
        calls.push({ method, params });
        if (method === 'terminal.exec') {
          return { exitCode: 0, stdout: 'ELEVATED_OK\n', stderr: '', timedOut: false };
        }
        if (method === 'terminal.pty.create') {
          return { id: params.sessionId, pid: 4242, elevated: true };
        }
        if (method === 'terminal.pty.write') {
          setImmediate(() => {
            ee.emit('notification', {
              method: 'pty.data',
              params: { sessionId: params.sessionId, data: `ECHO:${params.data}` },
            });
          });
          return { ok: true };
        }
        if (method === 'terminal.pty.kill') {
          return { killed: true };
        }
        return { ok: true };
      },
      _caps: caps,
      _calls: calls,
    })
  );
  return helper;
}

describe('Elevated Local Terminal execution and approval invariants', () => {
  it('blocks elevated calls when allowElevated is false', async () => {
    const aq = new ApprovalQueue();
    const helper = createFakeElevatedHelper();
    const svc = new LocalTerminalService({
      approvalRequired: false,
      allowElevated: false,
      approvalQueue: aq,
      elevatedHelper: helper,
    });

    await assert.rejects(
      () => svc.callTool('terminal_exec', { command: 'whoami', elevated: true }, { scopes: ['terminal:write'] }),
      /Elevated Terminal execution is disabled/i
    );
  });

  it('forces non-grantable ADMINISTRATOR approval for elevated exec/create/write even when approvalRequired is false', async () => {
    const aq = new ApprovalQueue();
    const helper = createFakeElevatedHelper();
    const svc = new LocalTerminalService({
      approvalRequired: false,
      allowElevated: true,
      approvalQueue: aq,
      elevatedHelper: helper,
    });

    /** @type {Array<Record<string, unknown>>} */
    const approvals = [];
    aq.on('requested', (item) => {
      approvals.push(item);
      aq.decide(item.id, true);
    });

    // 1. Elevated one-shot exec
    const execRes = /** @type {Record<string, unknown>} */ (
      await svc.callTool('terminal_exec', { command: 'whoami', elevated: true }, { scopes: ['terminal:write'] })
    );
    assert.equal(execRes.exitCode, 0);
    assert.equal(execRes.elevated, true);
    assert.match(String(execRes.output), /ELEVATED_OK/);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].elevated, true);
    assert.equal(approvals[0].badge, 'ADMINISTRATOR');
    assert.equal(approvals[0].grantable, false);

    // 2. Elevated interactive PTY session create + write + killElevatedSessions
    const sess = /** @type {Record<string, unknown>} */ (
      await svc.callTool('terminal_create', { elevated: true }, { scopes: ['terminal:write'] })
    );
    assert.equal(sess.backend, 'elevated-pipe');
    assert.equal(sess.elevated, true);
    assert.equal(approvals.length, 2);

    const writeRes = /** @type {Record<string, unknown>} */ (
      await svc.callTool(
        'terminal_write',
        { session_id: String(sess.id), input: 'dir\n', wait_ms: 40 },
        { scopes: ['terminal:write'] }
      )
    );
    assert.match(String(writeRes.output), /ECHO:dir/);
    // terminal_write targeting an elevated session MUST also trigger ADMINISTRATOR approval!
    assert.equal(approvals.length, 3);
    assert.equal(approvals[2].badge, 'ADMINISTRATOR');
    assert.equal(approvals[2].grantable, false);

    // Emit pty.exit and verify killElevatedSessions
    const killed = await svc.pty.killElevatedSessions();
    assert.equal(killed, 1);
    assert.equal(svc.pty.listSessions().length, 0);
  });

  it('enforces post-approval TOCTOU re-check when allowElevated is toggled OFF mid-wait', async () => {
    const aq = new ApprovalQueue();
    const helper = createFakeElevatedHelper();
    const svc = new LocalTerminalService({
      approvalRequired: false,
      allowElevated: true,
      approvalQueue: aq,
      elevatedHelper: helper,
    });

    aq.on('requested', (item) => {
      svc.allowElevated = false;
      aq.decide(item.id, true);
    });

    await assert.rejects(
      () => svc.callTool('terminal_exec', { command: 'whoami', elevated: true }, { scopes: ['terminal:write'] }),
      /Elevated Terminal access was disabled while awaiting approval/i
    );
  });

  it('surfaces elevated PTY write errors and marks session exited when helper disconnects', async () => {
    const aq = new ApprovalQueue();
    let failWrites = false;
    const helper = createFakeElevatedHelper();
    const origReq = helper.request.bind(helper);
    helper.request = async (/** @type {string} */ method, /** @type {Record<string, unknown>} */ params) => {
      if (method === 'terminal.pty.write' && failWrites) {
        helper.isActive = false;
        throw new Error('Elevated worker disconnected');
      }
      return origReq(method, params);
    };
    const svc = new LocalTerminalService({
      approvalRequired: false,
      allowElevated: true,
      approvalQueue: aq,
      elevatedHelper: helper,
    });
    aq.on('requested', (item) => aq.decide(item.id, true));

    const sess = /** @type {Record<string, unknown>} */ (
      await svc.callTool('terminal_create', { elevated: true }, { scopes: ['terminal:write'] })
    );
    failWrites = true;
    const res = /** @type {Record<string, unknown>} */ (
      await svc.callTool(
        'terminal_write',
        { session_id: String(sess.id), input: 'echo test\n', wait_ms: 40 },
        { scopes: ['terminal:write'] }
      )
    );
    assert.match(String(res.output), /elevated terminal write error/i);
    assert.equal(res.alive, false);
  });
});
