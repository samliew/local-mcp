// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { Idiomorph } from 'idiomorph';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVICE_CLIENT_PATH = path.join(REPO_ROOT, 'src', 'shared', 'client', 'service-dashboard-client.js');

/**
 * Helper to create a linkedom document and morph a same-id section using outerHTML,
 * mirroring the callbacks in src/shared/client/service-dashboard-client.js.
 *
 * @param {string} currentBodyHtml
 * @param {string} nextBodyHtml
 * @param {string} sectionId
 */
function morphSection(currentBodyHtml, nextBodyHtml, sectionId) {
  const { window, document } = parseHTML(`<!doctype html><html><body>${currentBodyHtml}</body></html>`);
  const { document: nextDoc } = parseHTML(`<!doctype html><html><body>${nextBodyHtml}</body></html>`);
  const curEl = document.getElementById(sectionId);
  const nextEl = nextDoc.getElementById(sectionId);
  assert.ok(curEl, `Expected current element #${sectionId}`);
  assert.ok(nextEl, `Expected next element #${sectionId}`);

  // Idiomorph reads browser globals for DOM type checks in non-browser runtimes.
  const globalKeys = [
    'document',
    'window',
    'Node',
    'Element',
    'HTMLElement',
    'Document',
    'DocumentFragment',
    'ShadowRoot',
    'HTMLTemplateElement',
  ];
  /** @type {Record<string, any>} */
  const saved = {};
  for (const key of globalKeys) {
    saved[key] = /** @type {any} */ (globalThis)[key];
  }
  /** @type {any} */ (globalThis).document = document;
  /** @type {any} */ (globalThis).window = window;
  /** @type {any} */ (globalThis).Node = window.Node;
  /** @type {any} */ (globalThis).Element = window.Element;
  /** @type {any} */ (globalThis).HTMLElement = window.HTMLElement;
  /** @type {any} */ (globalThis).Document = window.Document;
  /** @type {any} */ (globalThis).DocumentFragment = window.DocumentFragment;
  /** @type {any} */ (globalThis).ShadowRoot = window.ShadowRoot ?? class ShadowRoot {};
  /** @type {any} */ (globalThis).HTMLTemplateElement = window.HTMLTemplateElement ?? class HTMLTemplateElement {};
  try {
    Idiomorph.morph(curEl, nextEl, {
      morphStyle: 'outerHTML',
      ignoreActiveValue: true,
      restoreFocus: true,
      callbacks: {
        beforeNodeMorphed(oldNode, newNode) {
          const oldEl = /** @type {any} */ (oldNode);
          const newEl = /** @type {any} */ (newNode);
          if (oldEl && typeof oldEl.hasAttribute === 'function' && oldEl.hasAttribute('data-idiomorph-ignore')) {
            return false;
          }
          if (oldEl && oldEl.tagName === 'DIALOG' && (oldEl.open || oldEl.hasAttribute('open'))) {
            return false;
          }
          if (oldEl && newEl && oldEl.tagName === 'DETAILS' && newEl.tagName === 'DETAILS') {
            const oldKey = oldEl.getAttribute('data-section-id');
            const newKey = newEl.getAttribute('data-section-id');
            if ((!oldKey && !newKey) || oldKey === newKey) {
              if (oldEl.open || oldEl.hasAttribute('open')) newEl.setAttribute('open', '');
              else newEl.removeAttribute('open');
            }
          }
          return true;
        },
      },
    });
  } finally {
    for (const key of globalKeys) {
      if (saved[key] === undefined) delete (/** @type {any} */ (globalThis)[key]);
      else /** @type {any} */ (globalThis)[key] = saved[key];
    }
  }

  return { document, curEl, afterEl: document.getElementById(sectionId) };
}

describe('service-dashboard Idiomorph refresh regression', () => {
  it('uses morphStyle: outerHTML in service-dashboard-client.js when morphing curEl with nextEl', () => {
    const src = fs.readFileSync(SERVICE_CLIENT_PATH, 'utf8');
    const idx = src.indexOf('window.Idiomorph.morph(curEl, nextEl');
    assert.ok(idx !== -1, 'Expected window.Idiomorph.morph(curEl, nextEl, ...) call');
    const snippet = src.slice(idx, idx + 160);
    assert.match(snippet, /morphStyle:\s*'outerHTML'/);
    assert.doesNotMatch(snippet, /morphStyle:\s*'innerHTML'/);
  });

  it('morphs a same-id section with outerHTML without throwing HierarchyRequestError', () => {
    const { curEl, afterEl } = morphSection(
      '<div id="sec-overview" class="card section"><p>old</p><button id="btn-1">A</button></div>',
      '<div id="sec-overview" class="card section updated"><p>new</p><button id="btn-1">B</button></div>',
      'sec-overview'
    );
    assert.ok(afterEl);
    assert.equal(afterEl, curEl);
    assert.equal(afterEl.className, 'card section updated');
    assert.equal(afterEl.querySelector('p')?.textContent, 'new');
    assert.equal(afterEl.querySelector('#btn-1')?.textContent, 'B');
  });

  it('preserves [data-idiomorph-ignore] children, open <details>, and open <dialog> during outerHTML morph', () => {
    const { document, curEl, afterEl } = morphSection(
      `<div id="sec-test" class="card section">
        <div id="ign" data-idiomorph-ignore="true">keep me</div>
        <details data-section-id="sec-test" open><summary>Title</summary><p>old body</p></details>
        <dialog id="dlg" open><p>open dialog</p></dialog>
      </div>`,
      `<div id="sec-test" class="card section">
        <div id="ign" data-idiomorph-ignore="true">replace me</div>
        <details data-section-id="sec-test"><summary>Title</summary><p>new body</p></details>
        <dialog id="dlg"><p>closed dialog</p></dialog>
      </div>`,
      'sec-test'
    );
    assert.equal(afterEl, curEl);
    assert.equal(document.getElementById('ign')?.textContent, 'keep me');
    const details = document.querySelector('details[data-section-id="sec-test"]');
    assert.ok(details?.hasAttribute('open'), 'Expected open <details> state to be preserved');
    assert.equal(details?.querySelector('p')?.textContent, 'new body');
    const dlg = /** @type {any} */ (document.getElementById('dlg'));
    assert.ok(dlg?.hasAttribute('open'), 'Expected open <dialog> to be preserved');
    assert.equal(dlg?.querySelector('p')?.textContent, 'open dialog');
  });
});
