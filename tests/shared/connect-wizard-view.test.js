// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONNECT_ACCESS_MODES,
  CONNECT_AI_CLIENTS,
  renderConnectWizardClientJs,
  renderConnectWizardModalHtml,
} from '../../src/shared/connect-wizard-view.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';

test('renderConnectWizardModalHtml renders 3-step access and AI client connect wizard', () => {
  const html = renderConnectWizardModalHtml({
    localUrl: 'http://127.0.0.1:8932/mcp',
    publicUrl: 'https://demo.trycloudflare.com/mcp',
    currentProvider: 'cloudflare-quick',
    linkMode: 'oauth',
  });
  assert.match(html, /id="shared-connect-wizard"/);
  assert.match(html, /data-conn-wiz-pill="1"/);
  assert.match(html, /data-conn-wiz-pill="3"/);
  assert.match(html, /id="conn-wiz-status-out"[^>]*data-idiomorph-ignore="true"/);
  assert.match(html, /id="conn-wiz-client-snippet"[^>]*data-idiomorph-ignore="true"/);
  assert.equal(CONNECT_ACCESS_MODES.length, 4);
  assert.equal(CONNECT_AI_CLIENTS.length, 5);
});

test('renderConnectWizardClientJs produces syntactically valid JS', () => {
  const js = renderConnectWizardClientJs({ localUrl: 'http://127.0.0.1:8932/mcp', currentProvider: 'none' });
  assert.doesNotThrow(() => new Function(js));
  assert.match(js, /\/api\/tunnel\/provider/);
  assert.match(js, /\/api\/shared\/settings/);
});

test('renderSharedDashboardView embeds Guided Connect Wizard button and modal', () => {
  const html = renderSharedDashboardView({
    services: [],
    tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
    linkMode: 'oauth',
    keys: [],
    pendingOAuth: [],
    oauthClients: [],
  });
  assert.match(html, /data-action="open-connect-wizard"/);
  assert.match(html, /id="shared-connect-wizard"/);
});
