// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDesktopTaskAgentTools } from '../../src/local-desktop/task-agent.js';

/**
 * Builds a configurable dependency harness for `createDesktopTaskAgentTools()`.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.readOnly]
 * @param {boolean} [opts.hasLlm]
 * @param {string[]} [opts.disabledTools]
 * @param {string} [opts.llmText]
 * @param {boolean} [opts.allowClipboardWrite]
 * @param {boolean} [opts.allowScreenCapture]
 * @param {boolean} [opts.captureReturnsImage]
 * @param {any} [opts.mcSnapshot]
 * @param {boolean} [opts.toastFails]
 */
function makeDesktopTaskHarness(opts = {}) {
  let readOnly = opts.readOnly ?? false;
  let disabled = new Set(opts.disabledTools ?? []);
  let allowClipboardWrite = opts.allowClipboardWrite ?? true;
  const allowScreenCapture = opts.allowScreenCapture ?? true;
  let llmResponseText = opts.llmText ?? '{"matched":true,"observation":"Done"}';
  let captureCounter = 0;

  const llmRouter =
    opts.hasLlm === false
      ? null
      : /** @type {any} */ ({
          completeWithFallback: async () => ({
            text: llmResponseText,
            providerId: 'mock-llm',
            providerName: 'Mock LLM',
            kind: 'local',
            model: 'mock-vision',
            latencyMs: 12,
          }),
        });

  /** @type {string | null} */
  let writtenClipboard = null;
  const toolsMap = new Map();
  toolsMap.set('screen_capture', {
    name: 'screen_capture',
    handler: async () => {
      captureCounter += 1;
      if (opts.captureReturnsImage === false) return {};
      return {
        __imageBlock: {
          data: Buffer.from(`frame-${captureCounter}`).toString('base64'),
          mimeType: 'image/jpeg',
        },
      };
    },
  });
  toolsMap.set('active_window', {
    name: 'active_window',
    handler: async () => ({ title: 'Editor', app: 'Code' }),
  });
  toolsMap.set('clipboard_read', {
    name: 'clipboard_read',
    handler: async () => ({ text: 'hello,world' }),
  });
  toolsMap.set('clipboard_write', {
    name: 'clipboard_write',
    handler: async (/** @type {{ text: string }} */ a) => {
      writtenClipboard = a.text;
      return { ok: true };
    },
  });

  let mcSnapshot = opts.mcSnapshot ?? {
    enabled: true,
    state: 'running',
    port: 4430,
    lanOnly: true,
    externalHost: null,
    restartCount: 0,
    localNodeId: 'node//1',
    agentEnrolled: true,
    agentOnline: true,
    lastError: null,
  };

  const manager = /** @type {any} */ ({
    getSnapshot: () => mcSnapshot,
    getPaths: () => ({ loginKeyFile: '/tmp/fake.key', dataDir: '/tmp/nonexistent-mc-data' }),
    getLogs: () => [{ timestamp: '2026-01-01T00:00:00Z', stream: 'stdout', text: 'MeshCentral started' }],
  });

  const client = /** @type {any} */ ({
    resolveLocalHostNode: async () => ({ nodeId: 'node//1', name: 'local-host', online: true }),
    sendToast: async () => {
      if (opts.toastFails) throw new Error('toast failed');
    },
    createShare: async () => ({
      shareId: 'sh_1',
      url: 'https://127.0.0.1:4430/share/1',
      expiresAt: '2026-01-01T01:00:00Z',
      nodeId: 'node//1',
    }),
    listDevices: async () => [
      { nodeId: 'node//1', name: 'local', host: 'localhost', os: 'linux', online: true, isLocalHost: true },
      { nodeId: 'node//2', name: 'other', host: 'remote', os: 'win', online: false, isLocalHost: false },
    ],
    listEvents: async () => ({ nodeId: 'node//1', events: [{ time: 1, msg: 'connected' }] }),
  });

  const tools = createDesktopTaskAgentTools({
    getLlmRouter: () => llmRouter,
    getTaskAgentSettings: () => /** @type {any} */ ({ timeoutMs: 10_000, llmTimeoutMs: 5_000 }),
    getReadOnly: () => readOnly,
    getDisabledTools: () => disabled,
    getToolsMap: () => toolsMap,
    buildContext: () => ({
      getDesktopSecurity: () => ({ allowClipboardWrite, allowScreenCapture }),
    }),
    getMeshCentralManager: () => manager,
    getMeshCtrlClient: () => client,
  });
  const byName = new Map(tools.map((t) => [t.name, t]));
  return {
    byName,
    toolsMap,
    setReadOnly: (/** @type {boolean} */ v) => {
      readOnly = v;
    },
    setDisabled: (/** @type {string[]} */ list) => {
      disabled = new Set(list);
    },
    setAllowClipboardWrite: (/** @type {boolean} */ v) => {
      allowClipboardWrite = v;
    },
    setLlmText: (/** @type {string} */ t) => {
      llmResponseText = t;
    },
    setMcSnapshot: (/** @type {any} */ s) => {
      mcSnapshot = s;
    },
    getWrittenClipboard: () => writtenClipboard,
  };
}

