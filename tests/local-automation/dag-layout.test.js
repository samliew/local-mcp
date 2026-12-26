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
      { id: 'branch_a', tool: 'fetch_a', dependsOn: ['start'], when: 'inputs.a == true' },
      { id: 'branch_b', tool: 'fetch_b', dependsOn: ['start'], when: '   ' },
      { id: 'join', tool: 'merge', dependsOn: ['branch_a', 'branch_b'] },
      { id: 'audit', tool: 'log', dependsOn: [] },
    ],
  });

  assert.equal(layout.nodes.length, 5);
  const edgeKeys = layout.edges.map((e) => `${e.from}->${e.to}`).sort();
  assert.deepEqual(edgeKeys, ['branch_a->join', 'branch_b->join', 'start->branch_a', 'start->branch_b']);

  const branchA = layout.nodes.find((n) => n.id === 'branch_a');
  const branchB = layout.nodes.find((n) => n.id === 'branch_b');
  assert.equal(branchA?.hasWhen, true);
  assert.equal(branchB?.hasWhen, false);
});

test('renderWorkflowDagSvg renders accessible SVG with status classes, scoped marker IDs, and escapes XSS payloads', () => {
  const layout = computeWorkflowDagLayout({
    name: '<script>alert(1)</script>',
    steps: [
      { id: 'step_<1>', tool: 'run_"cmd"', when: 'true' },
      { id: 'step_2', tool: 'notify', dependsOn: ['step_<1>'] },
    ],
  });
  const svg1 = renderWorkflowDagSvg(layout, {
    'step_<1>': { status: 'succeeded' },
    step_2: { status: 'failed' },
  });
  const svg2 = renderWorkflowDagSvg(layout, {
    'step_<1>': { status: 'idle' },
  });

  assert.match(svg1, /role="img"/);
  assert.match(svg1, /tabindex="0" role="button"/);
  assert.match(svg1, /lmcp-dag-status-succeeded/);
  assert.match(svg1, /lmcp-dag-status-failed/);
  assert.match(svg1, /data-has-when="1"/);
  assert.match(svg1, /data-tool="run_&quot;cmd&quot;"/);
  assert.match(svg1, />when · succeeded</);
  assert.match(svg2, />when</);
  assert.equal(svg1.includes('<script>'), false);
  assert.match(svg1, /&lt;script&gt;/);

  const id1 = /<marker id="(lmcp-dag-arrow-\d+)"/.exec(svg1)?.[1];
  const id2 = /<marker id="(lmcp-dag-arrow-\d+)"/.exec(svg2)?.[1];
  assert.ok(id1, 'expected scoped marker id in first SVG');
  assert.ok(id2, 'expected scoped marker id in second SVG');
  assert.notEqual(id1, id2, 'expected unique marker IDs across SVG instances');
  assert.match(svg1, new RegExp(`marker-end="url\\(#${id1}\\)"`));
  assert.match(svg2, new RegExp(`marker-end="url\\(#${id2}\\)"`));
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
