// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SSH_WIZARD_SOURCES,
  renderSshWizardClientJs,
  renderSshWizardModalHtml,
} from '../../src/local-ssh/wizard-view.js';
import { renderSshDashboardHtml } from '../../src/local-ssh/dashboard-view.js';

test('renderSshWizardModalHtml and renderSshWizardClientJs render valid 3-step SSH wizard', () => {
  const html = renderSshWizardModalHtml();
  assert.match(html, /id="ssh-host-wizard"/);
  assert.match(html, /data-ssh-wiz-pill="1"/);
  assert.match(html, /data-ssh-wiz-pill="3"/);
  assert.match(html, /id="ssh-wiz-test-out"[^>]*data-idiomorph-ignore="true"/);
  assert.match(html, /id="ssh-wiz-pin-btn"/);
  assert.equal(SSH_WIZARD_SOURCES.length, 2);

  const js = renderSshWizardClientJs();
  assert.doesNotThrow(() => new Function(js));
  assert.match(js, /\/api\/ssh\/hosts/);
  assert.match(js, /\/api\/ssh\/import/);
  assert.match(js, /\/api\/ssh\/test/);
});

test('renderSshDashboardHtml embeds Guided SSH Wizard button and modal', () => {
  const html = renderSshDashboardHtml({
    services: [],
    hosts: [],
    tools: [],
    audit: [],
    settings: {},
    status: {},
  });
  assert.match(html, /data-action="open-ssh-wizard"/);
  assert.match(html, /id="ssh-host-wizard"/);
});
