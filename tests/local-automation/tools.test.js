// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildMacroTools, createAutomationTools } from '../../src/local-automation/tools.js';

/**
 * Helper to look up a tool by name from an array.
 *
 * @param {Array<{ name: string, [key: string]: any }>} tools
 * @param {string} name
 */
function findTool(tools, name) {
  const t = tools.find((item) => item.name === name);
  assert.ok(t, `Expected tool ${name}`);
  return t;
}

describe('Local Automation tools and dynamic macro projection', () => {
  const sampleWorkflow = {
    id: 'daily_digest',
    name: 'Daily Digest',
    description: 'Summarise files',
    enabled: true,
    exposeAsTool: true,
    inputs: {
      query: { type: 'string', required: true, description: 'Search query' },
      limit: { type: 'number', default: 5 },
    },
    steps: [{ id: 's1', tool: 'list_files', args: {} }],
    schedule: { cron: '0 9 * * *', timezone: 'UTC', enabled: false, allowUnattendedWrite: true },
  };

  it('lists workflows, dry-runs, runs with caller scopes, and enforces read-only on schedule toggle', async () => {
    let readOnly = false;
    let approvalCalled = false;
    let scheduleEnabled = false;
    /** @type {any} */
    let lastRunOpts = null;

    const store = {
      list: () => [{ ...sampleWorkflow, schedule: { ...sampleWorkflow.schedule, enabled: scheduleEnabled } }],
      get: (/** @type {string} */ id) =>
        id === 'daily_digest'
          ? { ...sampleWorkflow, schedule: { ...sampleWorkflow.schedule, enabled: scheduleEnabled } }
          : null,
      listRuns: () => [],
      getRun: () => null,
      updateSchedule: (/** @type {string} */ id, /** @type {{ enabled: boolean }} */ patch) => {
        scheduleEnabled = patch.enabled;
        return { ...sampleWorkflow, id, schedule: { ...sampleWorkflow.schedule, enabled: scheduleEnabled } };
      },
    };
    const runner = {
      analyzeWorkflow: () => ({
        requiredScopes: ['folder:read'],
        writeSteps: ['write_file'],
      }),
      dryRun: () => ({ ok: true, stepCount: 1, writeSteps: ['write_file'] }),
      run: async (/** @type {any} */ _wf, /** @type {any} */ opts) => {
        lastRunOpts = opts;
        return { id: 'run-1', status: 'succeeded', steps: [] };
      },
      cancelRun: () => false,
    };

    const tools = createAutomationTools(
      /** @type {any} */ ({
        getStore: () => store,
        getRunner: () => runner,
        getScheduler: () => ({ listSchedules: () => [] }),
        isEffectiveReadOnly: () => readOnly,
        requireApproval: async () => {
          approvalCalled = true;
        },
        getPanelState: () => ({ state: 'running', workflows: [] }),
      })
    );

    const listRes = await findTool(tools, 'automation_workflow_list').handler({}, { isLocalhost: true });
    assert.equal(listRes.structuredContent.workflows.length, 1);

    const dryRes = await findTool(tools, 'automation_workflow_dry_run').handler(
      { id: 'daily_digest' },
      { isLocalhost: true }
    );
    assert.equal(dryRes.structuredContent.ok, true);

    const runRes = await findTool(tools, 'automation_workflow_run').handler(
      { id: 'daily_digest', inputs: { query: 'test' } },
      { scopes: ['folder:read', 'automation:write'], isLocalhost: true }
    );
    assert.equal(runRes.structuredContent.status, 'succeeded');
    assert.deepEqual(lastRunOpts.callerScopes, ['folder:read', 'automation:write']);

    // Enabling unattended write schedule triggers approval gate
    const toggleRes = await findTool(tools, 'automation_schedule_toggle').handler(
      { id: 'daily_digest', enabled: true },
      { isLocalhost: true }
    );
    assert.equal(approvalCalled, true);
    assert.equal(toggleRes.structuredContent.schedule.enabled, true);

    // Read-Only Mode blocks schedule toggle
    readOnly = true;
    await assert.rejects(
      () =>
        findTool(tools, 'automation_schedule_toggle').handler(
          { id: 'daily_digest', enabled: false },
          { isLocalhost: true }
        ),
      /Read-Only Mode/i
    );

    // Panel tool forwards isLocalhost & toolProfile
    const panelRes = await findTool(tools, 'automation_open_panel').handler(
      {},
      { isLocalhost: true, toolProfile: 'readonly' }
    );
    assert.equal(panelRes.isLocalhost, true);
    assert.equal(panelRes.toolProfile, 'readonly');
  });

  it('buildMacroTools projects enabled exposeAsTool workflows as macro_<id> with zodSchema and annotations', async () => {
    const store = {
      list: () => [sampleWorkflow],
      get: (/** @type {string} */ id) => (id === 'daily_digest' ? sampleWorkflow : null),
    };
    const runner = {
      analyzeWorkflow: () => ({ requiredScopes: ['folder:read'], writeSteps: [] }),
      run: async (/** @type {any} */ _wf, /** @type {any} */ opts) => ({
        id: 'macro-run-1',
        status: 'succeeded',
        inputs: opts.inputs,
      }),
    };

    const macros = buildMacroTools(/** @type {any} */ ({ getStore: () => store, getRunner: () => runner }));
    assert.equal(macros.length, 1);
    assert.equal(macros[0].name, 'macro_daily_digest');
    assert.equal(macros[0].requiredScope, 'automation:read');
    assert.equal(macros[0].annotations.readOnlyHint, true);

    const res = await macros[0].handler({ query: 'hello' }, { scopes: ['automation:read'], isLocalhost: true });
    assert.equal(/** @type {any} */ (res.structuredContent).status, 'succeeded');
    assert.deepEqual(/** @type {any} */ (res.structuredContent).inputs, { query: 'hello' });
  });

  it('renders /automation dashboard with CM sync, scoped webhook regex, modal DAG details, and mobile table classes', async () => {
    const { renderAutomationDashboardView } = await import('../../src/local-automation/dashboard-view.js');
    const html = renderAutomationDashboardView({
      settings: {},
      status: { state: 'running' },
      services: [{ id: 'automation', name: 'Local Automation', enabled: true, state: 'running' }],
      workflows: [],
      schedules: [],
      activeRuns: [],
      recentRuns: [],
    });
    assert.match(html, /class="btn primary btn-sm"[^>]*open-automation-wizard/);
    assert.match(html, /class="btn btn-sm"[^>]*wf-editor-modal/);
    assert.match(html, /class="col-name"/);
    assert.match(html, /class="col-badges"/);
    assert.match(html, /id="wf-dag-step-detail"/);
    assert.match(html, /id="wf-webhook-secret-dialog" class="lmcp-form-dialog/);
    assert.doesNotMatch(html, /class="modal-card"/);
    assert.doesNotMatch(html, /style="display:none;"/);
    assert.match(html, /window\.LmcpEditor\.syncFromTextarea/);
    assert.match(html, /class="lmcp-form-dialog-footer"/);
    assert.doesNotMatch(html, /workflow below/);

    // Verify emitted webhook regex only flips enabled inside webhook:, never sibling schedule:
    const webhookSample =
      'schedule:\n  enabled: false\n  cron: "0 * * * *"\nwebhook:\n  notifyOn: failure\n  enabled: false\n';
    const webhookRe = /^(webhook:\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+enabled:\s*)false/m;
    assert.equal(
      webhookSample.replace(webhookRe, '$1true'),
      'schedule:\n  enabled: false\n  cron: "0 * * * *"\nwebhook:\n  notifyOn: failure\n  enabled: true\n'
    );
    const siblingOnly = 'webhook:\n  enabled: true\nschedule:\n  enabled: false\n';
    assert.equal(siblingOnly.replace(webhookRe, '$1true'), siblingOnly);
  });
});
