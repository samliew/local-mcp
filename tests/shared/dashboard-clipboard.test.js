// @ts-check
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { getClipboardClientScript } from '../../src/shared/dashboard-clipboard.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Evaluates `getClipboardClientScript()` inside an isolated VM sandbox with a
 * mock DOM + Clipboard API so every fallback path can be exercised deterministically.
 *
 * @param {{
 *   isSecureContext?: boolean,
 *   clipboardWriteText?: ((text: string) => Promise<void>) | null,
 *   execCommandResult?: boolean,
 *   hasOpenDialog?: boolean,
 * }} [opts]
 */
function createClipboardSandbox(opts = {}) {
  /** @type {Array<{ msg: string, opts?: Record<string, unknown> }>} */
  const toasts = [];
  /** @type {string[]} */
  const execCalls = [];
  /** @type {Array<{ host: string, value: string }>} */
  const appendedTextareas = [];

  class MockHTMLElement {
    constructor(name = 'div') {
      this.tagName = name;
      this.value = '';
      this.style = {};
      /** @type {Record<string, string>} */
      this.attrs = {};
      this.focused = false;
      this.selected = false;
      this.removed = false;
      /** @type {unknown} */
      this.parentNode = null;
    }
    /**
     * @param {string} k
     * @param {string} v
     */
    setAttribute(k, v) {
      this.attrs[k] = v;
    }
    focus() {
      this.focused = true;
    }
    select() {
      this.selected = true;
    }
    setSelectionRange() {}
    remove() {
      this.removed = true;
    }
  }

  const prevFocusEl = new MockHTMLElement('button');

  const bodyEl = {
    name: 'body',
    /** @param {MockHTMLElement} el */
    appendChild(el) {
      appendedTextareas.push({ host: 'body', value: el.value });
      el.parentNode = /** @type {unknown} */ (this);
    },
  };

  const dialogEl = {
    name: 'dialog',
    /** @param {MockHTMLElement} el */
    appendChild(el) {
      appendedTextareas.push({ host: 'dialog', value: el.value });
      el.parentNode = /** @type {unknown} */ (this);
    },
  };

  /** @type {Record<string, unknown>} */
  const win = {
    isSecureContext: opts.isSecureContext ?? true,
    showToast(/** @type {string} */ msg, /** @type {Record<string, unknown> | undefined} */ toastOpts) {
      toasts.push({ msg, opts: toastOpts });
    },
  };

  const doc = {
    activeElement: prevFocusEl,
    body: bodyEl,
    contains: (/** @type {unknown} */ el) => el === prevFocusEl,
    querySelector: (/** @type {string} */ sel) => (sel === 'dialog[open]' && opts.hasOpenDialog ? dialogEl : null),
    createElement: (/** @type {string} */ tag) => new MockHTMLElement(tag),
    execCommand: (/** @type {string} */ cmd) => {
      execCalls.push(cmd);
      return opts.execCommandResult ?? true;
    },
  };

  const nav =
    opts.clipboardWriteText === null
      ? {}
      : {
          clipboard: {
            writeText: opts.clipboardWriteText ?? (async () => {}),
          },
        };

  const context = vm.createContext({
    window: win,
    document: doc,
    navigator: nav,
    HTMLElement: MockHTMLElement,
  });

  vm.runInContext(getClipboardClientScript(), context);

  return {
    lmcpCopyText: /** @type {(text: string) => Promise<boolean>} */ (win.lmcpCopyText),
    lmcpCopyWithToast: /** @type {(text: string, opts?: Record<string, string>) => Promise<boolean>} */ (
      win.lmcpCopyWithToast
    ),
    toasts,
    execCalls,
    appendedTextareas,
    prevFocusEl,
  };
}

describe('Shared Dashboard Clipboard Helper (dashboard-clipboard.js)', () => {
  it('uses navigator.clipboard.writeText on secure contexts when available', async () => {
    /** @type {string[]} */
    const written = [];
    const sb = createClipboardSandbox({
      isSecureContext: true,
      clipboardWriteText: async (text) => {
        written.push(text);
      },
    });

    const ok = await sb.lmcpCopyText('npm run start');
    assert.equal(ok, true);
    assert.deepEqual(written, ['npm run start']);
    assert.deepEqual(sb.execCalls, []);
    assert.deepEqual(sb.appendedTextareas, []);
  });

  it('falls back to execCommand when non-secure context or Clipboard API rejects', async () => {
    const insecure = createClipboardSandbox({
      isSecureContext: false,
      clipboardWriteText: async () => {
        throw new Error('should not be called');
      },
      execCommandResult: true,
    });
    assert.equal(await insecure.lmcpCopyText('lan-copy'), true);
    assert.deepEqual(insecure.execCalls, ['copy']);
    assert.deepEqual(insecure.appendedTextareas, [{ host: 'body', value: 'lan-copy' }]);
    assert.equal(insecure.prevFocusEl.focused, true);

    const rejected = createClipboardSandbox({
      isSecureContext: true,
      clipboardWriteText: async () => {
        throw new Error('NotAllowedError');
      },
      execCommandResult: true,
    });
    assert.equal(await rejected.lmcpCopyText('fallback-after-reject'), true);
    assert.deepEqual(rejected.execCalls, ['copy']);
    assert.deepEqual(rejected.appendedTextareas, [{ host: 'body', value: 'fallback-after-reject' }]);
  });

  it('mounts fallback textarea inside an open <dialog> so top-layer modals allow copy', async () => {
    const sb = createClipboardSandbox({
      isSecureContext: false,
      hasOpenDialog: true,
      execCommandResult: true,
    });
    assert.equal(await sb.lmcpCopyText('{"ok":true}'), true);
    assert.deepEqual(sb.appendedTextareas, [{ host: 'dialog', value: '{"ok":true}' }]);
  });

  it('emits success and error toasts via lmcpCopyWithToast', async () => {
    const okSb = createClipboardSandbox({ isSecureContext: true });
    assert.equal(await okSb.lmcpCopyWithToast('hello', { successMessage: 'Copied hello' }), true);
    assert.deepEqual(JSON.parse(JSON.stringify(okSb.toasts)), [{ msg: 'Copied hello', opts: { type: 'success' } }]);

    const failSb = createClipboardSandbox({
      isSecureContext: false,
      execCommandResult: false,
    });
    assert.equal(await failSb.lmcpCopyWithToast('hello', { errorMessage: 'Copy blocked' }), false);
    assert.deepEqual(JSON.parse(JSON.stringify(failSb.toasts)), [{ msg: 'Copy blocked', opts: { type: 'error' } }]);
  });

  it('enforces that no dashboard JS module calls navigator.clipboard.writeText directly outside dashboard-clipboard.js', async () => {
    const srcDir = path.join(ROOT_DIR, 'src');
    const entries = await readdir(srcDir, { withFileTypes: true });
    /** @type {string[]} */
    const offenders = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subDir = path.join(srcDir, entry.name);
      const files = await readdir(subDir, { withFileTypes: true });
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.js')) continue;
        if (entry.name === 'shared' && f.name === 'dashboard-clipboard.js') continue;
        const fullPath = path.join(subDir, f.name);
        const content = await readFile(fullPath, 'utf8');
        if (content.includes('navigator.clipboard.writeText')) {
          offenders.push(`${entry.name}/${f.name}`);
        }
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Direct navigator.clipboard.writeText calls must use window.lmcpCopyText / window.lmcpCopyWithToast: ${offenders.join(', ')}`
    );
  });
});
