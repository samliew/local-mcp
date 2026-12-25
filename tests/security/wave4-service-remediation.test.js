// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluatePredicate } from '../../src/local-automation/template-engine.js';
import { WorkflowRunner } from '../../src/local-automation/workflow-runner.js';
import { sanitizeAndCapRows } from '../../src/local-db/drivers/driver-manager.js';
import { buildRedisOptions } from '../../src/local-db/drivers/redis-driver.js';

describe('Wave 4 audit remediation — service bugs, schemas & bounds', () => {
  it('template-engine handles quoted operators, ===/!==, and null numeric comparisons', () => {
    const ctx = { a: 'x == y', b: null, n: 5 };
    assert.equal(evaluatePredicate("a === 'x == y'", ctx), true);
    assert.equal(evaluatePredicate("a !== 'other'", ctx), true);
    assert.equal(evaluatePredicate("a == 'x == y' && n > 2", ctx), true);
    assert.equal(evaluatePredicate('b >= 0', ctx), false);
    assert.equal(evaluatePredicate('b <= 0', ctx), false);
  });

  it('WorkflowRunner treats isError: true tool responses as step failures', async () => {
    const runner = new WorkflowRunner({
      workflowStore: /** @type {any} */ ({ recordRun: () => {} }),
      dispatchTool: async () => ({ isError: true, content: [{ type: 'text', text: 'boom from tool' }] }),
      inspectTool: () => ({ isReadOnly: true, requiredScope: 'folder:read', isFederatedUntrusted: false }),
      isReadOnly: () => false,
    });
    const rec = await runner.run(
      {
        id: 'wf-err',
        name: 'Err WF',
        description: '',
        enabled: true,
        exposeAsTool: false,
        inputs: {},
        steps: [
          {
            id: 's1',
            service: 'folder',
            tool: 'read_file',
            args: {},
            dependsOn: [],
            onError: 'fail',
            retries: 0,
            timeoutMs: 5000,
          },
        ],
      },
      { callerScopes: ['folder:read'], trigger: 'manual' }
    );
    assert.equal(rec.status, 'failed');
    assert.match(String(rec.error || ''), /boom from tool/i);
  });

  it('buildRedisOptions validates connectionString scheme/TLS and omits host/port overrides', () => {
    assert.throws(
      () =>
        buildRedisOptions(
          /** @type {any} */ ({
            id: 'r1',
            driver: 'redis',
            ssl: true,
            secrets: { connectionString: 'redis://127.0.0.1:6379/0' },
          })
        ),
      /plaintext redis:\/\//i
    );
    assert.throws(
      () =>
        buildRedisOptions(
          /** @type {any} */ ({
            id: 'r2',
            driver: 'redis',
            ssl: false,
            secrets: { connectionString: 'http://127.0.0.1:6379' },
          })
        ),
      /Unsupported Redis connectionString scheme/i
    );
    const opts = buildRedisOptions(
      /** @type {any} */ ({
        id: 'r3',
        driver: 'redis',
        host: 'ignored-host',
        port: 9999,
        ssl: true,
        secrets: { connectionString: 'rediss://127.0.0.1:6380/2' },
      })
    );
    assert.equal(opts.connectionString, 'rediss://127.0.0.1:6380/2');
    assert.equal('host' in opts, false);
    assert.equal('port' in opts, false);
  });

  it('sanitizeAndCapRows caps oversized row 0 instead of bypassing maxOutputBytes', () => {
    const huge = 'x'.repeat(10_000);
    const res = sanitizeAndCapRows(['big'], [{ big: huge }], [], false, 512);
    assert.equal(res.truncated, true);
    assert.equal(res.rows.length, 1);
    assert.ok(String(res.rows[0].big).includes('[truncated]'));
    assert.ok(String(res.rows[0].big).length < 1000);
  });
});
