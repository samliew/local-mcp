// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderDashboardHtml } from '../../src/dashboard-ui.js';

describe('Dashboard UI markup and inline script contract', () => {
  it('renders valid HTML with syntax-checked inline JavaScript and required operator controls', () => {
    const html = renderDashboardHtml();
    assert.match(html, /^<!DOCTYPE html>/i);

    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(scriptMatch && scriptMatch[1], 'Expected inline <script> block in dashboard HTML');

    // Compile the inline script via vm.Script to catch any JS syntax errors at test time
    assert.doesNotThrow(() => {
      new vm.Script(scriptMatch[1], { filename: 'dashboard-ui.inline.js' });
    });

    const requiredIds = [
      'btn-pause',
      'btn-readonly',
      'btn-funnel',
      'btn-restart-pw',
      'btn-reveal',
      'btn-rotate',
      'btn-agent-probe',
      'btn-agent-test',
      'btn-save-agent-settings',
      'btn-save-settings',
      'local-runners-grid',
      'cloud-providers-grid',
      'agent-secrets-list',
      'shots-strip',
      'approval-list',
      'audit-tbody',
    ];
    for (const id of requiredIds) {
      assert.ok(html.includes(`id="${id}"`), `Expected element id="${id}" in dashboard HTML`);
    }

    assert.match(html, /data-select-model/);
    assert.match(html, /data-toggle-provider/);
    assert.match(html, /agent\.secrets/);
  });
});
