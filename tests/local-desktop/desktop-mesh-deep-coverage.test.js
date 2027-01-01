// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  matchLocalHostNodeFromDevicesJson,
  MeshCentralManager,
  parseShareIdsFromOutput,
  redactMeshCentralLog,
  waitForLocalPort,
  waitForLocalPortRelease,
} from '../../src/local-desktop/meshcentral-manager.js';
import { createDesktopTools } from '../../src/local-desktop/tools.js';
import { createTempDir } from '../helpers/test-utils.js';

/** @param {import('../../src/shared/mcp-service-base.js').McpToolEntry[]} tools */
function toolMap(tools) {
  return new Map(tools.map((t) => [t.name, t]));
}

test('meshcentral-manager helpers cover device matching, share parsing, redaction, and port waits', async () => {
  assert.deepEqual(matchLocalHostNodeFromDevicesJson('', 'myhost'), {
    localNodeId: null,
    agentEnrolled: false,
    agentOnline: false,
  });
  assert.deepEqual(matchLocalHostNodeFromDevicesJson('not-json', 'myhost'), {
    localNodeId: null,
    agentEnrolled: false,
    agentOnline: false,
  });
  assert.deepEqual(matchLocalHostNodeFromDevicesJson('{}', 'myhost'), {
    localNodeId: null,
    agentEnrolled: false,
    agentOnline: false,
  });
  assert.deepEqual(
    matchLocalHostNodeFromDevicesJson(
      JSON.stringify([null, { name: 'no-id' }, { _id: 'other', name: 'someone-else', conn: 1 }]),
      'myhost.local'
    ),
    { localNodeId: null, agentEnrolled: false, agentOnline: false }
  );
  // Prefers online match over offline match on short hostname
  assert.deepEqual(
    matchLocalHostNodeFromDevicesJson(
      JSON.stringify([
        { _id: 'node-off', name: 'myhost.lan', conn: 0 },
        { _id: 'node-on', host: 'MYHOST.example', conn: 1 },
      ]),
      'myhost'
    ),
    { localNodeId: 'node-on', agentEnrolled: true, agentOnline: true }
  );

  assert.deepEqual(parseShareIdsFromOutput(''), []);
  assert.equal(redactMeshCentralLog(''), '');
  assert.equal(redactMeshCentralLog('token=supersecret123', ['supersecret123']).includes('supersecret123'), false);

  // waitForLocalPort: immediate resolve, aborted, exited, timeout
  await waitForLocalPort(
    12345,
    500,
    () => null,
    async () => true
  );
  await assert.rejects(
    () =>
      waitForLocalPort(
        12345,
        500,
        () => 'aborted',
        async () => false
      ),
    /aborted/
  );
  await assert.rejects(
    () =>
      waitForLocalPort(
        12345,
        500,
        () => 'exited',
        async () => false
      ),
    /exited/
  );
  await assert.rejects(
    () =>
      waitForLocalPort(
        12345,
        20,
        () => null,
        async () => false
      ),
    /Timed out/
  );

  // waitForLocalPortRelease: already closed, closes after retries, timeout
  await waitForLocalPortRelease(12345, 500, async () => false);
  let calls = 0;
  await waitForLocalPortRelease(12345, 500, async () => {
    calls += 1;
    return calls < 2;
  });
  await waitForLocalPortRelease(12345, 20, async () => true);
});

