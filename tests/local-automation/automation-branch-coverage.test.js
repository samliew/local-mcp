// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { computeWorkflowDagLayout, renderWorkflowDagSvg } from '../../src/local-automation/dag-layout.js';
import { AutomationEventTriggerManager } from '../../src/local-automation/event-trigger-manager.js';
import { validateWorkflowDefinition } from '../../src/local-automation/schema.js';
import { LocalAutomationService } from '../../src/local-automation/service.js';
import { buildMacroTools, createAutomationTools } from '../../src/local-automation/tools.js';
import { InternalEventBus } from '../../src/shared/internal-event-bus.js';
import { createTempDir, waitFor } from '../helpers/test-utils.js';

const LOCAL_CTX = { isLocalhost: true, scopes: ['automation:read', 'automation:write'] };

test('AutomationEventTriggerManager: filtering, debounce, cooldown, webhook results & error isolation', async () => {
  const bus = new InternalEventBus();
  /** @type {Array<{ id: string, trigger: string }>} */
  const calls = [];
  /** @type {Array<Record<string, unknown>>} */
  const webhookResults = [];
  let readOnly = false;
  let shouldThrow = false;
  let shouldFailStatus = false;

  bus.subscribe('connector_webhook_result', (evt) => {
    webhookResults.push(evt.payload);
  });

  const wfDisabled = validateWorkflowDefinition({
    id: 'disabled-wf',
    name: 'Disabled',
    enabled: false,
    steps: [{ id: 's1', service: 'folder', tool: 'git_status' }],
    triggers: {
      fileWatch: { enabled: true, mount: 'ws' },
      downloadComplete: { enabled: true, status: 'completed' },
      connectorWebhook: { enabled: true, connectionId: 'conn-1' },
    },
  });
  const wfActive = validateWorkflowDefinition({
    id: 'active-wf',
    name: 'Active',
    steps: [{ id: 's1', service: 'folder', tool: 'git_status' }],
    triggers: {
      fileWatch: { enabled: true, mount: 'ws', events: ['change'], glob: 'src/**/*.js', debounceMs: 50 },
      downloadComplete: { enabled: true, status: 'failed' },
      connectorWebhook: { enabled: true, connectionId: 'conn-1', eventType: 'push' },
    },
  });

  const mgr = new AutomationEventTriggerManager({
    eventBus: bus,
    getWorkflows: () => [wfDisabled, wfActive],
    isReadOnly: () => readOnly,
    maxWebhookRetries: 2,
    selfLoopCooldownMs: 1_000,
    maxConcurrentPerWorkflow: 1,
    runWorkflow: async (wf, opts) => {
      calls.push({ id: wf.id, trigger: opts.trigger });
      if (shouldThrow) throw new Error('boom');
      if (shouldFailStatus) return { status: 'failed', error: 'step failed' };
      return { status: 'completed' };
    },
  });

  mgr.start();
  // Calling start() twice is idempotent
  mgr.start();

  try {
    // Prune cap test (> 512 entries)
    for (let i = 0; i < 520; i += 1) {
      mgr.recordOwnOutput('active-wf', `ws:f-${i}.js`);
    }

    // Read-only blocks all event triggers
    readOnly = true;
    bus.publish('file_watch', { mount: 'ws', relPath: 'src/a.js', eventType: 'change' });
    bus.publish('download_failed', { id: 'd0' });
    bus.publish('connector_webhook', { connectionId: 'conn-1', eventType: 'push', eventId: 'e0' });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(calls.length, 0);
    readOnly = false;

    // file_watch filters: wrong mount, wrong event, wrong glob
    bus.publish('file_watch', { mount: 'other', relPath: 'src/a.js', eventType: 'change' });
    bus.publish('file_watch', { mount: 'ws', relPath: 'src/a.js', eventType: 'unlink' });
    bus.publish('file_watch', { mount: 'ws', relPath: 'docs/a.md', eventType: 'change' });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(calls.length, 0);

    // Matching file_watch with backslash path fires once after debounce
    bus.publish('file_watch', { mount: 'ws', relPath: 'src\\a.js', eventType: 'change' });
    bus.publish('file_watch', { mount: 'ws', relPath: 'src\\b.js', eventType: 'change' });
    await waitFor(() => calls.length === 1, { timeoutMs: 1000, intervalMs: 10 });
    assert.equal(calls[0].trigger, 'file_watch');

    // downloadComplete status mismatch ignored, download_failed matches
    bus.publish('download_complete', { id: 'd1' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 1);
    bus.publish('download_failed', { id: 'd2' });
    await waitFor(() => calls.length === 2, { timeoutMs: 1000, intervalMs: 10 });
    assert.equal(calls[1].trigger, 'download_complete');

    // connector_webhook filtering (mismatch ignored)
    bus.publish('connector_webhook', { connectionId: 'other', eventType: 'push', eventId: 'e1' });
    bus.publish('connector_webhook', { connectionId: 'conn-1', eventType: 'issue', eventId: 'e2' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 2);

    // connector_webhook ok: true
    bus.publish('connector_webhook', { connectionId: 'conn-1', eventType: 'push', eventId: 'e-ok' });
    await waitFor(() => webhookResults.length === 1, { timeoutMs: 1000, intervalMs: 10 });
    assert.equal(webhookResults[0].ok, true);

    // connector_webhook status === 'failed'
    shouldFailStatus = true;
    bus.publish('connector_webhook', { connectionId: 'conn-1', eventType: 'push', eventId: 'e-fail' });
    await waitFor(() => webhookResults.length === 2, { timeoutMs: 1000, intervalMs: 10 });
    assert.equal(webhookResults[1].ok, false);
    assert.match(String(webhookResults[1].error), /step failed/);
    shouldFailStatus = false;

    // connector_webhook thrown error isolated
    shouldThrow = true;
    bus.publish('connector_webhook', { connectionId: 'conn-1', eventType: 'push', eventId: 'e-err' });
    await waitFor(() => webhookResults.length === 3, { timeoutMs: 1000, intervalMs: 10 });
    assert.equal(webhookResults[2].ok, false);
    assert.match(String(webhookResults[2].error), /boom/);
    shouldThrow = false;

    // No eventId -> no webhook result published
    bus.publish('connector_webhook', { connectionId: 'conn-1', eventType: 'push' });
    await waitFor(() => calls.length === 6, { timeoutMs: 1000, intervalMs: 10 });
    assert.equal(webhookResults.length, 3);
  } finally {
    mgr.stop();
  }
});

test('createAutomationTools & buildMacroTools: validation, TOCTOU, readOnly, macro types', async () => {
  /** @type {Map<string, any>} */
  const mem = new Map();
  let readOnly = false;
  let flipRoInApproval = false;
  let mutateScheduleInApproval = false;
  let deleteScheduleInApproval = false;
  let duplicateInApproval = false;

  const wfRead = validateWorkflowDefinition({
    id: 'wf-read',
    name: 'Read WF',
    enabled: true,
    exposeAsTool: true,
    allowRemoteMcp: false,
    inputs: {
      s: { type: 'string', required: true, description: 'str' },
      n: { type: 'number', default: 1 },
      b: { type: 'boolean' },
      a: { type: 'array' },
      o: { type: 'object' },
    },
    steps: [{ id: 's1', service: 'folder', tool: 'git_status' }],
    schedule: { cron: '0 9 * * *', timezone: 'UTC', enabled: false, allowUnattendedWrite: false },
  });
  const wfWrite = validateWorkflowDefinition({
    id: 'wf-write',
    name: 'Write WF',
    enabled: true,
    exposeAsTool: true,
    steps: [{ id: 's1', service: 'folder', tool: 'write_file' }],
    schedule: { cron: '0 10 * * *', timezone: 'UTC', enabled: false, allowUnattendedWrite: true },
  });
  const wfDisabled = validateWorkflowDefinition({
    id: 'wf-off',
    name: 'Off WF',
    enabled: false,
    steps: [{ id: 's1', service: 'folder', tool: 'git_status' }],
  });
  mem.set(wfRead.id, wfRead);
  mem.set(wfWrite.id, wfWrite);
  mem.set(wfDisabled.id, wfDisabled);

  const mockStore = /** @type {any} */ ({
    get: (/** @type {string} */ id) => mem.get(id) ?? null,
    list: () => [...mem.values()],
    upsert: async (/** @type {any} */ wf) => {
      mem.set(wf.id, wf);
      return wf;
    },
    delete: async (/** @type {string} */ id) => mem.delete(id),
    updateSchedule: (/** @type {string} */ id, /** @type {any} */ patch) => {
      const existing = mem.get(id);
      const updated = { ...existing, schedule: { ...existing.schedule, ...patch } };
      mem.set(id, updated);
      return updated;
    },
    listRuns: (/** @type {any} */ opts = {}) =>
      [
        { workflowId: 'wf-read', status: 'succeeded' },
        { workflowId: 'wf-write', status: 'failed' },
      ].filter((r) => !opts.workflowId || r.workflowId === opts.workflowId),
  });
  const mockRunner = /** @type {any} */ ({
    analyzeWorkflow: (/** @type {any} */ wf) => ({
      requiredScopes: wf.id === 'wf-write' ? ['folder:write'] : ['folder:read'],
      writeSteps: wf.id === 'wf-write' ? [wf.steps[0]] : [],
    }),
    dryRun: (/** @type {any} */ wf) => ({ id: wf.id, layers: [['s1']] }),
    run: async (/** @type {any} */ wf, /** @type {any} */ opts) => {
      opts.onProgress?.({ progress: 1, total: 1, message: 'done' });
      return { workflowId: wf.id, status: 'succeeded' };
    },
    getActiveRuns: () => [{ workflowId: 'wf-read' }],
  });
  const mockScheduler = /** @type {any} */ ({
    listSchedules: () => [
      { workflowId: 'wf-read', enabled: false, workflowEnabled: true },
      { workflowId: 'wf-write', enabled: false, workflowEnabled: true },
    ],
  });

  const tools = createAutomationTools({
    getStore: () => mockStore,
    getRunner: () => mockRunner,
    getScheduler: () => mockScheduler,
    isEffectiveReadOnly: () => readOnly,
    requireApproval: async () => {
      if (flipRoInApproval) readOnly = true;
      if (mutateScheduleInApproval) {
        const cur = mem.get('wf-write');
        mem.set('wf-write', { ...cur, schedule: { ...cur.schedule, cron: '0 12 * * *' } });
      }
      if (deleteScheduleInApproval) {
        const cur = mem.get('wf-write');
        mem.set('wf-write', { ...cur, schedule: undefined });
      }
      if (duplicateInApproval) {
        mem.set('new-wf', wfRead);
      }
    },
    onSchedulesChanged: () => {},
    getPanelState: () => ({
      workflows: [...mem.values()],
      schedules: mockScheduler.listSchedules(),
      activeRuns: mockRunner.getActiveRuns(),
      recentRuns: mockStore.listRuns(),
    }),
  });
  /** @type {Map<string, any>} */
  const byName = new Map(tools.map((t) => [t.name, t]));

  // list onlyEnabled
  const listEnabled = /** @type {any} */ (
    await byName.get('automation_workflow_list').handler({ only_enabled: true }, LOCAL_CTX)
  );
  assert.equal(listEnabled.structuredContent.count, 2);

  // dry_run missing & valid
  await assert.rejects(
    () => byName.get('automation_workflow_dry_run').handler({ id: 'missing' }, LOCAL_CTX),
    /not found/
  );
  const dry = /** @type {any} */ (
    await byName.get('automation_workflow_dry_run').handler({ id: 'wf-read' }, LOCAL_CTX)
  );
  assert.equal(dry.structuredContent.id, 'wf-read');

  // run missing, disabled, and valid with progress callback
  await assert.rejects(() => byName.get('automation_workflow_run').handler({ id: 'missing' }, LOCAL_CTX), /not found/);
  await assert.rejects(() => byName.get('automation_workflow_run').handler({ id: 'wf-off' }, LOCAL_CTX), /disabled/);
  let progressed = false;
  await byName
    .get('automation_workflow_run')
    .handler({ id: 'wf-read' }, { ...LOCAL_CTX, reportProgress: () => (progressed = true) });
  assert.equal(progressed, true);

  // history: missing workflowId, valid workflowId, unfiltered
  const histMissing = /** @type {any} */ (
    await byName.get('automation_workflow_history').handler({ workflow_id: 'missing' }, LOCAL_CTX)
  );
  assert.equal(histMissing.structuredContent.count, 0);
  const histOne = /** @type {any} */ (
    await byName.get('automation_workflow_history').handler({ workflow_id: 'wf-read' }, LOCAL_CTX)
  );
  assert.equal(histOne.structuredContent.count, 1);
  const histAll = /** @type {any} */ (await byName.get('automation_workflow_history').handler({}, LOCAL_CTX));
  assert.equal(histAll.structuredContent.count, 2);

  // schedule list & toggle guards + TOCTOU
  const schedList = /** @type {any} */ (await byName.get('automation_schedule_list').handler({}, LOCAL_CTX));
  assert.equal(schedList.structuredContent.count, 2);
  await assert.rejects(
    () => byName.get('automation_schedule_toggle').handler({ id: 'wf-off', enabled: true }, LOCAL_CTX),
    /not found/
  );
  const toggled = /** @type {any} */ (
    await byName.get('automation_schedule_toggle').handler({ id: 'wf-read', enabled: true }, LOCAL_CTX)
  );
  assert.equal(toggled.structuredContent.schedule.enabled, true);

  flipRoInApproval = true;
  await assert.rejects(
    () => byName.get('automation_schedule_toggle').handler({ id: 'wf-write', enabled: true }, LOCAL_CTX),
    /Read-Only Mode became active/
  );
  flipRoInApproval = false;
  readOnly = false;

  mutateScheduleInApproval = true;
  await assert.rejects(
    () => byName.get('automation_schedule_toggle').handler({ id: 'wf-write', enabled: true }, LOCAL_CTX),
    /changed while awaiting approval/
  );
  mutateScheduleInApproval = false;

  deleteScheduleInApproval = true;
  await assert.rejects(
    () => byName.get('automation_schedule_toggle').handler({ id: 'wf-write', enabled: true }, LOCAL_CTX),
    /no longer available/
  );
  deleteScheduleInApproval = false;

  // panel tools
  const panel1 = /** @type {any} */ (await byName.get('automation_open_panel').handler({}, LOCAL_CTX));
  assert.equal(panel1.isLocalhost, true);
  const panel2 = /** @type {any} */ (await byName.get('automation_app_get_state').handler({}, LOCAL_CTX));
  assert.equal(panel2.toolProfile, 'full');

  // validate invalid & create/update/delete/webhook error branches
  const invalid = /** @type {any} */ (
    await byName.get('automation_workflow_validate').handler({ document: '{bad json' }, LOCAL_CTX)
  );
  assert.equal(invalid.structuredContent.valid, false);

  await assert.rejects(
    () =>
      byName
        .get('automation_workflow_create')
        .handler(
          { document: { id: 'wf-read', name: 'Dup', steps: [{ id: 's1', service: 'folder', tool: 'git_status' }] } },
          LOCAL_CTX
        ),
    /already exists/
  );
  duplicateInApproval = true;
  await assert.rejects(
    () =>
      byName
        .get('automation_workflow_create')
        .handler(
          { document: { id: 'new-wf', name: 'New', steps: [{ id: 's1', service: 'folder', tool: 'git_status' }] } },
          LOCAL_CTX
        ),
    /already exists/
  );
  duplicateInApproval = false;
  mem.delete('new-wf');

  const yamlDoc = 'id: yaml-wf\nname: YAML\nsteps:\n  - id: s1\n    service: folder\n    tool: git_status\n';
  const updRes = /** @type {any} */ (
    await byName.get('automation_workflow_update').handler({ document: yamlDoc }, LOCAL_CTX)
  );
  assert.equal(updRes.structuredContent.ok, true);

  await assert.rejects(
    () => byName.get('automation_workflow_delete').handler({ workflow_id: 'missing' }, LOCAL_CTX),
    /not found/
  );
  await assert.rejects(
    () => byName.get('automation_webhook_configure').handler({ workflow_id: 'missing', enabled: true }, LOCAL_CTX),
    /not found/
  );

  // readOnly blocks write tools
  readOnly = true;
  await assert.rejects(
    () => byName.get('automation_schedule_toggle').handler({ id: 'wf-read', enabled: false }, LOCAL_CTX),
    /Read-Only/i
  );
  await assert.rejects(
    () => byName.get('automation_workflow_create').handler({ document: yamlDoc }, LOCAL_CTX),
    /Read-Only/i
  );
  await assert.rejects(
    () => byName.get('automation_workflow_update').handler({ document: yamlDoc }, LOCAL_CTX),
    /Read-Only/i
  );
  await assert.rejects(
    () => byName.get('automation_workflow_delete').handler({ workflow_id: 'wf-read' }, LOCAL_CTX),
    /Read-Only/i
  );
  await assert.rejects(
    () => byName.get('automation_webhook_configure').handler({ workflow_id: 'wf-read', enabled: true }, LOCAL_CTX),
    /Read-Only/i
  );

  // buildMacroTools: input types, readOnly vs write annotations, unavailable macro
  const macros = buildMacroTools({ getStore: () => mockStore, getRunner: () => mockRunner });
  assert.equal(macros.length, 2);
  const readMacro = macros.find((m) => m.name === 'macro_wf-read');
  const writeMacro = macros.find((m) => m.name === 'macro_wf-write');
  assert.equal(readMacro?.readOnlyAllowed, true);
  assert.equal(writeMacro?.readOnlyAllowed, false);
  const macroRes = /** @type {any} */ (await readMacro?.handler({ s: 'hi' }, LOCAL_CTX));
  assert.equal(macroRes.structuredContent.status, 'succeeded');
  mem.delete('wf-read');
  await assert.rejects(() => readMacro?.handler({ s: 'hi' }, LOCAL_CTX), /not available/);
});

test('dag-layout: empty, LR, duplicate IDs, branching, cyclic & SVG edge cases', () => {
  const empty = computeWorkflowDagLayout({ name: 'Empty <A&B>', steps: [] });
  assert.equal(empty.nodes.length, 0);
  const emptySvg = renderWorkflowDagSvg(empty);
  assert.match(emptySvg, /No workflow steps/);
  assert.match(emptySvg, /&lt;A&amp;B&gt;/);

  const layout = computeWorkflowDagLayout(
    {
      name: 'Branching DAG',
      steps: [
        { id: 'very_long_step_identifier_123456', tool: 'folder.very_long_tool_name_123456', when: 'true' },
        { id: 'dup', tool: 'a', dependsOn: ['very_long_step_identifier_123456', 'missing'] },
        { id: 'dup', tool: 'b', dependsOn: ['dup'] },
        { id: 'implicit', tool: 'c' },
      ],
    },
    { rankdir: 'LR', nodeWidth: 240, nodeHeight: 72 }
  );
  assert.equal(layout.nodes.length, 4);
  assert.equal(layout.nodes[2].id, 'dup_2');

  const svg = renderWorkflowDagSvg(layout, {
    very_long_step_identifier_123456: { status: 'running' },
    dup: { status: 'invalid-status' },
  });
  assert.match(svg, /when · running/);
  assert.match(svg, /lmcp-dag-status-idle/);
  assert.match(svg, /…/);

  // Empty edge points are skipped cleanly
  const svgNoPts = renderWorkflowDagSvg({
    ...layout,
    edges: [{ from: 'a', to: 'b', points: [] }],
  });
  assert.doesNotMatch(svgNoPts, /data-edge-from="a"/);
});

test('LocalAutomationService: lifecycle, telemetry, webhook secrets & panel state', async (t) => {
  const dataDir = await createTempDir('lmcp-auto-svc-', t);
  const svc = new LocalAutomationService({
    enabled: true,
    dataDir,
    readOnly: false,
    approvalQueue: null,
    dispatchTool: async () => ({ ok: true }),
    inspectTool: () => ({
      isReadOnly: true,
      requiredScope: 'folder:read',
      isFederatedUntrusted: false,
    }),
  });

  await svc.start();
  t.after(() => svc.stop());

  // Set dispatcher & accessors
  svc.setDispatcher(async () => ({ ok: true }), null);
  assert.ok(svc.getWorkflowStore());
  assert.ok(svc.getWorkflowRunner());
  assert.ok(svc.getScheduler());

  // Create a workflow and sync
  const wf = validateWorkflowDefinition({
    id: 'svc-wf',
    name: 'Service WF',
    enabled: true,
    exposeAsTool: true,
    steps: [{ id: 's1', service: 'folder', tool: 'read_file' }],
    schedule: { cron: '0 * * * *', timezone: 'UTC', enabled: true, allowUnattendedWrite: false },
  });
  await svc.getWorkflowStore().upsert(wf);
  svc.syncWorkflows();

  // Telemetry via recordRun hook
  svc.getWorkflowStore().recordRun({
    runId: 'r1',
    workflowId: 'svc-wf',
    workflowName: 'Service WF',
    trigger: 'cron',
    status: 'failed',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 12,
    steps: {},
    error: 'boom',
  });
  const tel = svc.getTelemetry();
  assert.equal(tel.workflowRuns, 1);
  assert.equal(tel.scheduledRuns, 1);
  assert.equal(tel.failedRuns, 1);

  // Status
  const status = svc.getStatus();
  const wfDetails = /** @type {{ total: number, macros: number }} */ (status.details?.workflows);
  assert.equal(wfDetails.total, 1);
  assert.equal(wfDetails.macros, 1);

  // Webhook secrets
  assert.throws(() => svc.rotateWebhookSecret('missing'), /not found/);
  const rotated = svc.rotateWebhookSecret('svc-wf');
  assert.ok(rotated.secret.length >= 16);
  const deleted = svc.deleteWebhookSecret('svc-wf');
  assert.equal(deleted.deleted, true);

  // Panel state & approvalQueue unavailable fail-closed
  const panel = /** @type {any} */ (await svc.callTool('automation_open_panel', {}, LOCAL_CTX));
  assert.equal(panel.workflows.length, 1);
  await assert.rejects(
    () => svc.callTool('automation_workflow_delete', { workflow_id: 'svc-wf' }, LOCAL_CTX),
    /approval queue is unavailable/i
  );

  // _isToolVisibleForCaller for non-macro and missing macro
  assert.equal(svc._isToolVisibleForCaller(/** @type {any} */ ({ name: 'automation_workflow_list' }), LOCAL_CTX), true);
  assert.equal(svc._isToolVisibleForCaller(/** @type {any} */ ({ name: 'macro_does-not-exist' }), LOCAL_CTX), false);

  // _onToolExecuted increments totalRequests
  const beforeReqs = svc.getTelemetry().totalRequests;
  svc._onToolExecuted(/** @type {any} */ ({ name: 'automation_workflow_list' }), {});
  assert.equal(svc.getTelemetry().totalRequests, beforeReqs + 1);
});
