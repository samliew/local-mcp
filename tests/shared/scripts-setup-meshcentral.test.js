// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_DEVICE_GROUP_NAME,
  DEFAULT_DEVICE_GROUP_CONSENT,
  resolveDefaultMeshCentralBaseDir,
  resolveMeshCentralPaths,
  hasInternalMeshCentralCerts,
  extractLoginTokenKey,
  buildMeshCentralConfig,
} from '../../scripts/setup-meshcentral.mjs';

test('setup-meshcentral: constants and path resolution', () => {
  assert.equal(DEFAULT_DEVICE_GROUP_NAME, 'Local MCP');
  assert.equal(DEFAULT_DEVICE_GROUP_CONSENT, 69);

  const defaultDir = resolveDefaultMeshCentralBaseDir({});
  assert.ok(defaultDir.includes('meshcentral'));

  const customDir = resolveDefaultMeshCentralBaseDir({ LOCAL_MCP_MESHCENTRAL_DIR: '/tmp/mc-test' });
  assert.equal(customDir, path.resolve('/tmp/mc-test'));

  const paths = resolveMeshCentralPaths(path.join(os.tmpdir(), 'mc-unit-test'));
  assert.ok(paths.dataDir.endsWith('meshcentral-data'));
  assert.ok(paths.configFile.endsWith('config.json'));
  assert.equal(hasInternalMeshCentralCerts(paths), false);
});

test('extractLoginTokenKey: extracts hex token key from meshctrl output', () => {
  const hex = 'a'.repeat(160);
  assert.equal(extractLoginTokenKey(`some banner\n${hex}\n`), hex);
  assert.throws(() => extractLoginTokenKey('no token here'), /did not return a valid hexadecimal/);
});

test('buildMeshCentralConfig: builds valid config object with port and login settings', () => {
  const paths = resolveMeshCentralPaths(path.join(os.tmpdir(), 'mc-cfg-test'));
  const cfg = /** @type {{ settings: Record<string, unknown>, domains: Record<string, unknown> }} */ (
    buildMeshCentralConfig(
      { port: 4435, loginUser: 'admin' },
      { filesDir: paths.filesDir, backupsDir: paths.backupsDir }
    )
  );
  assert.equal(cfg.settings.Port, 4435);
  assert.ok(cfg.domains['']);
});