test('MeshCentralManager covers autoRestart, log ring buffer, tailscale cert, and share revocation', async (t) => {
  const dir = await createTempDir('mesh-deep-', t);
  /** @type {string[]} */
  const logged = [];
  let execCalls = 0;

  const mgr = new MeshCentralManager({
    baseDir: dir,
    settings: /** @type {any} */ ({ enabled: true, port: 4443, lanOnly: true, externalHost: '', loginUser: 'admin' }),
    log: (line) => logged.push(line),
    provisionTailscaleCertFn: async () => ({
      provisioned: true,
      updated: true,
      skipped: false,
      dnsName: 'host.ts.net',
      reason: 'ok',
    }),
    execFileFn: async (_file, args) => {
      execCalls += 1;
      const cmd = String(args[1] || '');
      if (cmd === 'ListDevices') {
        return {
          stdout: JSON.stringify([{ _id: 'node//local', name: 'testhost', conn: 1 }]),
          stderr: '',
        };
      }
      if (cmd === 'DeviceSharing' && !args.includes('--remove')) {
        return {
          stdout: JSON.stringify([{ _id: 'share-1' }, { _id: 'share-2' }]),
          stderr: '',
        };
      }
      if (cmd === 'DeviceSharing' && args.includes('share-2')) {
        throw new Error('remove failed');
      }
      return { stdout: '', stderr: '' };
    },
  });

  // setAutoRestart clears pending timer
  mgr.setAutoRestart(false);
  assert.equal(mgr.autoRestart, false);
  mgr.setAutoRestart(true);
  assert.equal(mgr.autoRestart, true);

  // updateSettings detects server-level change vs non-server change
  const changed = mgr.updateSettings({ port: 4444 });
  assert.equal(changed.serverSettingsChanged, true);
  const unchanged = mgr.updateSettings({ port: 4444 });
  assert.equal(unchanged.serverSettingsChanged, false);

  // _appendLog truncates buffer at 200 and skips blank lines
  for (let i = 0; i < 210; i += 1) {
    mgr._appendLog('stdout', `line-${i}\n\n`);
  }
  assert.ok(mgr.getLogs().length <= 200);
  assert.ok(logged.length >= 210);

  // provisionTailscaleCert delegates cleanly
  const certRes = await mgr.provisionTailscaleCert({ force: true });
  assert.equal(certRes.provisioned, true);

  // revokeAllActiveShares with custom execFileFn (no node matching local hostname -> 0)
  const noneRevoked = await mgr.revokeAllActiveShares(1_000);
  assert.equal(noneRevoked.revoked, 0);
  assert.ok(execCalls >= 1);

  // revokeAllActiveShares with cached _localNodeId and failing ListDevices
  const mgr2 = new MeshCentralManager({
    baseDir: path.join(dir, 'm2'),
    settings: /** @type {any} */ ({ enabled: true, port: 4445, lanOnly: true, externalHost: '', loginUser: 'admin' }),
    revokeActiveSharesFn: async () => ({ revoked: 3 }),
  });
  const rev2 = await mgr2.revokeAllActiveShares(1_000);
  assert.equal(rev2.revoked, 3);
});

