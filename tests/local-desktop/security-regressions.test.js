// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { createDesktopInputTools } from '../../src/local-desktop/input-tools.js';
import { DesktopInputAdapter } from '../../src/local-desktop/input-adapter.js';
import { actOnUiElement, queryOsUiTree, sanitizeUiTree } from '../../src/local-desktop/ui-tree.js';
import { createDesktopTools } from '../../src/local-desktop/tools.js';
import { defaultStartOsService } from '../../src/local-desktop/remote-desktop-doctor.js';
import { MeshCentralManager } from '../../src/local-desktop/meshcentral-manager.js';
import { renderDesktopDashboardView } from '../../src/local-desktop/dashboard-view.js';
import { createTempDir } from '../helpers/test-utils.js';

function makeMockBackend() {
  /** @type {Array<{ op: string, args: unknown[] }>} */
  const ops = [];
  let cursor = { x: 400, y: 400, virtualBounds: { left: 0, top: 0, width: 1920, height: 1080 } };
  return {
    ops,
    backend: {
      name: 'mock',
      getCursorPosition: async () => cursor,
      isEscapeKeyDown: async () => false,
      mouseMove: async (/** @type {number} */ x, /** @type {number} */ y) => {
        ops.push({ op: 'move', args: [x, y] });
        cursor = { ...cursor, x, y };
      },
      mouseButton: async (/** @type {string} */ btn, /** @type {string} */ state) => {
        ops.push({ op: 'btn', args: [btn, state] });
      },
      mouseScroll: async (/** @type {number} */ dy, /** @type {number | undefined} */ dx) => {
        ops.push({ op: 'scroll', args: [dy, dx] });
      },
      keyboardKey: async (/** @type {string} */ k, /** @type {string} */ state) => {
        ops.push({ op: 'key', args: [k, state] });
      },
      keyboardType: async (/** @type {string} */ text, /** @type {any} */ opts) => {
        ops.push({ op: 'type', args: [text, Boolean(opts?.signal)] });
      },
    },
  };
}

