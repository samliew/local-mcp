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
      'local-fallback-order',
      'cloud-fallback-order',
      'agent-secrets-list',
      'agent-test-result',
      'sec-setup',
      'setup-steps-list',
      'autosave-pill',
      'sec-security',
      'sec-agent',
      'sec-api-keys',
      'set-funnel-port',
      'set-funnel-path',
      'set-startup',
      'set-startup-desc',
      'set-pw-ignore-roots',
      'set-pw-block-sw',
      'set-pw-background',
      'set-pw-no-tab-group',
      'set-pw-nav-ms',
      'set-pw-caps',
      'set-pw-viewport',
      'set-pw-console',
      'set-pw-redact',
      'shots-strip',
      'approval-list',
      'audit-tbody',
      'sec-settings-io',
      'btn-export-settings',
      'btn-import-settings',
      'import-settings-file',
      'export-include-secrets',
      'synthetic-tools-count',
      'synthetic-tools-meta',
      'synthetic-tools-list',
    ];
    for (const id of requiredIds) {
      assert.ok(html.includes(`id="${id}"`), `Expected element id="${id}" in dashboard HTML`);
    }

    // Verify section ordering: Security Guardrails -> Task Agent -> API Keys
    const idxSecurity = html.indexOf('id="sec-security"');
    const idxAgent = html.indexOf('id="sec-agent"');
    const idxKeys = html.indexOf('id="sec-api-keys"');
    assert.ok(
      idxSecurity < idxAgent && idxAgent < idxKeys,
      'Expected sec-security before sec-agent before sec-api-keys'
    );

    assert.match(html, /class="sticky-header"/);
    assert.match(html, /class="section-nav"/);
    assert.match(html, /data-select-model/);
    assert.match(html, /data-cloud-model/);
    assert.match(html, /data-toggle-provider/);
    assert.match(html, /class="field-desc"/);
    assert.match(html, /agentSecrets/);
    assert.ok(!html.includes('llm-secrets.json'), 'llm-secrets.json should no longer appear in dashboard HTML');
    assert.match(html, /data-section-id="sec-security"/);
    assert.match(html, /mmlmfjhmonkocbjadbfplnigmagldckm/);
    assert.ok(!html.includes('href="#sec-settings-io"'), 'sec-settings-io must be excluded from header nav');
    assert.match(html, /Setup Tailscale Funnel/);
    assert.match(html, /data-setup-action="enable-funnel"/);
    assert.ok(!html.includes('Verify Funnel'), 'Verify Funnel should be replaced by Setup Tailscale Funnel');

    const fontMatches = [...html.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)];
    assert.ok(fontMatches.length > 0, 'Expected CSS font-size declarations');
    for (const m of fontMatches) {
      assert.ok(Number(m[1]) >= 14, `Expected font-size >= 14px, found ${m[0]}`);
    }

    // Verify provider toggle does not get blocked by activeElement checkbox guard and updates optimistically
    assert.match(html, /activeEl\.type !== 'checkbox'/);
    assert.match(html, /item\.enabled = enabled;\s*\}\s*renderAgentSection\(\);/);
    assert.match(html, /<h2>Synthetic MCP Tools<\/h2>/);
    assert.match(html, /id="set-humanize-mode"/);
    assert.match(html, /value="careful"/);
  });
});