test('createDesktopTools covers screen_ocr, window_list/focus/resize, window_batch_manage, and active_window', async () => {
  let readOnly = false;
  let allowScreenCapture = true;
  let allowWindowControl = true;
  let shouldFailFocus = false;

  const tools = toolMap(
    createDesktopTools(
      /** @type {any} */ ({
        screenshot: {
          capture: async () => Buffer.from('fake-png'),
        },
        ocr: async () => ({ text: 'hello token=secret1234567890', confidence: 90 }),
        activeWindow: async () => ({ supported: true, title: 'Editor', processName: 'code' }),
        window: {
          list: async () => [{ id: '1', title: 'Editor', processName: 'code' }],
          focus: async (/** @type {any} */ target) => {
            if (shouldFailFocus) throw new Error('focus boom');
            return { focused: true, ...target };
          },
          resize: async (/** @type {any} */ target) => ({ resized: true, ...target }),
        },
      })
    )
  );

  const makeCtx = (extra = {}) =>
    /** @type {any} */ ({
      getDesktopSecurity: () => ({ readOnly, allowScreenCapture, allowWindowControl }),
      approvalRequired: false,
      requestApproval: async () => ({ approved: true }),
      ...extra,
    });

  // active_window & window_list
  const active = await /** @type {any} */ (tools.get('active_window')).handler({}, makeCtx());
  assert.equal(active.title, 'Editor');
  const winList = await /** @type {any} */ (tools.get('window_list')).handler({}, makeCtx());
  assert.equal(winList.length, 1);

  // screen_ocr: disabled, invalid lang, success with redaction
  const ocr = /** @type {any} */ (tools.get('screen_ocr'));
  allowScreenCapture = false;
  await assert.rejects(() => ocr.handler({}, makeCtx()), /disabled/);
  allowScreenCapture = true;
  await assert.rejects(() => ocr.handler({ language: 'bad;lang' }, makeCtx()), /Invalid Tesseract/);
  const ocrRes = await ocr.handler({ screen: '0', language: 'eng' }, makeCtx());
  assert.ok(ocrRes.text.includes('hello'));

  // window_focus guards & success
  const focus = /** @type {any} */ (tools.get('window_focus'));
  readOnly = true;
  await assert.rejects(() => focus.handler({ id: '1' }, makeCtx()), /Read-Only/);
  readOnly = false;
  allowWindowControl = false;
  await assert.rejects(() => focus.handler({ id: '1' }, makeCtx()), /disabled/);
  allowWindowControl = true;
  await assert.rejects(
    () =>
      focus.handler(
        { id: '1' },
        makeCtx({
          approvalRequired: true,
          requestApproval: async () => {
            allowWindowControl = false;
            return { approved: true };
          },
        })
      ),
    /disabled while awaiting approval/
  );
  allowWindowControl = true;
  const focused = await focus.handler({ title: 'Editor' }, makeCtx());
  assert.equal(focused.focused, true);

  // window_resize guards & success
  const resize = /** @type {any} */ (tools.get('window_resize'));
  readOnly = true;
  await assert.rejects(() => resize.handler({ id: '1', x: 0, y: 0, width: 800, height: 600 }, makeCtx()), /Read-Only/);
  readOnly = false;
  allowWindowControl = false;
  await assert.rejects(() => resize.handler({ id: '1', x: 0, y: 0, width: 800, height: 600 }, makeCtx()), /disabled/);
  allowWindowControl = true;
  const resized = await resize.handler({ title: 'Editor', x: 10, y: 20, width: 800, height: 600 }, makeCtx());
  assert.equal(resized.resized, true);

  // window_batch_manage zodSchema refines, guards, mixed ops, stopOnError
  const batch = /** @type {any} */ (tools.get('window_batch_manage'));
  assert.equal(batch.zodSchema.safeParse({ operations: [{ action: 'focus' }] }).success, false);
  assert.equal(batch.zodSchema.safeParse({ operations: [{ action: 'resize', id: '1' }] }).success, false);
  readOnly = true;
  await assert.rejects(() => batch.handler({ operations: [{ action: 'focus', id: '1' }] }, makeCtx()), /Read-Only/);
  readOnly = false;
  allowWindowControl = false;
  await assert.rejects(() => batch.handler({ operations: [{ action: 'focus', id: '1' }] }, makeCtx()), /disabled/);
  allowWindowControl = true;

  const batchOk = await batch.handler(
    {
      operations: [
        { action: 'focus', id: '1' },
        { action: 'resize', title: 'Editor', x: 0, y: 0, width: 640, height: 480 },
      ],
    },
    makeCtx()
  );
  assert.equal(batchOk.succeeded, 2);
  assert.equal(batchOk.failed, 0);

  shouldFailFocus = true;
  const batchStop = await batch.handler(
    {
      stop_on_error: true,
      operations: [
        { action: 'focus', id: '1' },
        { action: 'resize', id: '1', x: 0, y: 0, width: 640, height: 480 },
      ],
    },
    makeCtx()
  );
  assert.equal(batchStop.failed, 1);
  assert.equal(batchStop.results.length, 1);
});
