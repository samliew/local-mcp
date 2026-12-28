// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { CRON_PRESETS, describeCronExpression } from '../../src/local-automation/cron-describe.js';
import { createTempDir } from '../helpers/test-utils.js';
import {
  ALLOWED_TARGET_SERVICES,
  parseWorkflowDocument,
  serializeWorkflowDocument,
  validateWorkflowDefinition,
} from '../../src/local-automation/schema.js';
import {
  evaluatePredicate,
  hasDynamicStepReference,
  interpolateValue,
  parsePathExpression,
  resolvePath,
} from '../../src/local-automation/template-engine.js';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import { AuditStore } from '../../src/shared/audit-store.js';

describe('Local Automation — template-engine', () => {
  it('parses dot and bracket path expressions safely', () => {
    assert.deepEqual(parsePathExpression('steps.s1.output.items[0].name'), [
      'steps',
      's1',
      'output',
      'items',
      '0',
      'name',
    ]);
    assert.deepEqual(parsePathExpression('inputs["target-host"]'), ['inputs', 'target-host']);
  });

  it('blocks prototype pollution segments', () => {
    const scope = { inputs: { a: 1 }, steps: {} };
    assert.throws(() => resolvePath(scope, 'inputs.__proto__'), /Forbidden prototype property access/);
    assert.throws(() => resolvePath(scope, 'inputs.constructor'), /Forbidden prototype property access/);
    assert.throws(() => resolvePath(scope, 'inputs.prototype'), /Forbidden prototype property access/);
  });

  it('interpolates whole-value templates preserving types and inline templates as strings', () => {
    const scope = {
      inputs: { count: 42, flag: true, host: 'example.com' },
      steps: { fetch: { output: { items: ['a', 'b'] } } },
    };
    assert.equal(interpolateValue('{{ inputs.count }}', scope), 42);
    assert.equal(interpolateValue('{{ inputs.flag }}', scope), true);
    assert.deepEqual(interpolateValue('{{ steps.fetch.output.items }}', scope), ['a', 'b']);
    assert.equal(
      interpolateValue('Host={{ inputs.host }} count={{ inputs.count }}', scope),
      'Host=example.com count=42'
    );
    assert.deepEqual(interpolateValue({ arr: ['{{ inputs.count }}', 'ok'] }, scope), { arr: [42, 'ok'] });
  });

  it('detects dynamic step references in nested args', () => {
    assert.equal(hasDynamicStepReference({ a: '{{ inputs.x }}' }), false);
    assert.equal(hasDynamicStepReference({ a: '{{ steps.s1.output.id }}' }), true);
    assert.equal(hasDynamicStepReference([{ nested: 'prefix {{ steps.s2.output }}' }]), true);
  });

  it('evaluates safe predicates without eval', () => {
    const scope = { inputs: { env: 'prod', count: 5 }, steps: { check: { output: { ok: true, items: ['x'] } } } };
    assert.equal(evaluatePredicate('inputs.env == "prod"', scope), true);
    assert.equal(evaluatePredicate('inputs.env != "dev"', scope), true);
    assert.equal(evaluatePredicate('inputs.count >= 5', scope), true);
    assert.equal(evaluatePredicate('inputs.count < 3', scope), false);
    assert.equal(evaluatePredicate('steps.check.output.ok', scope), true);
    assert.equal(evaluatePredicate('!steps.check.output.missing', scope), true);
  });
});

