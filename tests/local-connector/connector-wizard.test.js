// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import vm from 'node:vm';
import { createTempDir } from '../helpers/test-utils.js';
import { renderConnectorDashboardView } from '../../src/local-connector/dashboard-view.js';
import { GOOGLE_SCOPE_PRESETS, listConnectorPresets } from '../../src/local-connector/presets.js';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import {
  renderConnectorWizardModalHtml,
  renderConnectorWizardScript,
  renderCredentialsProfileModalHtml,
} from '../../src/local-connector/wizard-view.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { SettingsStore } from '../../src/shared/settings-store.js';

/**
 * Generates a realistic dummy Google Service Account JSON payload for testing.
 *
 * @param {string} [email]
 * @returns {string}
 */
function makeFakeServiceAccountJson(email = 'wizard-sa@demo-proj.iam.gserviceaccount.com') {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return JSON.stringify({
    type: 'service_account',
    project_id: 'demo-proj',
    private_key_id: 'key-12345',
    private_key: pem,
    client_email: email,
    token_uri: 'https://oauth2.googleapis.com/token',
  });
}

describe('Local Connector Guided Wizard & Shared Credential Profiles', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {SettingsStore} */
  let settingsStore;
  /** @type {LocalConnectorService} */
  let connectorService;
  /** @type {DashboardServer} */
  let dashboard;
  /** @type {string} */
  let baseUrl = '';

  before(async () => {
    tmpDir = await createTempDir('lmcp-conn-wiz-');
    settingsStore = new SettingsStore(path.join(tmpDir, 'config.json'));
    await settingsStore.load();
    await settingsStore.update({ services: { connector: { enabled: true } } });

    const auditLog = new AuditLog({ maxEntries: 100 });
    connectorService = new LocalConnectorService({
      settingsStore,
      auditLog,
      getBlockedLocalPorts: () => [8932, 8933],
      getDashboardUrl: () => baseUrl || 'http://127.0.0.1:8933',
    });
    await connectorService.start();

    dashboard = new DashboardServer(
      /** @type {any} */ ({
        port: 0,
        host: '127.0.0.1',
        auditLog,
        controller: {
          getStatusSnapshot: async () => ({
            services: [connectorService.getStatus()],
            settings: settingsStore.getPublic(),
            audit: [],
          }),
          getState: async () => ({
            services: [connectorService.getStatus()],
            settings: settingsStore.getPublic(),
            audit: [],
          }),
          getConnectorDashboardState: async () => ({
            enabled: true,
            state: 'running',
            readOnly: false,
            globalReadOnly: false,
            connectorSettings: settingsStore.getPublic().services.connector,
            connections: connectorService.getConnectionStore().listPublic(),
            credentialProfiles: connectorService.listCredentialProfiles(),
            tools: [],
            disabledTools: [],
            audit: [],
            services: [connectorService.getStatus()],
            dashboardBaseUrl: baseUrl,
          }),
          connectorUpsertCredential: async (/** @type {any} */ payload) => {
            return connectorService.upsertCredentialProfile(payload);
          },
          connectorSetCredentialSecrets: async (/** @type {string} */ id, /** @type {any} */ secrets) => {
            return connectorService.setCredentialProfileSecrets(id, secrets);
          },
          connectorCreateCredentialFromConnection: async (/** @type {any} */ payload) => {
            return connectorService.createCredentialProfileFromConnection(String(payload?.connectionId || ''), {
              id: typeof payload?.profileId === 'string' ? payload.profileId : payload?.id,
              name: typeof payload?.profileName === 'string' ? payload.profileName : payload?.name,
              allowedTokenOrigins: Array.isArray(payload?.allowedTokenOrigins)
                ? payload.allowedTokenOrigins.map(String)
                : undefined,
              bindSourceConnection:
                typeof payload?.bindSourceConnection === 'boolean' ? payload.bindSourceConnection : true,
            });
          },
        },
      })
    );
    const startedPort = await dashboard.start();
    baseUrl = `http://127.0.0.1:${startedPort}`;
  });

  after(async () => {
    await dashboard.stop();
    await connectorService.stop();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('exposes wizard metadata on all presets and expanded Google scope presets', () => {
    const presets = listConnectorPresets();
    assert.ok(presets.length >= 13);
    for (const p of presets) {
      assert.ok(typeof p.category === 'string' && p.category.length > 0, `Preset ${p.id} missing category`);
      assert.ok(typeof p.description === 'string' && p.description.length > 0, `Preset ${p.id} missing description`);
      if (p.id === 'github' || p.id === 'google-cloud-sa' || p.id === 'discord') {
        assert.ok(p.authLabels && typeof p.authLabels === 'object', `Preset ${p.id} missing authLabels`);
      }
    }
    const scopeIds = GOOGLE_SCOPE_PRESETS.map((s) => s.id);
    assert.ok(scopeIds.includes('drive'));
    assert.ok(scopeIds.includes('youtube'));
    assert.ok(scopeIds.includes('youtube-upload'));
  });

  it('imports Google Service Account JSON into a Shared Credential Profile via route without leaking privateKey', async () => {
    const createRes = await fetch(`${baseUrl}/api/connector/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'gcp-shared-sa',
        name: 'GCP Shared SA',
        auth: {
          type: 'oauth2',
          oauth2: {
            grant: 'jwt_bearer',
            tokenUrl: 'https://oauth2.googleapis.com/token',
            scopes: ['https://www.googleapis.com/auth/drive'],
          },
        },
        allowedTokenOrigins: ['https://*.googleapis.com'],
      }),
    });
    assert.equal(createRes.status, 200);

    const saJson = makeFakeServiceAccountJson('shared-sa@demo-proj.iam.gserviceaccount.com');
    const secretRes = await fetch(`${baseUrl}/api/connector/credentials/secrets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'gcp-shared-sa',
        secrets: { serviceAccountJson: saJson },
      }),
    });
    assert.equal(secretRes.status, 200);
    const bodyText = await secretRes.text();
    assert.ok(!bodyText.includes('BEGIN PRIVATE KEY'), 'Response must never leak private key PEM');
    const data = JSON.parse(bodyText);
    assert.equal(data.ok, true);
    assert.equal(data.auth.oauth2.grant, 'jwt_bearer');
    assert.equal(data.auth.oauth2.serviceAccountEmail, 'shared-sa@demo-proj.iam.gserviceaccount.com');
    assert.equal(data.secretsConfigured.privateKey, true);
  });

  it('copies connection auth to a Shared Credential Profile with bindSourceConnection true and false', async () => {
    await connectorService.getConnectionStore().upsert({
      id: 'source-sa-conn',
      name: 'Source SA Connection',
      kind: 'rest',
      baseUrl: 'https://www.googleapis.com',
      allowedOrigins: ['https://*.googleapis.com'],
      auth: {
        type: 'oauth2',
        oauth2: {
          grant: 'jwt_bearer',
          tokenUrl: 'https://oauth2.googleapis.com/token',
          scopes: ['https://www.googleapis.com/auth/drive'],
        },
      },
    });
    await connectorService.importServiceAccountJson('source-sa-conn', makeFakeServiceAccountJson());

    // 1. Copy WITHOUT binding source connection
    const copyOnlyRes = await fetch(`${baseUrl}/api/connector/credentials/from-connection`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectionId: 'source-sa-conn',
        profileId: 'source-sa-copy-only',
        profileName: 'Source SA Copy Only',
        bindSourceConnection: false,
      }),
    });
    assert.equal(copyOnlyRes.status, 200);
    const copyOnlyText = await copyOnlyRes.text();
    assert.ok(!copyOnlyText.includes('BEGIN PRIVATE KEY'));
    const copyOnlyJson = JSON.parse(copyOnlyText);
    assert.equal(copyOnlyJson.profile.id, 'source-sa-copy-only');
    assert.equal(copyOnlyJson.profile.secretsConfigured.privateKey, true);
    assert.equal(copyOnlyJson.profile.connectionIds.length, 0);
    const unboundConn = connectorService.getConnectionStore().get('source-sa-conn');
    assert.equal(unboundConn?.credentialId ?? null, null);

    // 2. Copy AND bind source connection (default bindSourceConnection: true)
    const bindRes = await fetch(`${baseUrl}/api/connector/credentials/from-connection`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectionId: 'source-sa-conn',
        profileId: 'source-sa-bound',
        profileName: 'Source SA Bound',
        bindSourceConnection: true,
      }),
    });
    assert.equal(bindRes.status, 200);
    const bindJson = await bindRes.json();
    assert.equal(bindJson.profile.id, 'source-sa-bound');
    assert.deepEqual(bindJson.profile.connectionIds, ['source-sa-conn']);
    const boundConn = connectorService.getConnectionStore().get('source-sa-conn');
    assert.equal(boundConn?.credentialId, 'source-sa-bound');
    assert.equal(
      boundConn?.secrets?.privateKey ?? undefined,
      undefined,
      'Redundant inline secret must be cleared when bound'
    );

    // 2b. Reject copying from a connection that already references a credentialId
    const alreadyBoundRes = await fetch(`${baseUrl}/api/connector/credentials/from-connection`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'source-sa-conn', profileId: 'source-sa-second' }),
    });
    assert.equal(alreadyBoundRes.status, 400);

    // 2c. Reject duplicate profileId conflict
    await connectorService.getConnectionStore().upsert(
      {
        id: 'dup-src-conn',
        name: 'Dup Source',
        kind: 'rest',
        baseUrl: 'https://api.example.com',
        auth: { type: 'bearer' },
        secrets: { apiKey: 'tok-dup' },
      },
      { allowSecrets: true }
    );
    const dupRes = await fetch(`${baseUrl}/api/connector/credentials/from-connection`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'dup-src-conn', profileId: 'source-sa-bound' }),
    });
    assert.equal(dupRes.status, 409);

    // 3. Reject copying from a connection with auth.type === 'none'
    await connectorService.getConnectionStore().upsert({
      id: 'no-auth-conn',
      name: 'No Auth Conn',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      auth: { type: 'none' },
    });
    const badRes = await fetch(`${baseUrl}/api/connector/credentials/from-connection`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'no-auth-conn' }),
    });
    assert.equal(badRes.status, 400);
  });

  it('renders wizard modal, upgraded credentials modal, Share Auth button, and valid inline JS', () => {
    const html = renderConnectorDashboardView({
      enabled: true,
      state: 'running',
      connections: [
        {
          id: 'inline-bearer',
          name: 'Inline Bearer',
          kind: 'rest',
          baseUrl: 'https://api.github.com',
          auth: { type: 'bearer' },
          secretsConfigured: { apiKey: true },
        },
        {
          id: 'shared-bound',
          name: 'Shared Bound',
          kind: 'rest',
          baseUrl: 'https://www.googleapis.com',
          credentialId: 'gcp-shared-sa',
          auth: { type: 'oauth2', oauth2: { grant: 'jwt_bearer' } },
        },
      ],
      credentialProfiles: [
        {
          id: 'gcp-shared-sa',
          name: 'GCP Shared SA',
          auth: { type: 'oauth2', oauth2: { grant: 'jwt_bearer' } },
          allowedTokenOrigins: ['https://*.googleapis.com'],
        },
      ],
      dashboardBaseUrl: 'http://127.0.0.1:8933',
    });

    assert.ok(!html.includes('<style'), 'Must not contain inline <style> tags');
    assert.ok(html.includes('id="conn-wizard-modal"'));
    assert.ok(html.includes('data-action="conn-wiz-switch-advanced"'));
    assert.ok(html.includes('data-action="conn-switch-to-wizard"'));
    assert.ok(html.includes('id="conn-cred-copy-source"'));
    assert.ok(html.includes('id="conn-cred-sa-file"'));
    assert.ok(html.includes('id="conn-cred-sa-json"'));
    assert.ok(html.includes('data-action="conn-cred-copy-from" data-conn-id="inline-bearer"'));
    assert.ok(!html.includes('data-action="conn-cred-copy-from" data-conn-id="shared-bound"'));

    // Verify standalone helpers render cleanly
    const wizHtml = renderConnectorWizardModalHtml({
      presets: listConnectorPresets(),
      redirectUri: 'http://127.0.0.1:8933/connector/oauth/callback',
    });
    assert.ok(wizHtml.includes('data-wiz-select-preset="google-cloud-sa"'));
    assert.ok(wizHtml.includes('data-wiz-select-custom="mcp"'));
    assert.ok(wizHtml.includes('id="conn-wiz-allow-remote-mcp"'));
    assert.ok(wizHtml.includes('data-action="conn-wiz-copy-redirect"'));
    assert.ok(wizHtml.includes('aria-current="step"'));
    assert.ok(wizHtml.includes('role="radio"'));
    assert.ok(wizHtml.includes('id="conn-wiz-live"'));
    assert.ok(wizHtml.includes('id="conn-wiz-mobile-step"'));
    assert.ok(wizHtml.includes('id="conn-wiz-search-empty"'));
    assert.ok(wizHtml.includes('class="wizard-copy-row"'));
    assert.ok(wizHtml.includes('data-action="conn-wiz-sa-upload"'));
    assert.ok(wizHtml.includes('id="conn-wiz-step1-radiogroup"'));

    const credHtml = renderCredentialsProfileModalHtml({ connections: [] });
    assert.ok(credHtml.includes('id="conn-credentials-modal"'));

    // Verify inline wizard client script compiles cleanly in node:vm
    const scriptTag = renderConnectorWizardScript();
    const innerScript = scriptTag.replace(/^<script>/, '').replace(/<\/script>$/, '');
    assert.doesNotThrow(() => new vm.Script(innerScript));
  });
});
