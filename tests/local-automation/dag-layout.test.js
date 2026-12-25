// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { computeWorkflowDagLayout, renderWorkflowDagSvg } from '../../src/local-automation/dag-layout.js';

const DAG_BUNDLE_PATH = path.resolve('src', 'shared', 'dist', 'dag.bundle.js');

test('computeWorkflowDagLayout builds implicit sequential edges when dependsOn is omitted', () => {
  const layout = computeWorkflowDagLayout({
    name: 'Linear Flow',
    steps: [
      { id: 'fetch', tool: 'http_get' },
      { id: 'parse', tool: 'parse_json' },
      { id: 'save', tool: 'write_file' },
    ],
  });

  assert.equal(layout.nodes.length, 3);
  assert.deepEqual(
    layout.edges.map((e) => `${e.from}->${e.to}`),
    ['fetch->parse', 'parse->save']
  );
  assert.ok(layout.width >= 260);
  assert.ok(layout.height >= 120);
});

test('computeWorkflowDagLayout handles diamond fan-out/fan-in and disconnected roots', () => {
  const layout = computeWorkflowDagLayout({
    name: 'Diamond Flow',
    steps: [
      { id: 'start', tool: 'init', dependsOn: [] },
      { id: 'branch_a', tool: 'fetch_a', dependsOn: ['start'], if: '{{ inputs.a }}' },
      { id: 'branch_b', tool: 'fetch_b', dependsOn: ['start'], foreach: '{{ inputs.items }}' },
      { id: 'join', tool: 'merge', dependsOn: ['branch_a', 'branch_b'] },
      { id: 'audit', tool: 'log', dependsOn: [] },
    ],
  });

  assert.equal(layout.nodes.length, 5);
  const edgeKeys = layout.edges.map((e) => `${e.from}->${e.to}`).sort();
  assert.deepEqual(edgeKeys, ['branch_a->join', 'branch_b->join', 'start->branch_a', 'start->branch_b']);

  const branchA = layout.nodes.find((n) => n.id === 'branch_a');
  const branchB = layout.nodes.find((n) => n.id === 'branch_b');
  assert.equal(branchA?.hasIf, true);
  assert.equal(branchB?.hasForeach, true);
});

test('renderWorkflowDagSvg renders accessible SVG with status classes and escapes XSS payloads', () => {
  const layout = computeWorkflowDagLayout({
    name: '<script>alert(1)</script>',
    steps: [
      { id: 'step_<1>', tool: 'run_"cmd"', if: 'true' },
      { id: 'step_2', tool: 'notify', dependsOn: ['step_<1>'] },
    ],
  });
  const svg = renderWorkflowDagSvg(layout, {
    'step_<1>': { status: 'succeeded' },
    step_2: { status: 'failed' },
  });

  assert.match(svg, /role="img"/);
  assert.match(svg, /tabindex="0" role="button"/);
  assert.match(svg, /lmcp-dag-status-succeeded/);
  assert.match(svg, /lmcp-dag-status-failed/);
  assert.equal(svg.includes('<script>'), false);
  assert.match(svg, /&lt;script&gt;/);
});

test('renderWorkflowDagSvg handles empty workflows gracefully', () => {
  const layout = computeWorkflowDagLayout({ name: 'Empty', steps: [] });
  const svg = renderWorkflowDagSvg(layout);
  assert.match(svg, /No workflow steps/);
});

test('dag.bundle.js exists and parses cleanly', async () => {
  const code = await fs.readFile(DAG_BUNDLE_PATH, 'utf8');
  assert.ok(Buffer.byteLength(code, 'utf8') > 10_000);
  assert.doesNotThrow(() => new vm.Script(code, { filename: 'dag.bundle.js' }));
});

test('computeWorkflowDagLayout deduplicates duplicate step IDs and supports LR rankdir', () => {
  const layout = computeWorkflowDagLayout(
    {
      name: 'Duplicate IDs',
      steps: [
        { id: 'fetch', tool: 'http_get' },
        { id: 'fetch', tool: 'http_post' },
        { id: 'fetch', tool: 'write_file' },
      ],
    },
    { rankdir: 'LR' }
  );
  assert.deepEqual(
    layout.nodes.map((n) => n.id),
    ['fetch', 'fetch_2', 'fetch_3']
  );
  assert.equal(layout.edges.length, 2);
});

test('computeWorkflowDagLayout tolerates cyclic dependsOn without throwing', () => {
  const layout = computeWorkflowDagLayout({
    name: 'Cyclic Flow',
    steps: [
      { id: 'a', tool: 't1', dependsOn: ['b'] },
      { id: 'b', tool: 't2', dependsOn: ['a'] },
    ],
  });
  assert.equal(layout.nodes.length, 2);
  assert.equal(layout.edges.length, 2);
});