describe('Local Automation — schema & WorkflowStore', () => {
  it('rejects cyclic DAGs, unknown dependencies, and self-recursive automation steps', () => {
    assert.throws(
      () =>
        validateWorkflowDefinition({
          id: 'cycle-wf',
          name: 'Cycle',
          steps: [
            { id: 'a', service: 'folder', tool: 'folder_list', dependsOn: ['b'] },
            { id: 'b', service: 'folder', tool: 'folder_list', dependsOn: ['a'] },
          ],
        }),
      /cycle/i
    );

    assert.throws(
      () =>
        validateWorkflowDefinition({
          id: 'bad-dep',
          name: 'Bad Dep',
          steps: [{ id: 'a', service: 'folder', tool: 'folder_list', dependsOn: ['missing'] }],
        }),
      /unknown step/i
    );

    assert.throws(
      () =>
        validateWorkflowDefinition({
          id: 'rec-wf',
          name: 'Recursive',
          steps: [{ id: 'a', service: 'automation', tool: 'automation_workflow_run' }],
        }),
      /recursion|automation/i
    );
  });

  it('parses and serializes YAML and JSON workflow documents', () => {
    const yamlDoc = `
id: sample-wf
name: Sample Workflow
enabled: true
exposeAsTool: true
steps:
  - id: s1
    service: folder
    tool: folder_list
    args:
      path: "."
    readOnlyHint: true
`;
    const wf = parseWorkflowDocument(yamlDoc);
    assert.equal(wf.id, 'sample-wf');
    assert.equal(wf.exposeAsTool, true);
    const jsonText = serializeWorkflowDocument(wf, 'json');
    const roundtrip = parseWorkflowDocument(jsonText);
    assert.equal(roundtrip.id, 'sample-wf');
    assert.equal(roundtrip.steps.length, 1);
  });

  it('persists workflows atomically and stores/prunes runs in AuditStore', async (t) => {
    const tmpDir = await createTempDir('lmcp-auto-store-', t);
    const auditStore = new AuditStore(':memory:');
    try {
      const store = new WorkflowStore({ dataDir: tmpDir, auditStore });
      const saved = store.upsert(
        {
          id: 'daily-check',
          name: 'Daily Check',
          steps: [{ id: 's1', service: 'folder', tool: 'folder_list', readOnlyHint: true }],
        },
        { format: 'yaml' }
      );
      assert.equal(saved.id, 'daily-check');
      assert.equal(store.list().length, 1);
      assert.ok(serializeWorkflowDocument(saved, 'yaml').includes('daily-check'));

      // Reload in a fresh store instance
      const store2 = new WorkflowStore({ dataDir: tmpDir, auditStore });
      assert.equal(store2.list().length, 1);
      assert.equal(store2.get('daily-check')?.name, 'Daily Check');

      // Record workflow run history in AuditStore
      store2.recordRun({
        runId: 'run-1',
        workflowId: 'daily-check',
        workflowName: 'Daily Check',
        trigger: 'manual',
        status: 'completed',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 12,
        steps: {},
        error: null,
      });
      const runs = store2.listRuns({ workflowId: 'daily-check', limit: 10 });
      assert.equal(runs.length, 1);
      assert.equal(runs[0].runId, 'run-1');

      assert.equal(store2.delete('daily-check'), true);
      assert.equal(store2.list().length, 0);
    } finally {
      auditStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('includes ssh in ALLOWED_TARGET_SERVICES from service-catalog.js', () => {
    assert.ok(ALLOWED_TARGET_SERVICES.includes('ssh'));
    const wf = validateWorkflowDefinition({
      id: 'ssh-check',
      name: 'SSH Check',
      steps: [{ id: 's1', service: 'ssh', tool: 'ssh_exec', args: { command: 'uptime' } }],
    });
    assert.equal(wf.steps[0].service, 'ssh');
  });
});

describe('describeCronExpression and CRON_PRESETS', () => {
  it('formats valid 5-field cron expressions into plain English', () => {
    const weekdays = describeCronExpression('0 9 * * 1-5');
    assert.ok(weekdays && /09:00/i.test(weekdays) && /Monday through Friday/i.test(weekdays), `Got: ${weekdays}`);

    const every15 = describeCronExpression('*/15 * * * *');
    assert.ok(every15 && /15 minutes/i.test(every15), `Got: ${every15}`);
  });

  it('returns null for blank or invalid cron expressions', () => {
    assert.equal(describeCronExpression(''), null);
    assert.equal(describeCronExpression(null), null);
    assert.equal(describeCronExpression('not a valid cron'), null);
  });

  it('every preset in CRON_PRESETS parses cleanly', () => {
    assert.ok(CRON_PRESETS.length >= 5);
    for (const preset of CRON_PRESETS) {
      const desc = describeCronExpression(preset.cron);
      assert.ok(desc, `Preset ${preset.label} (${preset.cron}) should produce a human description`);
    }
  });
});
