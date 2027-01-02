// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTOMATION_WIZARD_SERVICE_TOOLS,
  AUTOMATION_WIZARD_TEMPLATES,
  renderAutomationWizardClientJs,
  renderAutomationWizardModalHtml,
} from '../../src/local-automation/wizard-view.js';
import { renderAutomationDashboardView } from '../../src/local-automation/dashboard-view.js';

test('renderAutomationWizardModalHtml renders 4-step workflow wizard with templates and triggers', () => {
  const html = renderAutomationWizardModalHtml();
  assert.match(html, /id="automation-workflow-wizard"/);
  assert.match(html, /data-auto-wiz-pill="1"/);
  assert.match(html, /data-auto-wiz-pill="4"/);
  assert.match(html, /id="auto-wiz-trigger-mode"/);
  assert.match(html, /id="auto-wiz-sched-freq"/);
  assert.match(html, /id="auto-wiz-steps-list"[^>]*data-idiomorph-ignore="true"/);
  assert.match(html, /id="auto-wiz-dryrun-out"[^>]*data-idiomorph-ignore="true"/);
  assert.ok(AUTOMATION_WIZARD_TEMPLATES.length >= 4);
  assert.ok(Array.isArray(AUTOMATION_WIZARD_SERVICE_TOOLS.folder));
});

test('renderAutomationWizardClientJs produces syntactically valid JS', () => {
  const js = renderAutomationWizardClientJs();
  assert.doesNotThrow(() => new Function(js));
  assert.match(js, /\/api\/automation\/workflows/);
  assert.match(js, /\/api\/automation\/workflows\/dry-run/);
});

test('renderAutomationDashboardView embeds Guided Workflow Wizard button and modal', () => {
  const html = renderAutomationDashboardView({
    services: [],
    workflows: [],
    schedules: [],
    activeRuns: [],
    recentRuns: [],
    tools: [],
    audit: [],
  });
  assert.match(html, /data-action="open-automation-wizard"/);
  assert.match(html, /id="automation-workflow-wizard"/);
});
