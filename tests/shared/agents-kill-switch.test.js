// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AuditStore } from '../../src/shared/audit-store.js';
import { createDashboardController } from '../../src/shared/orchestrator-dashboard-controller.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('Phase 4.1 audit.db agent_runs & Kill Switch upgrade', () => {
  it('saves, queries, filters, redacts, and clears agent_runs in audit.db', async (t) => {
    const dir = await createTempDir('agent-runs-db-', t);
    const store = new AuditStore(path.join(dir, 'audit.db'));
    try {
      store.saveAgentRun({
        runId: 'run-1',
        profile: 'reviewer',
        adapter: 'claude-code',
        status: 'running',
        startedAt: '2027-01-01T10:00:00.000Z',
        logs: 'Authorization: Bearer sk-secret1234567890abcdef',
      });
      store.saveAgentRun({
        runId: 'run-2',
        profile: 'fixer',
        adapter: 'codex',
        status: 'completed',
        startedAt: '2027-01-01T10:05:00.000Z',
        finishedAt: '2027-01-01T10:06:00.000Z',
      });

      const fetched = store.getAgentRun('run-1');
      assert.ok(fetched);
      assert.equal(fetched.profile, 'reviewer');
      assert.ok(!String(fetched.logs).includes('sk-secret1234567890abcdef'), 'expected inline secret redaction');
      assert.equal(store.getAgentRun('missing'), null);

      const all = store.listAgentRuns({ limit: 10 });
      assert.equal(all.length, 2);
      assert.equal(all[0].runId, 'run-2');

      const onlyRunning = store.listAgentRuns({ status: 'running' });
      assert.equal(onlyRunning.length, 1);
      assert.equal(onlyRunning[0].runId, 'run-1');

      store.clear();
      assert.equal(store.listAgentRuns().length, 0);
      assert.equal(store.getAgentRun('run-1'), null);
    } finally {
      store.close();
    }
  });

  it('Kill Switch (setPaused(true)) terminates active agents and cancels in-flight workflows', async () => {
    let paused = false;
    let agentsCancelled = 0;
    let workflowsCancelled = 0;
    const mockOrch = /** @type {any} */ ({
      keyringStore: { keys: [], getActiveSecret: () => '' },
      proxy: {
        isPaused: () => paused,
        setPaused: (/** @type {boolean} */ next) => {
          paused = next;
        },
      },
      agentsService: {
        cancelAllRuns: async () => {
          agentsCancelled += 1;
        },
      },
      automationService: {
        getWorkflowRunner: () => ({
          cancelAll: async () => {
            workflowsCancelled += 1;
          },
        }),
      },
      _syncTray: () => {},
      _log: () => {},
      getStatusSnapshot: async () => ({ paused }),
    });

    const controller = createDashboardController(mockOrch);
    await controller.setPaused(true);
    assert.equal(paused, true);
    assert.equal(agentsCancelled, 1);
    assert.equal(workflowsCancelled, 1);

    await controller.setPaused(false);
    assert.equal(paused, false);
    assert.equal(agentsCancelled, 1);
    assert.equal(workflowsCancelled, 1);
  });
});