describe('local-desktop task-agent branch coverage', () => {
  it('covers desktop_analyze_screen guards, abort, missing image, and happy path', async () => {
    const noLlm = makeDesktopTaskHarness({ hasLlm: false });
    await assert.rejects(
      () => /** @type {any} */ (noLlm.byName.get('desktop_analyze_screen')).handler({ question: 'hi' }, {}),
      /not configured/i
    );

    const h = makeDesktopTaskHarness({ llmText: 'Button says Save' });
    const analyze = /** @type {any} */ (h.byName.get('desktop_analyze_screen'));

    await assert.rejects(() => analyze.handler({ question: '   ' }, {}), /question is required/i);

    h.setDisabled(['screen_capture']);
    await assert.rejects(() => analyze.handler({ question: 'what?' }, {}), /disabled/i);
    h.setDisabled([]);

    // Aborted signal
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => analyze.handler({ question: 'what?' }, { signal: ac.signal }), /aborted/i);

    // Happy path with optional params
    const res = await analyze.handler({ question: 'What is visible?', screen: '0', maxWidth: 800, quality: 75 }, {});
    assert.equal(res.answer, 'Button says Save');
    assert.equal(res.providerId, 'mock-llm');

    // Missing image data
    const noImg = makeDesktopTaskHarness({ captureReturnsImage: false });
    await assert.rejects(
      () => /** @type {any} */ (noImg.byName.get('desktop_analyze_screen')).handler({ question: 'hi' }, {}),
      /did not return image data/i
    );
  });

  it('covers desktop_watch_screen guards, matched JSON, non-JSON timeout fallback', async () => {
    const h = makeDesktopTaskHarness({ llmText: '{"matched":true,"observation":"Installer finished"}' });
    const watch = /** @type {any} */ (h.byName.get('desktop_watch_screen'));

    await assert.rejects(() => watch.handler({ condition: '  ' }, {}), /condition is required/i);

    h.setDisabled(['screen_capture']);
    await assert.rejects(() => watch.handler({ condition: 'done' }, {}), /disabled/i);
    h.setDisabled([]);

    const matched = await watch.handler({ condition: 'Installer finished', screen: '0', timeoutMs: 2000 }, {});
    assert.equal(matched.matched, true);
    assert.equal(matched.observation, 'Installer finished');

    // Non-JSON response hitting timeout break
    h.setLlmText('still loading...');
    const timedOut = await watch.handler({ condition: 'Done', timeoutMs: 1500, intervalMs: 1500 }, {});
    assert.equal(timedOut.matched, false);
    assert.equal(timedOut.observation, 'still loading...');
  });

  it('covers clipboard_transform guards, scopes, disabled tools, Read-Only, and writeBack', async () => {
    const h = makeDesktopTaskHarness({ llmText: 'HELLO WORLD' });
    const clip = /** @type {any} */ (h.byName.get('clipboard_transform'));

    await assert.rejects(() => clip.handler({ instruction: '' }, {}), /instruction is required/i);

    h.setDisabled(['clipboard_read']);
    await assert.rejects(() => clip.handler({ instruction: 'uppercase' }, {}), /clipboard_read.*disabled/i);
    h.setDisabled([]);

    h.setReadOnly(true);
    await assert.rejects(() => clip.handler({ instruction: 'uppercase', writeBack: true }, {}), /Read-Only/i);
    h.setReadOnly(false);

    await assert.rejects(
      () => clip.handler({ instruction: 'uppercase', writeBack: true }, { scopes: ['desktop:read'] }),
      /Insufficient scope/i
    );

    h.setDisabled(['clipboard_write']);
    await assert.rejects(
      () => clip.handler({ instruction: 'uppercase', writeBack: true }, { scopes: ['desktop:write'] }),
      /clipboard_write.*disabled/i
    );
    h.setDisabled([]);

    h.setAllowClipboardWrite(false);
    await assert.rejects(
      () => clip.handler({ instruction: 'uppercase', writeBack: true }, { scopes: ['desktop:write'] }),
      /Clipboard writes are disabled/i
    );
    h.setAllowClipboardWrite(true);

    // Read-only transform (writeBack false)
    const roRes = await clip.handler({ instruction: 'uppercase', writeBack: false }, {});
    assert.equal(roRes.wroteBack, false);
    assert.equal(roRes.result, 'HELLO WORLD');

    // Write-back transform
    const wbRes = await clip.handler({ instruction: 'uppercase', writeBack: true }, { scopes: ['desktop:write'] });
    assert.equal(wbRes.wroteBack, true);
    assert.equal(h.getWrittenClipboard(), 'HELLO WORLD');
  });

  it('covers remote_desktop_guided_handoff guards, approval denial, TOCTOU, toast error, and success', async () => {
    const h = makeDesktopTaskHarness({
      llmText: '{"blocker":"UAC prompt","suggestedAction":"Click Yes"}',
      toastFails: true,
    });
    const handoff = /** @type {any} */ (h.byName.get('remote_desktop_guided_handoff'));

    h.setReadOnly(true);
    await assert.rejects(() => handoff.handler({}, {}), /Read-Only/i);
    h.setReadOnly(false);

    await assert.rejects(() => handoff.handler({}, { scopes: ['desktop:read'] }), /Insufficient scope/i);
    await assert.rejects(() => handoff.handler({}, { scopes: ['desktop:write'] }), /approval queue is required/i);

    // MeshCentral disabled / not running
    h.setMcSnapshot({ enabled: false, state: 'stopped' });
    await assert.rejects(
      () => handoff.handler({}, { scopes: ['desktop:write'], requestApproval: async () => ({ approved: true }) }),
      /disabled/i
    );
    h.setMcSnapshot({ enabled: true, state: 'stopped', lastError: 'crashed' });
    await assert.rejects(
      () => handoff.handler({}, { scopes: ['desktop:write'], requestApproval: async () => ({ approved: true }) }),
      /not running.*crashed/i
    );
    h.setMcSnapshot({ enabled: true, state: 'running', lastError: null });

    // Invalid duration
    await assert.rejects(
      () =>
        handoff.handler(
          { durationMinutes: 2 },
          { scopes: ['desktop:write'], requestApproval: async () => ({ approved: true }) }
        ),
      /durationMinutes/i
    );

    // Approval denied
    await assert.rejects(
      () =>
        handoff.handler(
          { context: 'stuck on login' },
          { scopes: ['desktop:write'], requestApproval: async () => ({ approved: false, reason: 'nope' }) }
        ),
      /nope/i
    );

    // Success (with toastFails=true swallowed gracefully)
    const ok = await handoff.handler(
      { context: 'UAC', durationMinutes: 10, interactive: false, fileSharing: true, screen: '0' },
      { scopes: ['desktop:write'], requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(ok.shareId, 'sh_1');
    assert.equal(ok.toastSent, false);
    assert.equal(ok.summary, 'UAC prompt');
  });

  it('covers remote_desktop_diagnose with JSON and non-JSON LLM outputs', async () => {
    const h = makeDesktopTaskHarness({
      llmText: '{"healthy":true,"summary":"All green","probableCause":null,"recommendedSteps":["None"]}',
    });
    const diag = /** @type {any} */ (h.byName.get('remote_desktop_diagnose'));

    const res = await diag.handler({ question: 'Check TLS and agent' }, {});
    assert.equal(res.healthy, true);
    assert.equal(res.summary, 'All green');
    assert.equal(res.agentOnline, true);
    assert.deepEqual(res.recommendedSteps, ['None']);

    // Non-JSON LLM fallback
    h.setLlmText('Everything looks fine in plain text.');
    const fallback = await diag.handler({}, {});
    assert.equal(fallback.summary, 'Everything looks fine in plain text.');
    assert.equal(fallback.healthy, true);
  });
});
