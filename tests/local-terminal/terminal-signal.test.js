// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PtyManager } from '../../src/local-terminal/pty-manager.js';
import { createTerminalTools } from '../../src/local-terminal/tools.js';
import { BLOCKED_CALLER_ENV_KEYS } from '../../src/shared/subprocess-env.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('local-terminal Wave 4 tool (terminal_signal)', () => {
  it('validates schema and sends allowed signals (including EOF) with approval', async (t) => {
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

    for (const sig of ['SIGINT', 'EOF', 'SIGTERM', 'SIGKILL', 'SIGHUP', 'SIGTSTP', 'SIGCONT']) {
      assert.equal(tool.zodSchema?.safeParse({ session_id: 's1', signal: sig }).success, true);
    }
    assert.equal(tool.zodSchema?.safeParse({ session_id: 's1', signal: 'SIGUSR1' }).success, false);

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

    const res = /** @type {any} */ (await tool.handler({ session_id: 's1', signal: 'EOF' }, ctx));
    assert.deepEqual(res, { ok: true, sessionId: 's1', signal: 'EOF', signaled: true });
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].tool, 'terminal_signal');
    assert.deepEqual(sent, [{ id: 's1', signal: 'EOF' }]);
  });

  it('sends control bytes for EOF/SIGINT and uses kill() for SIGTERM on elevated-pipe sessions', async () => {
    const pty = new PtyManager();
    /** @type {string[]} */
    const written = [];
    let killed = 0;
    /** @type {any} */ (pty)._sessions.set('elev-1', {
      id: 'elev-1',
      backend: 'elevated-pipe',
      elevated: true,
      alive: true,
      exitCode: null,
      pid: 9999,
      write: async (/** @type {string} */ d) => {
        written.push(d);
      },
      kill: async () => {
        killed += 1;
      },
    });
    assert.equal((await pty.signalSession('elev-1', 'SIGINT')).signaled, true);
    assert.equal((await pty.signalSession('elev-1', 'EOF')).signaled, true);
    assert.deepEqual(written, ['\x03', '\x04']);
    await assert.rejects(() => pty.signalSession('elev-1', 'SIGHUP'), /not supported for elevated/i);
    assert.equal((await pty.signalSession('elev-1', 'SIGTERM')).signaled, true);
    assert.equal(killed, 1);
    assert.ok(BLOCKED_CALLER_ENV_KEYS.has('LD_PRELOAD'));
    assert.ok(BLOCKED_CALLER_ENV_KEYS.has('LOCAL_MCP_PTY_SUPERVISOR_TOKEN'));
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

    await assert.rejects(() => tool.handler({ session_id: 's1', signal: 'SIGTERM' }, ctx), /Read-Only Mode/i);
    assert.equal(called, false);
  });

  it('re-checks readOnly after approval in terminal_run_preset and rejects disallowed default shell in execOneShot', async (t) => {
    const dir = await createTempDir('lmcp-w4-term-toctou-', t);
    const presetTool = createTerminalTools({
      getPresets: () => [{ id: 'p1', name: 'echo', command: process.execPath, args: ['-e', 'console.log(1)'] }],
    }).find((entry) => entry.name === 'terminal_run_preset');
    assert.ok(presetTool);
    let ro = false;
    await assert.rejects(
      () =>
        presetTool.handler(
          { preset_id: 'p1', cwd: dir },
          {
            getSecurity: () => ({ readOnly: ro }),
            requireApproval: async () => {
              ro = true;
            },
            signal: undefined,
          }
        ),
      /Read-Only Mode.*aborted/i
    );

    const pty = new PtyManager({ getAllowedShells: () => ['__nonexistent_shell_xyz__'] });
    await assert.rejects(() => pty.execOneShot('echo hi', { cwd: dir }), /not in the allowedShells list/i);
  });
});
