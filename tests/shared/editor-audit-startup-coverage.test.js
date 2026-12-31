// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { parseHTML } from 'linkedom';

import { AuditStore } from '../../src/shared/audit-store.js';
import {
  buildLinuxSystemdUnit,
  buildMacosLaunchAgentPlist,
  buildWindowsSchedulerArgs,
  clearWindowsStartupStatusCache,
  escapeSystemdArg,
  escapeXml,
  getLinuxSystemdUnitPath,
  getMacosLaunchAgentPath,
  installLinuxStartup,
  installMacosStartup,
  installStartup,
  uninstallElevatedWorkerTask,
  uninstallLinuxStartup,
  uninstallMacosStartup,
  uninstallStartup,
} from '../../src/shared/startup-installer.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Installs a lightweight linkedom DOM on `globalThis` for CodeMirror 6 tests and returns a cleanup fn.
 *
 * @param {string} html
 * @returns {{ doc: any, win: any, restore: () => void }}
 */
function setupEditorDom(html) {
  const { window: win, document: doc } = parseHTML(html);
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    Range: globalThis.Range,
    DOMRect: globalThis.DOMRect,
    CSS: globalThis.CSS,
    Event: globalThis.Event,
  };
  const winAny = /** @type {any} */ (win);
  if (!winAny.requestAnimationFrame) {
    winAny.requestAnimationFrame = (/** @type {() => void} */ cb) => {
      const id = setTimeout(cb, 0);
      id.unref?.();
      return id;
    };
  }
  if (!winAny.cancelAnimationFrame) {
    winAny.cancelAnimationFrame = (/** @type {ReturnType<typeof setTimeout>} */ id) => clearTimeout(id);
  }
  if (!winAny.getSelection) {
    winAny.getSelection = () => ({
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
      rangeCount: 0,
      isCollapsed: true,
      removeAllRanges() {},
      addRange() {},
      setBaseAndExtent() {},
      collapse() {},
      extend() {},
    });
  }
  if (!doc.getSelection) {
    doc.getSelection = () => winAny.getSelection();
  }
  const docAny = /** @type {any} */ (doc);
  if (!docAny.hasFocus) {
    docAny.hasFocus = () => false;
  }
  if (!('activeElement' in docAny)) {
    Object.defineProperty(docAny, 'activeElement', { get: () => docAny.body, configurable: true });
  }
  if (winAny.Element?.prototype) {
    if (!winAny.Element.prototype.getBoundingClientRect) {
      winAny.Element.prototype.getBoundingClientRect = () => ({
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON() {
          return this;
        },
      });
    }
    if (!winAny.Element.prototype.getClientRects) {
      winAny.Element.prototype.getClientRects = () => [];
    }
  }
  if (!winAny.getComputedStyle) {
    winAny.getComputedStyle = () => ({
      getPropertyValue: () => '',
      fontFamily: 'monospace',
      fontSize: '13px',
      lineHeight: '19.5px',
      direction: 'ltr',
    });
  }
  if (!winAny.MutationObserver) {
    winAny.MutationObserver = class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    };
  }
  if (!docAny.createRange) {
    docAny.createRange = () => ({
      setStart() {},
      setEnd() {},
      getBoundingClientRect: () => ({
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON() {
          return this;
        },
      }),
      getClientRects: () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }),
      commonAncestorContainer: docAny.body,
    });
  }
  if (!winAny.Node) {
    winAny.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  }
  if (!winAny.matchMedia) {
    winAny.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  }
  Object.assign(globalThis, {
    window: winAny,
    document: doc,
    Node: winAny.Node,
    MutationObserver: winAny.MutationObserver,
    requestAnimationFrame: winAny.requestAnimationFrame,
    cancelAnimationFrame: winAny.cancelAnimationFrame,
    getComputedStyle: winAny.getComputedStyle,
    Range: winAny.Range,
    Event: winAny.Event,
    CSS: { escape: (/** @type {string} */ s) => s.replace(/["\\]/g, '\\$&') },
  });
  return {
    doc,
    win: winAny,
    restore: () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete (/** @type {any} */ (globalThis)[k]);
        } else {
          /** @type {any} */ (globalThis)[k] = v;
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// editor-client.js
// ---------------------------------------------------------------------------

test('editor-client: lintYamlText handles empty block scalar closing immediately', async () => {
  const { lintYamlText } = await import('../../src/shared/editor-client.js');
  const diags = lintYamlText('key: |\nnext: 1\n\tbad: 2\n');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /spaces, not tabs/i);

  const ok = lintYamlText('key: value\nlist:\n  - a\n  - b\n');
  assert.equal(ok.length, 0);
});

test('editor-client: mountEditor, syncFromTextarea, enhanceAll, destroyEditor with linkedom', async () => {
  const { mountEditor, destroyEditor, syncFromTextarea, enhanceAll } =
    await import('../../src/shared/editor-client.js');

  assert.equal(destroyEditor(null), false);
  assert.equal(destroyEditor(undefined), false);
  assert.equal(syncFromTextarea(null), false);
  assert.equal(enhanceAll(/** @type {any} */ (null)), 0);

  const dom = setupEditorDom(
    '<!doctype html><html><body>' +
      '<label for="ed-yaml">YAML Config</label>' +
      '<textarea id="ed-yaml" data-lmcp-editor="yaml" placeholder="enter yaml">name: test</textarea>' +
      '<textarea id="ed-json" data-lmcp-editor="json" aria-label="JSON Input">{"ok":true}</textarea>' +
      '<textarea id="ed-sql" data-lmcp-editor="sql" aria-labelledby="lbl-sql">SELECT 1;</textarea>' +
      '<textarea id="ed-txt" data-lmcp-editor="unknown" readonly disabled>plain</textarea>' +
      '<textarea id="ed-orphan">orphan</textarea>' +
      '</body></html>'
  );
  try {
    const { doc } = dom;
    const orphan = /** @type {HTMLTextAreaElement} */ (doc.getElementById('ed-orphan'));
    // Temporarily detach parentNode check
    const fakeDetached = /** @type {HTMLTextAreaElement} */ ({ parentNode: null });
    assert.equal(mountEditor(fakeDetached), null);
    assert.equal(destroyEditor(orphan), false);
    assert.equal(syncFromTextarea(orphan), false);

    // Mount YAML editor with label click & onSubmit
    const yamlTa = /** @type {HTMLTextAreaElement} */ (doc.getElementById('ed-yaml'));
    let submitted = '';
    const mounted = mountEditor(yamlTa, {
      lang: 'yaml',
      onSubmit: (val) => {
        submitted = val;
      },
    });
    assert.ok(mounted);
    assert.equal(mounted.getValue(), 'name: test');
    assert.equal(yamlTa.dataset.lmcpEditorMounted, '1');
    assert.equal(yamlTa.style.display, 'none');

    // Sync via setValue (same value no-op + changed value)
    mounted.setValue('name: test');
    mounted.setValue('name: updated');
    assert.equal(mounted.getValue(), 'name: updated');
    assert.equal(yamlTa.value, 'name: updated');
    void submitted;

    // syncFromTextarea (both unchanged and changed)
    yamlTa.value = 'name: from-ta';
    assert.equal(syncFromTextarea(yamlTa), true);
    assert.equal(mounted.getValue(), 'name: from-ta');
    assert.equal(syncFromTextarea(yamlTa), true);

    // Click label focuses view without throwing
    const lbl = doc.querySelector('label[for="ed-yaml"]');
    lbl?.dispatchEvent(new dom.win.Event('click', { bubbles: true, cancelable: true }));

    // Re-mounting same textarea destroys previous instance cleanly
    const remounted = mountEditor(yamlTa, { lang: 'yaml' });
    assert.ok(remounted);

    // enhanceAll skips already mounted yamlTa and mounts json, sql, txt
    const count = enhanceAll(doc);
    assert.equal(count, 3);

    // Calling enhanceAll again mounts 0
    assert.equal(enhanceAll(doc), 0);

    // Destroy mounted editor restores textarea
    assert.equal(remounted.destroy(), true);
    assert.equal(yamlTa.style.display, '');
    assert.equal(yamlTa.dataset.lmcpEditorMounted, undefined);
    assert.equal(destroyEditor(yamlTa), false);

    // Clean up remaining enhanced editors
    for (const id of ['ed-json', 'ed-sql', 'ed-txt']) {
      destroyEditor(/** @type {HTMLTextAreaElement} */ (doc.getElementById(id)));
    }
  } finally {
    dom.restore();
  }
});

test('editor-client: mountEditor returns null when document is unavailable', async () => {
  const { mountEditor } = await import('../../src/shared/editor-client.js');
  const savedDoc = globalThis.document;
  delete (/** @type {any} */ (globalThis).document);
  try {
    const fakeTa = /** @type {HTMLTextAreaElement} */ ({ parentNode: {}, disabled: false, readOnly: false });
    assert.equal(mountEditor(fakeTa, { lang: 'text' }), null);
  } finally {
    if (savedDoc !== undefined) globalThis.document = savedDoc;
  }
});

// ---------------------------------------------------------------------------
// startup-installer.js
// ---------------------------------------------------------------------------

test('startup-installer: escape helpers, paths, and builders cover valid and invalid inputs', () => {
  clearWindowsStartupStatusCache();

  assert.equal(escapeXml(`a&b<c>d"e'f`), 'a&amp;b&lt;c&gt;d&quot;e&apos;f');
  assert.equal(escapeSystemdArg(''), '""');
  assert.equal(escapeSystemdArg('plain'), 'plain');
  assert.equal(escapeSystemdArg('a b\\c"d%e'), '"a b\\\\c\\"d%%e"');
  assert.throws(() => escapeSystemdArg('bad\narg'), /newline or NUL/i);

  assert.ok(getMacosLaunchAgentPath('/tmp/home').endsWith('com.samliew.local-mcp.plist'));
  assert.ok(getLinuxSystemdUnitPath('/tmp/home').endsWith('local-mcp.service'));

  const plist = buildMacosLaunchAgentPlist({
    nodeBin: '/usr/local/bin/node',
    cliScript: '/opt/local-mcp/bin/local-mcp.js',
    extraArgs: ['--no-funnel'],
    logsDir: '/tmp/logs',
    label: 'com.test.lmcp',
  });
  assert.ok(plist.includes('com.test.lmcp'));
  assert.ok(plist.includes('--no-funnel'));
  assert.throws(() => buildMacosLaunchAgentPlist({ nodeBin: '/bin/node\0bad', cliScript: '/a.js' }), /newline or NUL/i);

  const unit = buildLinuxSystemdUnit({
    nodeBin: '/usr/bin/node',
    cliScript: '/home/u/app/bin/local-mcp.js',
    extraArgs: ['--flag with space'],
  });
  assert.ok(unit.includes('[Unit]'));
  assert.ok(unit.includes('"--flag with space"'));
  assert.throws(() => buildLinuxSystemdUnit({ nodeBin: '/bin/node', cliScript: '/a\nb.js' }), /newline or NUL/i);

  const args = buildWindowsSchedulerArgs({
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    cliScript: 'C:\\app\\bin\\local-mcp.js',
    extraArgs: ['--port', '8933'],
    taskName: 'TestTask',
  });
  assert.deepEqual(args.slice(0, 3), ['/Create', '/TN', 'TestTask']);
  assert.ok(args[4].includes('"--port"'));
  assert.throws(() => buildWindowsSchedulerArgs({ nodeBin: 'n', cliScript: 'c', taskName: 'bad\nname' }), /newline/i);
});

test('startup-installer: macOS, Linux, and Windows scheduler install/uninstall flows', async (t) => {
  const dir = await createTempDir('lmcp-startup-cov-', t);
  const plistPath = path.join(dir, 'LaunchAgents', 'com.samliew.local-mcp.plist');
  const unitPath = path.join(dir, 'systemd', 'local-mcp.service');
  /** @type {Array<{ bin: string, args: string[] }>} */
  const calls = [];
  const okExec = async (/** @type {string} */ bin, /** @type {string[]} */ args) => {
    calls.push({ bin, args });
    return { stdout: '', stderr: '' };
  };
  const failExec = async () => {
    throw new Error('daemon unavailable');
  };

  // macOS install (loaded=true, loaded=false) & uninstall (missing & present)
  const macUninstMissing = await uninstallMacosStartup({ plistPath, execFileFn: okExec });
  assert.equal(macUninstMissing.removed, false);

  const macInst = await installMacosStartup({
    cliScript: '/opt/app/bin/local-mcp.js',
    plistPath,
    logsDir: path.join(dir, 'logs'),
    execFileFn: okExec,
  });
  assert.equal(macInst.loaded, true);
  assert.equal(existsSync(plistPath), true);
  const macXml = await readFile(plistPath, 'utf8');
  assert.ok(macXml.includes('com.samliew.local-mcp'));

  const macInstFail = await installMacosStartup({
    cliScript: '/opt/app/bin/local-mcp.js',
    plistPath,
    execFileFn: failExec,
  });
  assert.equal(macInstFail.loaded, false);

  const macUninst = await uninstallMacosStartup({ plistPath, execFileFn: okExec });
  assert.equal(macUninst.removed, true);
  assert.equal(existsSync(plistPath), false);

  // Linux install (enabled=true, enabled=false) & uninstall (missing & present)
  const linUninstMissing = await uninstallLinuxStartup({ unitPath, execFileFn: okExec });
  assert.equal(linUninstMissing.removed, false);

  const linInst = await installLinuxStartup({
    cliScript: '/opt/app/bin/local-mcp.js',
    unitPath,
    execFileFn: okExec,
  });
  assert.equal(linInst.enabled, true);
  assert.equal(existsSync(unitPath), true);

  const linInstFail = await installLinuxStartup({
    cliScript: '/opt/app/bin/local-mcp.js',
    unitPath,
    execFileFn: failExec,
  });
  assert.equal(linInstFail.enabled, false);

  const linUninst = await uninstallLinuxStartup({ unitPath, execFileFn: okExec });
  assert.equal(linUninst.removed, true);

  // Cross-platform dispatchers: installStartup / uninstallStartup
  const dInst = await installStartup({
    platform: 'darwin',
    cliScript: '/opt/app/bin/local-mcp.js',
    plistPath,
    execFileFn: okExec,
  });
  assert.equal(dInst.method, 'launchd');
  assert.equal((await uninstallStartup({ platform: 'darwin', plistPath, execFileFn: okExec })).removed, true);

  const lInst = await installStartup({
    platform: 'linux',
    cliScript: '/opt/app/bin/local-mcp.js',
    unitPath,
    execFileFn: okExec,
  });
  assert.equal(lInst.method, 'systemd-user');
  assert.equal((await uninstallStartup({ platform: 'linux', unitPath, execFileFn: okExec })).removed, true);

  const wSchedInst = await installStartup({
    platform: 'win32',
    scheduler: true,
    cliScript: '/opt/app/bin/local-mcp.js',
    taskName: 'LocalMCP-Test',
    execFileFn: okExec,
  });
  assert.equal(wSchedInst.method, 'schtasks');
  assert.equal(
    (
      await uninstallStartup({
        platform: 'win32',
        scheduler: true,
        taskName: 'LocalMCP-Test',
        execFileFn: okExec,
      })
    ).removed,
    true
  );
  assert.equal(
    (
      await uninstallStartup({
        platform: 'win32',
        scheduler: true,
        taskName: 'LocalMCP-Test',
        execFileFn: failExec,
      })
    ).removed,
    false
  );
  await assert.rejects(
    () => uninstallStartup({ platform: 'win32', scheduler: true, taskName: 'bad\nname', execFileFn: okExec }),
    /control character/i
  );

  // Unsupported platform
  await assert.rejects(
    () => installStartup({ platform: /** @type {NodeJS.Platform} */ ('freebsd'), cliScript: '/a.js' }),
    /not supported/i
  );
  await assert.rejects(
    () => uninstallStartup({ platform: /** @type {NodeJS.Platform} */ ('freebsd') }),
    /not supported/i
  );

  // Windows VBS dispatch
  const startupDir = path.join(dir, 'Startup');
  const wVbs = await installStartup({
    platform: 'win32',
    cliScript: path.join(dir, 'local-mcp.js'),
    startupDir,
  });
  assert.equal(wVbs.method, 'vbs');
  await writeFile(wVbs.scriptPath, 'vbs', 'utf8');
  const wVbsRemoved = await uninstallStartup({ platform: 'win32', startupDir });
  assert.equal(wVbsRemoved.removed, true);

  assert.ok(calls.length >= 6);
});

test('startup-installer: uninstallElevatedWorkerTask handles platform, control chars, and ok/error results', async () => {
  await assert.rejects(() => uninstallElevatedWorkerTask({ platform: 'linux' }), /win32/i);
  await assert.rejects(
    () => uninstallElevatedWorkerTask({ platform: 'win32', taskName: 'bad\ntask' }),
    /control character/i
  );

  const okRes = await uninstallElevatedWorkerTask({
    platform: 'win32',
    taskName: 'LocalMCP-ElevatedWorker',
    policyPath: 'C:\\ProgramData\\local-mcp\\policy.json',
    runElevatedFn: async () => ({
      ok: true,
      exitCode: 0,
      stdout: '',
      stderr: '',
      method: /** @type {any} */ ('windows-runas'),
      manualCommand: '',
      steps: [],
    }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.errorKind, undefined);

  const errRes = await uninstallElevatedWorkerTask({
    platform: 'win32',
    taskName: 'LocalMCP-ElevatedWorker',
    policyPath: 'C:\\ProgramData\\local-mcp\\policy.json',
    runElevatedFn: async () => ({
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: 'cancelled by user',
      errorKind: 'cancelled',
      method: /** @type {any} */ ('windows-runas'),
      manualCommand: '',
      steps: [],
    }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.errorKind, 'cancelled');
  assert.equal(errRes.stderr, 'cancelled by user');
});

// ---------------------------------------------------------------------------
// audit-store.js
// ---------------------------------------------------------------------------

test('audit-store: inbound webhook CRUD, filtering, pruning, and edge cases', async (t) => {
  const dir = await createTempDir('lmcp-audit-wh-', t);
  const store = new AuditStore(path.join(dir, 'audit.db'));
  try {
    const now = Date.now();
    store.insertInboundWebhookEvent({
      id: 'wh-1',
      connectionId: 'conn-a',
      eventType: 'push',
      headersJson: '{"x-test":"1"}',
      payloadJson: '{"ref":"main"}',
      signatureValid: true,
      status: 'pending',
      attempts: 0,
      receivedAtMs: now - 1000,
    });
    store.insertInboundWebhookEvent({
      id: 'wh-2',
      connectionId: 'conn-b',
      eventType: 'issue',
      headersJson: '{}',
      payloadJson: '{"id":2}',
      signatureValid: false,
      status: 'failed',
      attempts: 2,
      lastError: 'timeout',
      receivedAtMs: now - 20 * 86_400_000,
      processedAtMs: now - 19 * 86_400_000,
    });

    assert.equal(store.getInboundWebhookEvent(''), null);
    assert.equal(store.getInboundWebhookEvent('missing'), null);
    const ev1 = store.getInboundWebhookEvent('wh-1');
    assert.ok(ev1);
    assert.equal(ev1.connection_id, 'conn-a');
    assert.equal(ev1.signature_valid, 1);

    const all = store.listInboundWebhookEvents();
    assert.equal(all.length, 2);

    const filtered = store.listInboundWebhookEvents({
      connectionId: 'conn-a',
      status: 'pending',
      eventType: 'push',
      sinceMs: now - 5000,
      limit: 10,
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, 'wh-1');

    assert.equal(store.updateInboundWebhookEventStatus('', { status: 'done', attempts: 1 }), false);
    assert.equal(store.updateInboundWebhookEventStatus('missing', { status: 'done', attempts: 1 }), false);
    const updated = store.updateInboundWebhookEventStatus('wh-1', {
      status: 'processed',
      attempts: 1,
      lastError: null,
      processedAtMs: now,
    });
    assert.equal(updated, true);
    assert.equal(store.getInboundWebhookEvent('wh-1')?.status, 'processed');

    const pruned = store.pruneInboundWebhookEvents({ retentionDays: 14, maxRows: 100, nowMs: now });
    assert.ok(pruned >= 1);
    assert.equal(store.getInboundWebhookEvent('wh-2'), null);
    assert.ok(store.getInboundWebhookEvent('wh-1'));

    // Latency percentiles with sinceIso and empty result
    store.insert({
      id: 0,
      timestamp: new Date(now).toISOString(),
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'mcp',
      path: '/mcp',
      rpcMethod: 'tools/call',
      toolName: 'folder_list',
      argsSummary: null,
      argsPayload: null,
      statusCode: 200,
      durationMs: 42,
      outcome: 'allowed',
      note: null,
    });
    store.flush();
    const pct = store.getLatencyPercentiles({ service: 'folder', sinceIso: new Date(now - 60_000).toISOString() });
    assert.equal(pct.count, 1);
    assert.equal(pct.p50, 42);
    const emptyPct = store.getLatencyPercentiles({ sinceIso: new Date(now + 60_000).toISOString() });
    assert.equal(emptyPct.count, 0);
  } finally {
    store.close();
    // Double close should be safe and ignored
    store.close();
  }
});
