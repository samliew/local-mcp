// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AgentDaemon, buildAdapterEnv } from '../../src/local-agents/daemon.js';
import { createTempDir } from '../helpers/test-utils.js';

/** @param {string} id */
function makeAdapter(id = 'claude-code') {
  return {
    id,
    label: `Mock ${id}`,
    extraEnvAllowlist: Object.freeze(['LMCP_TEST_ALLOWED_VAR']),
    detect: async () => ({ available: true, bin: process.execPath }),
    buildCommand: (/** @type {{ prompt: string, cwd: string }} */ { prompt, cwd }) => {
      if (prompt === 'SLEEP') {
        return { bin: process.execPath, args: ['-e', 'setTimeout(() => console.log("late"), 30000)'], cwd };
      }
      return { bin: process.execPath, args: ['-e', `console.log(${JSON.stringify(`OK:${prompt}`)})`], cwd };
    },
    parseOutput: (/** @type {string} */ stdout, /** @type {string} */ stderr, /** @type {number} */ exitCode) => ({
      ok: exitCode === 0,
      output: stdout || stderr,
      summary: (stdout || stderr).trim(),
    }),
  };
}

describe('AgentDaemon unit tests', () => {
  it('buildAdapterEnv includes only explicitly allowlisted extra env vars', (t) => {
    const prevAllowed = process.env.LMCP_TEST_ALLOWED_VAR;
    const prevSecret = process.env.LMCP_TEST_SECRET_VAR;
    t.after(() => {
      if (prevAllowed === undefined) delete process.env.LMCP_TEST_ALLOWED_VAR;
      else process.env.LMCP_TEST_ALLOWED_VAR = prevAllowed;
      if (prevSecret === undefined) delete process.env.LMCP_TEST_SECRET_VAR;
      else process.env.LMCP_TEST_SECRET_VAR = prevSecret;
    });
    process.env.LMCP_TEST_ALLOWED_VAR = 'visible-value';
    process.env.LMCP_TEST_SECRET_VAR = 'must-not-leak';

    const env = buildAdapterEnv(['LMCP_TEST_ALLOWED_VAR']);
    assert.equal(env.LMCP_TEST_ALLOWED_VAR, 'visible-value');
    assert.equal(env.LMCP_TEST_SECRET_VAR, undefined);
  });

  it('enforces maxConcurrent limit, rejects unknown adapters, and cancels individual runs', async (t) => {
    const cwd = await createTempDir('lmcp-daemon-', t);
    const daemon = new AgentDaemon({
      adapters: [makeAdapter('claude-code')],
      maxConcurrent: 1,
    });
    t.after(() => daemon.cancelAll());

    const profile = /** @type {any} */ ({
      name: 'ro',
      adapter: 'claude-code',
      read_only: true,
      max_duration_sec: 30,
      allowed_tools: [],
      instructions: '',
      source: 'data_dir',
      filePath: '',
    });

    assert.throws(
      () => daemon.startRun({ profile: { ...profile, adapter: 'unknown-cli' }, prompt: 'hi', cwd, readOnly: true }),
      /Unknown agent adapter/i
    );

    const run1 = daemon.startRun({ profile, prompt: 'SLEEP', cwd, readOnly: true });
    assert.throws(
      () => daemon.startRun({ profile, prompt: 'hi', cwd, readOnly: true }),
      /Maximum concurrent agent runs/i
    );

    const cancel = await daemon.cancelRun(run1.run_id);
    assert.equal(cancel.ok, true);
    assert.equal(cancel.status, 'cancelled');

    const waited = await daemon.waitRun(run1.run_id, 5);
    assert.equal(waited.status, 'cancelled');

    await assert.rejects(() => daemon.cancelRun('run_does_not_exist'), /Unknown agent run/i);
  });

  it('scrubs active keyring tokens from _runs and auditStore at ingestion (CODE-08)', async (t) => {
    const cwd = await createTempDir('lmcp-daemon-scrub-', t);
    const secret = 'KEYRING_SECRET_TOKEN_XYZ_987654321';
    /** @type {Array<Record<string, unknown>>} */
    const saved = [];
    const daemon = new AgentDaemon({
      adapters: [makeAdapter('claude-code')],
      getActiveTokens: () => [secret],
      auditStore: {
        saveAgentRun: (rec) => {
          saved.push(rec);
        },
      },
    });
    const profile = /** @type {any} */ ({
      name: 'ro',
      adapter: 'claude-code',
      read_only: true,
      max_duration_sec: 30,
      allowed_tools: [],
      instructions: '',
      source: 'data_dir',
      filePath: '',
    });
    const rec = daemon.startRun({ profile, prompt: `echo ${secret}`, cwd, readOnly: true });
    const done = await daemon.waitRun(rec.run_id, 10);
    assert.equal(done.status, 'completed');
    assert.equal(done.prompt.includes(secret), false);
    assert.equal(done.stdout.includes(secret), false);
    assert.equal(done.summary.includes(secret), false);
    assert.ok(saved.length >= 2);
    for (const s of saved) {
      assert.equal(JSON.stringify(s).includes(secret), false);
    }
  });
});
