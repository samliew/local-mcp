// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { createDesktopTaskAgentTools } from '../../src/local-desktop/task-agent.js';
import { createDesktopTools, terminateOcrWorkers } from '../../src/local-desktop/tools.js';

/**
 * @param {import('../../src/shared/mcp-service-base.js').McpToolEntry[]} tools
 * @param {string} name
 */
function getTool(tools, name) {
  const t = tools.find((entry) => entry.name === name);
  assert.ok(t, `Expected tool ${name}`);
  return t;
}

/**
 * @param {Record<string, unknown>} [overrides]
 */
function makeDesktopCtx(overrides = {}) {
  const sec = {
    readOnly: false,
    allowScreenCapture: true,
    allowClipboardRead: true,
    allowClipboardWrite: true,
    allowWindowControl: true,
    allowDesktopInput: true,
    allowElevated: false,
    .../** @type {Record<string, unknown>} */ (overrides.security || {}),
  };
  return /** @type {any} */ ({
    approvalRequired: false,
    getDesktopSecurity: () => sec,
    requestApproval: async () => ({ approved: true }),
    ...overrides,
  });
}

test('desktop tools: desktop_snapshot error branches, formats, skipUnchanged, and truncated clipboard', async () => {
  await terminateOcrWorkers();
  const pngBuf = await sharp({
    create: { width: 64, height: 48, channels: 4, background: { r: 20, g: 40, b: 80, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const failingTools = createDesktopTools({
    clipboard: {
      read: async () => {
        throw new Error('clip read fail');
      },
      write: async () => {},
    },
    screenshot: {
      listDisplays: async () => {
        throw new Error('display list fail');
      },
      capture: async () => pngBuf,
    },
    activeWindow: async () => {
      throw new Error('active window fail');
    },
    window: {
      list: async () => {
        throw new Error('window list fail');
      },
    },
  });

  const snapErr = /** @type {any} */ (
    await getTool(failingTools, 'desktop_snapshot').handler(
      {
        include_displays: true,
        include_active_window: true,
        include_windows: true,
        include_clipboard: true,
        include_screenshot: true,
      },
      makeDesktopCtx({ security: { allowScreenCapture: false } })
    )
  );
  assert.match(snapErr.errors.displays, /display list fail/);
  assert.match(snapErr.errors.activeWindow, /active window fail/);
  assert.match(snapErr.errors.windows, /window list fail/);
  assert.match(snapErr.errors.clipboard, /clip read fail/);
  assert.match(snapErr.errors.screenshot, /disabled/);

  const okTools = createDesktopTools({
    clipboard: {
      read: async () => 'x'.repeat(70 * 1024),
      write: async () => {},
    },
    screenshot: {
      listDisplays: async () => [{ id: 'd1', width: 64, height: 48, left: 0, top: 0, dpiScale: 2 }],
      capture: async () => pngBuf,
    },
    activeWindow: async () => ({
      supported: true,
      title: 'Editor',
      bounds: { left: 2, top: 2, width: 32, height: 24 },
    }),
    window: {
      list: async () => ({ supported: true, windows: [] }),
    },
  });

  const snapWebp = /** @type {any} */ (
    await getTool(okTools, 'desktop_snapshot').handler(
      {
        include_displays: true,
        include_active_window: true,
        include_windows: true,
        include_clipboard: true,
        include_screenshot: true,
        format: 'webp',
        max_width: 640,
        display: 'd1',
      },
      makeDesktopCtx()
    )
  );
  assert.equal(snapWebp.clipboard.truncated, true);
  assert.equal(snapWebp.screenshot.mimeType, 'image/webp');

  const snapWebpAgain = /** @type {any} */ (
    await getTool(okTools, 'desktop_snapshot').handler(
      {
        include_displays: false,
        include_active_window: false,
        include_windows: false,
        include_clipboard: false,
        include_screenshot: true,
        format: 'webp',
        max_width: 640,
        display: 'd1',
        skip_unchanged: true,
      },
      makeDesktopCtx()
    )
  );
  assert.equal(snapWebpAgain.screenshot.mimeType, 'image/webp');
  assert.equal(typeof snapWebpAgain.screenshot.unchanged, 'boolean');

  // screen_capture display fallback + jpeg format
  const capRes = /** @type {any} */ (
    await getTool(okTools, 'screen_capture').handler(
      { screen: 'missing-id', format: 'jpeg', active_window_only: true },
      makeDesktopCtx()
    )
  );
  assert.ok(capRes);

  // screen_capture when listDisplays fails
  const capDisplayErr = /** @type {any} */ (
    await getTool(failingTools, 'screen_capture').handler({ format: 'png' }, makeDesktopCtx())
  );
  assert.ok(capDisplayErr);
});

test('desktop tools: window_batch_manage, desktop_click_text, and desktop_ui_tree branches', async () => {
  const tools = createDesktopTools({
    window: {
      focus: async (target) => {
        if (target.id === 'boom') throw new Error('focus failed');
        return { focused: true, title: target.title || target.id };
      },
      resize: async (target) => {
        if (target.title === 'bad') throw new Error('resize failed');
        return { resized: true };
      },
    },
  });

  const batch = getTool(tools, 'window_batch_manage');
  await assert.rejects(
    () =>
      batch.handler({ operations: [{ action: 'focus', id: 'w1' }] }, makeDesktopCtx({ security: { readOnly: true } })),
    /Read-Only/
  );
  await assert.rejects(
    () =>
      batch.handler(
        { operations: [{ action: 'focus', id: 'w1' }] },
        makeDesktopCtx({ security: { allowWindowControl: false } })
      ),
    /Window control is disabled/
  );

  // revalidate rejects when allowWindowControl flips false during approval
  let allowWin = true;
  await assert.rejects(
    () =>
      batch.handler(
        { operations: [{ action: 'focus', id: 'w1' }] },
        makeDesktopCtx({
          approvalRequired: true,
          getDesktopSecurity: () => ({ readOnly: false, allowWindowControl: allowWin }),
          requestApproval: async () => {
            allowWin = false;
            return { approved: true };
          },
        })
      ),
    /disabled while awaiting approval/
  );

  const mixed = /** @type {any} */ (
    await batch.handler(
      {
        operations: [
          { action: 'focus', id: 'w1', title: 'Main' },
          { action: 'resize', id: 'w1', title: 'Main', x: 0, y: 0, width: 800, height: 600 },
          { action: 'focus', id: 'boom' },
          { action: 'resize', title: 'bad', x: 0, y: 0, width: 800, height: 600 },
        ],
        stop_on_error: false,
      },
      makeDesktopCtx()
    )
  );
  assert.equal(mixed.succeeded, 2);
  assert.equal(mixed.failed, 2);

  const stopped = /** @type {any} */ (
    await batch.handler(
      {
        operations: [
          { action: 'focus', id: 'boom' },
          { action: 'focus', id: 'w2' },
        ],
        stop_on_error: true,
      },
      makeDesktopCtx()
    )
  );
  assert.equal(stopped.results.length, 1);
  assert.equal(stopped.failed, 1);

  // desktop_click_text guard branches
  const clickText = getTool(tools, 'desktop_click_text');
  await assert.rejects(
    () => clickText.handler({ text: 'OK' }, makeDesktopCtx({ security: { readOnly: true } })),
    /Read-Only/
  );
  await assert.rejects(
    () => clickText.handler({ text: 'OK' }, makeDesktopCtx({ security: { allowDesktopInput: false } })),
    /disabled/
  );
  await assert.rejects(() => clickText.handler({ text: '   ' }, makeDesktopCtx()), /text is required/);

  // desktop_ui_tree invocation with custom/default options
  const uiTree = await getTool(tools, 'desktop_ui_tree').handler(
    { max_depth: 2, max_nodes: 10, include_bounds: false },
    makeDesktopCtx()
  );
  assert.ok(uiTree && typeof uiTree === 'object');
});

test('desktop task-agent: remote_desktop_guided_handoff and remote_desktop_diagnose branches', async () => {
  const sec = { allowScreenCapture: true, allowDesktopInput: true, allowElevated: false, readOnly: false };
  /** @type {Set<string>} */
  const disabledTools = new Set();
  let readOnly = false;
  let mgrSnap = { enabled: true, state: 'running', lastError: '', agentOnline: false };
  /** @type {any} */
  let router = null;
  /** @type {any} */
  let client = null;
  let captureReturnsImage = true;
  let activeWinThrows = false;
  let requestApproval = /** @type {any} */ (async () => ({ approved: true }));

  const toolsMap = new Map();
  toolsMap.set('screen_capture', {
    name: 'screen_capture',
    handler: async () =>
      captureReturnsImage
        ? { __imageBlock: { data: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' } }
        : {},
  });
  toolsMap.set('active_window', {
    name: 'active_window',
    handler: async () => {
      if (activeWinThrows) throw new Error('aw err');
      return { title: 'Login Prompt' };
    },
  });

  const taTools = createDesktopTaskAgentTools({
    getLlmRouter: () => router,
    getTaskAgentSettings: () => /** @type {any} */ ({ enabled: true, timeoutMs: 5000, llmTimeoutMs: 2000 }),
    getReadOnly: () => readOnly,
    getDisabledTools: () => disabledTools,
    getToolsMap: () => toolsMap,
    buildContext: (signal) => ({
      signal,
      getDesktopSecurity: () => sec,
      requestApproval,
    }),
    getMeshCentralManager: () =>
      /** @type {any} */ ({
        getSnapshot: () => mgrSnap,
        getPaths: () => ({ loginKeyFile: '', webCertFile: '', rootCaFile: '' }),
        getLogs: () => [{ timestamp: Date.now(), stream: 'stdout', text: 'server ready' }],
      }),
    getMeshCtrlClient: () => client,
  });

  const handoff = getTool(taTools, 'remote_desktop_guided_handoff');
  const diagnose = getTool(taTools, 'remote_desktop_diagnose');

  // Diagnose missing router
  await assert.rejects(() => diagnose.handler({}, {}), /router is not configured/);

  router = {
    hasAvailableProvider: async () => true,
    completeWithFallback: async () => ({
      text: '{"blocker":"Need MFA","suggestedAction":"Approve prompt","summary":"ok","findings":[]}',
      providerId: 'mock',
      model: 'mock-1',
    }),
  };

  // Handoff missing router/client/manager checks
  const savedRouter = router;
  router = null;
  await assert.rejects(() => handoff.handler({}, { requestApproval }), /router is not configured/);
  router = savedRouter;

  disabledTools.add('screen_capture');
  await assert.rejects(() => handoff.handler({}, { requestApproval }), /screen_capture.*disabled/);
  disabledTools.delete('screen_capture');

  mgrSnap = { enabled: false, state: 'stopped', lastError: '', agentOnline: false };
  await assert.rejects(() => handoff.handler({}, { requestApproval }), /disabled/);

  mgrSnap = { enabled: true, state: 'error', lastError: 'port busy', agentOnline: false };
  await assert.rejects(() => handoff.handler({}, { requestApproval }), /port busy/);

  mgrSnap = { enabled: true, state: 'running', lastError: '', agentOnline: false };
  await assert.rejects(() => handoff.handler({}, { requestApproval }), /client is not configured/);

  client = {
    resolveLocalHostNode: async () => ({ nodeId: 'n1', name: 'local' }),
    createGuestSharingLink: async () => ({ url: 'https://mesh.test/share', expiresAt: '2026-12-31T01:00:00Z' }),
    listDevices: async () => [
      { nodeId: 'n1', name: 'local', host: 'localhost', os: 'linux', online: true, isLocalHost: true },
      { nodeId: 'n2', name: 'other', host: 'remote', os: 'linux', online: false, isLocalHost: false },
    ],
    listEvents: async () => {
      throw new Error('events unavailable');
    },
  };

  sec.allowScreenCapture = false;
  await assert.rejects(() => handoff.handler({}, { requestApproval }), /Screen capture is disabled/);
  sec.allowScreenCapture = true;

  await assert.rejects(() => handoff.handler({ duration_minutes: 2 }, { requestApproval }), /duration_minutes/);

  captureReturnsImage = false;
  await assert.rejects(() => handoff.handler({ duration_minutes: 10 }, { requestApproval }), /image data/);
  captureReturnsImage = true;

  activeWinThrows = true;
  requestApproval = async () => ({ approved: false, reason: 'nope' });
  await assert.rejects(
    () => handoff.handler({ duration_minutes: 10, context: 'stuck at login', screen: '0' }, { requestApproval }),
    /nope/
  );
  activeWinThrows = false;

  // Post-approval TOCTOU: readOnly flipped
  requestApproval = async () => {
    readOnly = true;
    return { approved: true };
  };
  await assert.rejects(() => handoff.handler({ duration_minutes: 10 }, { requestApproval }), /Read-Only/);
  readOnly = false;

  // Post-approval TOCTOU: disabled tool
  requestApproval = async () => {
    disabledTools.add('remote_desktop_guided_handoff');
    return { approved: true };
  };
  await assert.rejects(() => handoff.handler({ duration_minutes: 10 }, { requestApproval }), /disabled while awaiting/);
  disabledTools.delete('remote_desktop_guided_handoff');

  // Diagnose with listEvents failure caught gracefully
  const diagRes = /** @type {any} */ (await diagnose.handler({ question: 'Check TLS' }, {}));
  assert.ok(diagRes);

  // Diagnose with listDevices failure caught gracefully
  client.listDevices = async () => {
    throw new Error('device list failed');
  };
  const diagRes2 = /** @type {any} */ (await diagnose.handler({}, {}));
  assert.ok(diagRes2);

  // Diagnose with aborted signal rethrows
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => diagnose.handler({}, { signal: ac.signal }), /device list failed/);
});

test('desktop task-agent: desktop_run_task precondition and TOCTOU branches', async () => {
  const sec = { allowScreenCapture: true, allowDesktopInput: true, allowElevated: false, readOnly: false };
  /** @type {Set<string>} */
  const disabledTools = new Set();
  let readOnly = false;
  let taEnabled = true;
  let hasProvider = true;
  let adapterElevated = false;
  let requestApproval = /** @type {any} */ (async () => ({ approved: false, reason: 'user denied' }));

  const toolsMap = new Map();
  toolsMap.set('screen_capture', { name: 'screen_capture', handler: async () => ({}) });

  const taTools = createDesktopTaskAgentTools({
    getLlmRouter: () => /** @type {any} */ ({ hasAvailableProvider: async () => hasProvider }),
    getTaskAgentSettings: () => /** @type {any} */ ({ enabled: taEnabled, timeoutMs: 5000, llmTimeoutMs: 2000 }),
    getReadOnly: () => readOnly,
    getDisabledTools: () => disabledTools,
    getToolsMap: () => toolsMap,
    getInputAdapter: () =>
      /** @type {any} */ ({
        get isElevated() {
          return adapterElevated;
        },
      }),
    buildContext: () => ({}),
  });

  const runTask = getTool(taTools, 'desktop_run_task');
  const ctx = () => ({ getDesktopSecurity: () => sec, requestApproval });

  taEnabled = false;
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /disabled in Settings/);
  taEnabled = true;

  hasProvider = false;
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /No active Task Agent/);
  hasProvider = true;

  readOnly = true;
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /Read-Only/);
  readOnly = false;

  sec.allowDesktopInput = false;
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /Input Control is disabled/);
  sec.allowDesktopInput = true;

  sec.allowScreenCapture = false;
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /Screen Capture is disabled/);
  sec.allowScreenCapture = true;

  disabledTools.add('desktop_run_task');
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /desktop_run_task is disabled/);
  disabledTools.delete('desktop_run_task');

  disabledTools.add('screen_capture');
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /screen_capture is disabled/);
  disabledTools.delete('screen_capture');

  await assert.rejects(
    () => runTask.handler({ goal: 'click ok' }, { getDesktopSecurity: () => sec }),
    /Approval queue/
  );
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /user denied/);

  // TOCTOU: adapter became elevated after non-elevated approval
  requestApproval = async () => {
    adapterElevated = true;
    return { approved: true };
  };
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /became elevated/);
  adapterElevated = false;

  // TOCTOU: readOnly enabled during approval
  requestApproval = async () => {
    readOnly = true;
    return { approved: true };
  };
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /Read-Only mode was enabled/);
  readOnly = false;

  // TOCTOU: task agent disabled during approval
  requestApproval = async () => {
    taEnabled = false;
    return { approved: true };
  };
  await assert.rejects(() => runTask.handler({ goal: 'click ok' }, ctx()), /Task Agent was disabled/);
});