describe('local-desktop security & reliability regressions (D-C1, D-H1..D-H11, UI-C2, UI-H8)', () => {
  it('D-C1: PowerShell UI tree script avoids [double]::IsFinite (PS 5.1 compatible)', async () => {
    let capturedPs = '';
    await queryOsUiTree({
      platform: 'win32',
      maxDepth: 2,
      execFn: async (_file, args) => {
        capturedPs = String(args[args.length - 1] || '');
        return { stdout: '[]' };
      },
    });
    assert.ok(!capturedPs.includes('IsFinite'), 'Must not use [double]::IsFinite on PS 5.1');
    assert.ok(capturedPs.includes('IsInfinity') && capturedPs.includes('IsNaN'));
  });

  it('D-H1: desktop_mouse forwards delta_x as deltaX', async () => {
    /** @type {any} */
    let received = null;
    const tools = createDesktopInputTools({
      getAdapter: () =>
        /** @type {any} */ ({
          isElevated: false,
          mouse: async (/** @type {any} */ params) => {
            received = params;
            return { ok: true };
          },
        }),
    });
    const mouseTool = tools.find((t) => t.name === 'desktop_mouse');
    assert.ok(mouseTool);
    await mouseTool.handler(
      { action: 'scroll', delta_x: 5, delta_y: -3 },
      /** @type {any} */ ({
        approvalRequired: false,
        getDesktopSecurity: () => ({ readOnly: false, allowDesktopInput: true, allowElevated: false }),
      })
    );
    assert.equal(received?.deltaX, 5);
    assert.equal(received?.deltaY, -3);
  });

  it('D-H2: click-before-type preserves _activeAbort for ESC kill-switch', async () => {
    const { backend } = makeMockBackend();
    const adapter = new DesktopInputAdapter({ backend, platform: 'linux' });
    adapter.setSafetyConfig({ cornerFailsafeEnabled: true, maxActionsPerMinute: 1 });
    /** @type {AbortController | null} */
    let abortDuringType = null;
    const origType = backend.keyboardType;
    backend.keyboardType = async (text, opts) => {
      abortDuringType = /** @type {any} */ (adapter)._activeAbort;
      return origType(text, opts);
    };
    const res = await adapter.keyboard({ action: 'type', x: 500, y: 500, text: 'hi' });
    assert.equal(res.ok, true);
    assert.ok(abortDuringType, '_activeAbort must remain set during typing after nested click');
  });

  it('D-H3: hotkey merges currently held keys when checking blocked combinations', async () => {
    const { backend } = makeMockBackend();
    const adapter = new DesktopInputAdapter({ backend, platform: 'win32' });
    await adapter.keyboard({ action: 'down', key: 'ctrl' });
    await assert.rejects(
      () => adapter.keyboard({ action: 'hotkey', modifiers: ['alt'], key: 'delete' }),
      /BLOCKED_HOTKEY/
    );
  });

  it('D-H5: actOnUiElement enforces live IsPassword check and rejects empty-name fallback', async () => {
    const now = Date.now();
    const snap = sanitizeUiTree([{ role: 'Edit', name: 'Token', automationId: 'tok' }], { now });
    await assert.rejects(
      () =>
        actOnUiElement({
          snapshotId: snap.snapshot_id,
          elementId: String(snap.nodes[0].element_id),
          action: 'set_value',
          value: 'abc',
          platform: 'win32',
          now: now + 10,
          execFn: async () => ({ stdout: JSON.stringify({ ok: false, error: 'PASSWORD_ELEMENT_BLOCKED' }) }),
        }),
      (err) => /** @type {any} */ (err)?.code === 'PASSWORD_ELEMENT_BLOCKED'
    );
  });

  it('D-H6: defaultStartOsService reads err.stdout when systemctl is-active exits 3', async () => {
    let startCalled = false;
    const res = await defaultStartOsService({
      platform: 'linux',
      execFileFn: async (file, args) => {
        if (file === 'systemctl' && args[0] === 'is-active') {
          const err = /** @type {Error & { code?: number, stdout?: string }} */ (new Error('inactive'));
          err.code = 3;
          err.stdout = 'inactive\n';
          throw err;
        }
        startCalled = true;
        return { stdout: '', stderr: '' };
      },
      runElevatedFn: async () => {
        startCalled = true;
        return {
          ok: true,
          method: 'pkexec',
          exitCode: 0,
          stdout: '',
          stderr: '',
          manualCommand: '',
          steps: [],
        };
      },
    });
    assert.equal(res.installed, true);
    assert.equal(startCalled, true);
  });

  it('D-H8 & D-H9: desktop_click_text pins elevated approval and desktop_snapshot resolves display index', async () => {
    let captureScreenArg;
    const tools = createDesktopTools(
      /** @type {any} */ ({
        screenshot: {
          listDisplays: async () => [
            { id: 1001, name: 'Primary', x: 0, y: 0, width: 1920, height: 1080, isPrimary: true },
            { id: 2002, name: 'Secondary', x: 1920, y: 0, width: 1920, height: 1080, isPrimary: false },
          ],
          capture: async (/** @type {any} */ opts) => {
            captureScreenArg = opts?.screen;
            return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
          },
        },
        input: {
          isElevated: false,
          mouse: async () => ({ ok: true }),
        },
      })
    );
    const byName = new Map(tools.map((t) => [t.name, t]));
    await byName.get('desktop_snapshot')?.handler(
      { include_screenshot: true, include_active_window: false, include_clipboard: false, display: 1 },
      /** @type {any} */ ({
        getDesktopSecurity: () => ({ readOnly: false, allowScreenCapture: true, allowDesktopInput: true }),
      })
    );
    assert.equal(captureScreenArg, '2002');

    // Flip input.isElevated during approval -> desktop_click_text must abort
    const mockInput = { isElevated: false, mouse: async () => ({ ok: true }) };
    const toolsElev = createDesktopTools(
      /** @type {any} */ ({
        input: mockInput,
        queryUiTree: async () => ({
          supported: true,
          backend: 'mock',
          snapshot_id: 's2',
          nodes: [{ role: 'Button', name: 'Submit', bounds: { x: 10, y: 10, width: 50, height: 20 } }],
          nodeCount: 1,
          truncated: false,
        }),
      })
    );
    const clickText = toolsElev.find((t) => t.name === 'desktop_click_text');
    assert.ok(clickText);
    /** @type {any} */
    let approvalOpts = null;
    await assert.rejects(
      () =>
        clickText.handler(
          { text: 'Submit' },
          /** @type {any} */ ({
            approvalRequired: true,
            getDesktopSecurity: () => ({ readOnly: false, allowDesktopInput: true, allowElevated: true }),
            requestApproval: async (/** @type {any} */ _t, /** @type {any} */ _s, /** @type {any} */ opts) => {
              approvalOpts = opts;
              mockInput.isElevated = true;
              return { approved: true };
            },
          })
        ),
      /elevated/i
    );
    assert.equal(approvalOpts?.grantable, true);
  });

  it('D-H11: MeshCentralManager._startUnlocked spawns with minimal subprocess env', async (t) => {
    const baseDir = await createTempDir('lmcp-d11-', t);
    /** @type {any} */
    let spawnOpts = null;
    process.env.LMCP_TEST_LEAK_SECRET = 'should-not-leak';
    t.after(() => {
      delete process.env.LMCP_TEST_LEAK_SECRET;
    });
    const mgr = new MeshCentralManager({
      baseDir,
      stopTimeoutMs: 50,
      settings: { enabled: true, port: 14430, loginUser: 'admin' },
      isInstalledFn: () => true,
      bootstrapFn: async () => ({ skipped: false }),
      ensureDeviceGroupFn: async () => ({ created: false }),
      isPortOpenFn: async () => false,
      waitForPortReleaseFn: async () => {},
      spawnFn: /** @type {any} */ (
        (/** @type {any} */ _cmd, /** @type {any} */ _args, /** @type {any} */ opts) => {
          spawnOpts = opts;
          const child = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            stdin: new EventEmitter(),
            pid: 54321,
            kill: () => true,
          });
          setTimeout(() => child.emit('exit', 1, null), 10);
          return child;
        }
      ),
      waitForPortFn: async () => {
        await new Promise((r) => setTimeout(r, 25));
      },
      killTreeFn: async () => {},
    });
    await mgr.start().catch(() => {});
    assert.ok(spawnOpts?.env, 'Expected explicit env option');
    assert.equal(spawnOpts.env.LMCP_TEST_LEAK_SECRET, undefined);
  });

  it('UI-C2 & UI-H8: /desktop renders desktop-codrive with data-advanced-only and unique remote tool toggle IDs', () => {
    const html = renderDesktopDashboardView(
      /** @type {any} */ ({
        status: 'running',
        services: [],
        advancedMode: false,
        readOnly: false,
        globalReadOnly: false,
        allowScreenCapture: true,
        allowDesktopInput: false,
        disabledTools: [],
        registeredTools: [
          { name: 'screen_capture', description: 'cap', category: 'read', readOnly: true },
          { name: 'desktop_mouse', description: 'mouse', category: 'write', readOnly: false },
          { name: 'remote_desktop_status', description: 'rd status', category: 'read', readOnly: true },
          { name: 'remote_desktop_share', description: 'rd share', category: 'write', readOnly: false },
        ],
        urls: {},
        telemetry: {},
        audit: [],
        meshcentral: { state: 'stopped' },
        meshcentralSettings: { enabled: false, port: 4430, lanOnly: true },
        meshcentralLogs: [],
      })
    );
    assert.ok(html.includes('data-advanced-subpanel="desktop-codrive" data-advanced-only="true"'));
    assert.ok(html.includes('id="desktop-remote-tool-group-toggle-read"'));
    assert.ok(html.includes('id="desktop-remote-tool-group-toggle-write"'));
  });
});
