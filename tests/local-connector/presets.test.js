// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONNECTOR_PRESETS,
  GOOGLE_SCOPE_PRESETS,
  getConnectorPreset,
  listConnectorPresets,
} from '../../src/local-connector/presets.js';

test('CONNECTOR_PRESETS is frozen and contains unique valid preset entries', () => {
  assert.equal(Object.isFrozen(CONNECTOR_PRESETS), true);
  assert.equal(CONNECTOR_PRESETS.length, 13);

  const ids = new Set();
  for (const preset of CONNECTOR_PRESETS) {
    assert.equal(Object.isFrozen(preset), true);
    assert.ok(preset.id.length > 0);
    assert.ok(!ids.has(preset.id), `Duplicate preset id: ${preset.id}`);
    ids.add(preset.id);
    assert.ok(['rest', 'graphql', 'webhook'].includes(preset.kind));
    assert.ok(Array.isArray(preset.authTypes) && preset.authTypes.length > 0);
    assert.equal(typeof preset.baseUrlEditable, 'boolean');
  }
});

test('getConnectorPreset normalises case and whitespace and returns null for unknown IDs', () => {
  const discord = getConnectorPreset('discord');
  assert.ok(discord);
  assert.equal(discord.id, 'discord');
  assert.equal(discord.kind, 'rest');

  assert.equal(getConnectorPreset('  DISCORD  '), discord);
  assert.equal(getConnectorPreset('Generic-GraphQL')?.id, 'generic-graphql');
  assert.equal(getConnectorPreset('does-not-exist'), null);
  assert.equal(getConnectorPreset(''), null);
  assert.equal(getConnectorPreset('   '), null);
});

test('listConnectorPresets returns defensive clones of presets and nested fields', () => {
  const listed = listConnectorPresets();
  assert.equal(listed.length, CONNECTOR_PRESETS.length);

  const github = listed.find((p) => p.id === 'github');
  assert.ok(github);
  github.authTypes.push('basic');
  github.defaultHeaders['X-Test'] = '1';
  if (github.oauth2) github.oauth2.scopes.push('repo');
  if (github.test) github.test.path = '/mutated';

  const originalGithub = getConnectorPreset('github');
  assert.ok(originalGithub);
  assert.ok(!originalGithub.authTypes.includes('basic'));
  assert.equal(originalGithub.defaultHeaders['X-Test'], undefined);
  assert.deepEqual(originalGithub.oauth2?.scopes, ['read:user']);
  assert.equal(originalGithub.test?.path, '/user');

  const discord = listed.find((p) => p.id === 'discord');
  assert.ok(discord?.apiKey);
  discord.apiKey.name = 'X-Mutated';
  assert.equal(getConnectorPreset('discord')?.apiKey?.name, 'Authorization');
});

test('google-cloud-sa preset and GOOGLE_SCOPE_PRESETS are frozen and defensively cloned', () => {
  const gcp = getConnectorPreset('google-cloud-sa');
  assert.ok(gcp);
  assert.equal(gcp.oauth2?.grant, 'jwt_bearer');
  assert.equal(gcp.oauth2?.usePkce, false);
  assert.deepEqual(gcp.allowedOrigins, ['https://*.googleapis.com']);
  assert.equal(Object.isFrozen(GOOGLE_SCOPE_PRESETS), true);
  assert.ok(GOOGLE_SCOPE_PRESETS.some((s) => s.scope.includes('cloud-platform.read-only')));

  const listed = listConnectorPresets();
  const clonedGcp = listed.find((p) => p.id === 'google-cloud-sa');
  assert.ok(clonedGcp?.allowedOrigins);
  clonedGcp.allowedOrigins.push('https://evil.example');
  assert.deepEqual(getConnectorPreset('google-cloud-sa')?.allowedOrigins, ['https://*.googleapis.com']);
});
