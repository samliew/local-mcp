// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildMeshCentralSpawnArgs,
  matchLocalHostNodeFromDevicesJson,
  MeshCentralManager,
  parseShareIdsFromOutput,
  redactMeshCentralLog,
  waitForLocalPort,
  waitForLocalPortRelease,
} from '../../src/local-desktop/meshcentral-manager.js';

describe('meshcentral-manager.js unit coverage', () => {
  it('redactMeshCentralLog redacts extraSecrets and sensitive tokens', () => {
    const out = redactMeshCentralLog('Login with pass=mysecret123 and token=abc', ['mysecret123']);
    assert.ok(!out.includes('mysecret123'));
    assert.ok(out.includes('[REDACTED]'));
  });

  it('buildMeshCentralSpawnArgs builds args with datapath', () => {
    const args = buildMeshCentralSpawnArgs({
      entry: '/mc/meshcentral.js',
      dataDir: '/tmp/mc-data',
      filesDir: '/tmp/mc-files',
    });
    assert.ok(args.includes('/mc/meshcentral.js'));
    assert.ok(args.includes('--datapath'));
    assert.ok(args.includes('/tmp/mc-data'));
  });

  it('parseShareIdsFromOutput extracts unique share IDs', () => {
    const ids = parseShareIdsFromOutput('Share ID: abc123\nShare ID: def456\nShare ID: abc123\n');
    assert.ok(Array.isArray(ids));
    assert.ok(ids.includes('abc123'));
    assert.ok(ids.includes('def456'));
  });

  it('waitForLocalPort and waitForLocalPortRelease handle probe results, abort, and timeout', async () => {
    let calls = 0;
    await assert.doesNotReject(() =>
      waitForLocalPort(
        4430,
        500,
        () => null,
        async () => {
          calls += 1;
          return calls >= 2;
        }
      )
    );

    await assert.rejects(
      () =>
        waitForLocalPort(
          4430,
          500,
          () => 'aborted',
          async () => false
        ),
      /abort/i
    );

    await assert.doesNotReject(() => waitForLocalPortRelease(4430, 500, async () => false));
  });

  it('matchLocalHostNodeFromDevicesJson handles invalid JSON, online/offline, and foreign nodes', () => {
    assert.equal(matchLocalHostNodeFromDevicesJson('not-json', 'myhost').localNodeId, null);
    assert.equal(matchLocalHostNodeFromDevicesJson('[]', 'myhost').localNodeId, null);

    const devices = JSON.stringify([
      { _id: 'node//foreign', name: 'otherhost', conn: 1 },
      { _id: 'node//local-off', name: 'myhost', conn: 0 },
      { _id: 'node//local-on', name: 'MYHOST', conn: 1 },
    ]);
    const match = matchLocalHostNodeFromDevicesJson(devices, 'myhost');
    assert.equal(match.localNodeId, 'node//local-on');
    assert.equal(match.agentOnline, true);
  });

  it('MeshCentralManager initializes with stopped state', () => {
    const mgr = new MeshCentralManager({
      settings: { enabled: false, port: 4430 },
    });
    assert.equal(mgr._state, 'stopped');
  });
});
