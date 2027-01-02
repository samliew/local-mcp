// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_WIZARD_MODES,
  renderProviderWizardClientJs,
  renderProviderWizardModalHtml,
} from '../../src/shared/provider-wizard-view.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';

test('renderProviderWizardModalHtml and renderProviderWizardClientJs render valid 3-step AI provider wizard', () => {
  const html = renderProviderWizardModalHtml();
  assert.match(html, /id="shared-provider-wizard"/);
  assert.match(html, /data-prov-wiz-pill="1"/);
  assert.match(html, /data-prov-wiz-pill="3"/);
  assert.match(html, /id="prov-wiz-scan-out"[^>]*data-idiomorph-ignore="true"/);
  assert.match(html, /id="prov-wiz-test-out"[^>]*data-idiomorph-ignore="true"/);
  assert.equal(PROVIDER_WIZARD_MODES.length, 3);

  const js = renderProviderWizardClientJs();
  assert.doesNotThrow(() => new Function(js));
  assert.match(js, /\/api\/agent\/probe/);
  assert.match(js, /\/api\/agent\/secrets/);
  assert.match(js, /\/api\/agent\/test/);
  assert.match(js, /\/api\/settings/);
});

test('renderSharedDashboardView embeds Guided AI Setup button and modal', () => {
  const html = renderSharedDashboardView({
    services: [],
    tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
    linkMode: 'oauth',
    keys: [],
    pendingOAuth: [],
    oauthClients: [],
  });
  assert.match(html, /data-action="open-provider-wizard"/);
  assert.match(html, /id="shared-provider-wizard"/);
});
