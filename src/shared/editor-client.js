// @ts-check
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  placeholder as cmPlaceholder,
} from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  HighlightStyle,
  syntaxHighlighting,
  bracketMatching,
  indentOnInput,
  foldGutter,
  foldKeymap,
} from '@codemirror/language';
import { linter, lintGutter } from '@codemirror/lint';
import { yaml } from '@codemirror/lang-yaml';
import { sql } from '@codemirror/lang-sql';
import { json } from '@codemirror/lang-json';
import { tags } from '@lezer/highlight';

const lmcpEditorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--surface, #161b22)',
    color: 'var(--text, #e6edf3)',
    border: '1px solid var(--border, #30363d)',
    borderRadius: 'var(--radius-sm, 6px)',
    fontSize: '13px',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    fontWeight: '400',
    minHeight: '120px',
    maxHeight: '520px',
    overflow: 'hidden',
  },
  '&.cm-focused': {
    outline: '2px solid var(--accent, #58a6ff)',
    outlineOffset: '-1px',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'inherit',
    lineHeight: '1.5',
  },
  '.cm-content': {
    padding: '8px 0',
    caretColor: 'var(--accent, #58a6ff)',
  },
  '.cm-line': {
    padding: '0 10px',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg, #0d1117)',
    color: 'var(--muted, #8b949e)',
    borderRight: '1px solid var(--border, #30363d)',
    fontSize: '12px',
    fontWeight: '400',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--surface-hover, rgba(88, 166, 255, 0.08))',
    color: 'var(--text, #e6edf3)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--surface-hover, rgba(88, 166, 255, 0.06))',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'rgba(88, 166, 255, 0.25)',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'rgba(88, 166, 255, 0.2)',
    outline: '1px solid var(--accent, #58a6ff)',
  },
  '.cm-diagnostic-error': {
    borderLeft: '3px solid var(--danger, #f85149)',
    paddingLeft: '8px',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--surface, #161b22)',
    color: 'var(--text, #e6edf3)',
    border: '1px solid var(--border, #30363d)',
    fontSize: '12px',
  },
});

const lmcpHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--accent, #58a6ff)', fontWeight: '500' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--ok, #3fb950)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--warn, #d29922)' },
  { tag: [tags.propertyName, tags.attributeName], color: 'var(--accent, #79c0ff)' },
  { tag: [tags.comment, tags.meta], color: 'var(--muted, #8b949e)', fontStyle: 'italic' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--muted, #8b949e)' },
  { tag: tags.invalid, color: 'var(--danger, #f85149)' },
]);

/**
 * Computes JSON syntax diagnostics via `JSON.parse`.
 *
 * @param {string} text
 * @returns {Array<{ from: number, to: number, severity: 'error', message: string }>}
 */
function lintJsonText(text) {
  if (!text.trim()) return [];
  try {
    JSON.parse(text);
    return [];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const posMatch = /position\s+(\d+)/i.exec(message);
    const rawPos = posMatch ? Number(posMatch[1]) : 0;
    const from = Math.max(0, Math.min(text.length, Number.isFinite(rawPos) ? rawPos : 0));
    const to = Math.min(text.length, from + 1);
    return [{ from, to, severity: 'error', message }];
  }
}

/**
 * Lightweight structural YAML linter catching leading tabs (forbidden in YAML indentation),
 * skipping literal (`|`) and folded (`>`) block scalar interiors.
 *
 * @param {string} text
 * @returns {Array<{ from: number, to: number, severity: 'error', message: string }>}
 */
export function lintYamlText(text) {
  /** @type {Array<{ from: number, to: number, severity: 'error', message: string }>} */
  const diagnostics = [];
  let offset = 0;
  let inBlock = false;
  let blockHeaderIndent = 0;
  /** @type {number | null} */
  let blockContentIndent = null;
  const blockHeaderRe = /^( *)(?:-\s+|[^#\n]+?:\s+)[|>](?:[+-][1-9]?|[1-9][+-]?)?[ \t]*(?:#.*)?$/;
  const lines = text.split('\n');
  for (const line of lines) {
    if (inBlock) {
      if (/^[ \r]*$/.test(line)) {
        offset += line.length + 1;
        continue;
      }
      const leadSpaces = (/^ */.exec(line) || [''])[0].length;
      if (blockContentIndent === null) {
        if (leadSpaces > blockHeaderIndent || (blockHeaderIndent === 0 && line.startsWith('\t'))) {
          blockContentIndent = leadSpaces > blockHeaderIndent ? leadSpaces : 0;
          offset += line.length + 1;
          continue;
        }
        inBlock = false;
      } else if (
        (blockContentIndent > 0 && leadSpaces >= blockContentIndent) ||
        (blockContentIndent === 0 && (leadSpaces > blockHeaderIndent || line.startsWith('\t')))
      ) {
        offset += line.length + 1;
        continue;
      } else {
        inBlock = false;
      }
    }

    const tabIdx = /^ *\t/.exec(line);
    if (tabIdx) {
      const from = offset + tabIdx[0].length - 1;
      diagnostics.push({
        from,
        to: from + 1,
        severity: 'error',
        message: 'YAML indentation must use spaces, not tabs.',
      });
    } else if (!/^\s*#/.test(line)) {
      const headerMatch = blockHeaderRe.exec(line.replace(/\r$/, ''));
      if (headerMatch) {
        inBlock = true;
        blockHeaderIndent = headerMatch[1].length;
        const explicitIndent = headerMatch[3] ? Number(headerMatch[3]) : 0;
        blockContentIndent = explicitIndent > 0 ? blockHeaderIndent + explicitIndent : null;
      }
    }
    offset += line.length + 1;
  }
  return diagnostics;
}

/**
 * @param {'yaml' | 'sql' | 'json' | 'text'} lang
 * @returns {import('@codemirror/state').Extension[]}
 */
function buildLanguageExtensions(lang) {
  switch (lang) {
    case 'yaml':
      return [yaml(), linter((view) => lintYamlText(view.state.doc.toString())), lintGutter()];
    case 'sql':
      return [sql()];
    case 'json':
      return [json(), linter((view) => lintJsonText(view.state.doc.toString())), lintGutter()];
    default:
      return [];
  }
}

/** @type {WeakMap<HTMLTextAreaElement, { view: EditorView, host: HTMLDivElement, labelController: AbortController }>} */
const mountedEditors = new WeakMap();

/**
 * Destroys any mounted CodeMirror instance attached to `textareaEl` and restores the `<textarea>`.
 *
 * @param {HTMLTextAreaElement | null | undefined} textareaEl
 * @returns {boolean}
 */
export function destroyEditor(textareaEl) {
  if (!textareaEl) return false;
  const entry = mountedEditors.get(textareaEl);
  if (!entry) return false;
  entry.labelController.abort();
  entry.view.destroy();
  entry.host.remove();
  textareaEl.style.display = '';
  delete textareaEl.dataset.lmcpEditorMounted;
  mountedEditors.delete(textareaEl);
  return true;
}

/**
 * Mounts a themed CodeMirror 6 editor synced bi-directionally with `textareaEl`.
 *
 * @param {HTMLTextAreaElement} textareaEl
 * @param {{ lang?: 'yaml' | 'sql' | 'json' | 'text', readOnly?: boolean, onSubmit?: (value: string) => void }} [options]
 */
export function mountEditor(textareaEl, options = {}) {
  if (!textareaEl || !textareaEl.parentNode) return null;
  destroyEditor(textareaEl);

  const lang = options.lang || 'text';
  const disabled = Boolean(textareaEl.disabled);
  const readOnly = Boolean(options.readOnly || textareaEl.readOnly || disabled);
  const doc = globalThis.document;
  if (!doc) return null;

  const host = doc.createElement('div');
  host.className = 'lmcp-cm-host';
  host.dataset.lmcpEditorLang = lang;
  textareaEl.parentNode.insertBefore(host, textareaEl.nextSibling);
  textareaEl.style.display = 'none';
  textareaEl.dataset.lmcpEditorMounted = '1';

  let syncingFromCm = false;

  /** @type {import('@codemirror/state').Extension[]} */
  const extensions = [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    drawSelection(),
    history(),
    foldGutter(),
    indentOnInput(),
    bracketMatching(),
    lmcpEditorTheme,
    syntaxHighlighting(lmcpHighlightStyle),
    keymap.of([
      ...(typeof options.onSubmit === 'function'
        ? [
            {
              key: 'Mod-Enter',
              run: (/** @type {EditorView} */ view) => {
                options.onSubmit?.(view.state.doc.toString());
                return true;
              },
            },
          ]
        : []),
      ...defaultKeymap,
      ...historyKeymap,
      ...foldKeymap,
      indentWithTab,
    ]),
    ...buildLanguageExtensions(lang),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      syncingFromCm = true;
      try {
        textareaEl.value = update.state.doc.toString();
        textareaEl.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        textareaEl.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      } finally {
        syncingFromCm = false;
      }
    }),
  ];

  if (textareaEl.placeholder) {
    extensions.push(cmPlaceholder(textareaEl.placeholder));
  }
  if (readOnly) {
    extensions.push(EditorState.readOnly.of(true));
  }
  if (disabled) {
    extensions.push(EditorView.editable.of(false));
  }

  /** @type {HTMLElement[]} */
  const labels = [];
  if (textareaEl.labels && textareaEl.labels.length > 0) {
    for (const lbl of Array.from(textareaEl.labels)) {
      if (lbl) labels.push(lbl);
    }
  } else if (textareaEl.id && typeof doc.querySelectorAll === 'function') {
    const escapedId =
      typeof globalThis.CSS?.escape === 'function'
        ? globalThis.CSS.escape(textareaEl.id)
        : textareaEl.id.replace(/["\\]/g, '\\$&');
    for (const lbl of Array.from(doc.querySelectorAll(`label[for="${escapedId}"]`))) {
      labels.push(/** @type {HTMLElement} */ (lbl));
    }
  }

  /** @type {Record<string, string>} */
  const contentAttrs = {};
  const ariaLabel = typeof textareaEl.getAttribute === 'function' ? textareaEl.getAttribute('aria-label') : null;
  const ariaLabelledBy =
    typeof textareaEl.getAttribute === 'function' ? textareaEl.getAttribute('aria-labelledby') : null;
  if (ariaLabel) {
    contentAttrs['aria-label'] = ariaLabel;
  } else if (ariaLabelledBy) {
    contentAttrs['aria-labelledby'] = ariaLabelledBy;
  } else if (labels.length > 0) {
    const lblText = labels[0].textContent?.trim();
    if (lblText) contentAttrs['aria-label'] = lblText;
  }
  if (disabled) {
    contentAttrs['aria-disabled'] = 'true';
  }
  if (Object.keys(contentAttrs).length > 0) {
    extensions.push(EditorView.contentAttributes.of(contentAttrs));
  }

  const view = new EditorView({
    state: EditorState.create({
      doc: textareaEl.value || '',
      extensions,
    }),
    parent: host,
  });

  const labelController = new globalThis.AbortController();
  for (const lbl of labels) {
    if (typeof lbl.addEventListener !== 'function') continue;
    lbl.addEventListener(
      'click',
      (ev) => {
        if (disabled) return;
        ev.preventDefault();
        view.focus();
      },
      { signal: labelController.signal }
    );
  }

  mountedEditors.set(textareaEl, { view, host, labelController });

  return {
    view,
    host,
    getValue: () => view.state.doc.toString(),
    setValue: (/** @type {unknown} */ nextVal) => {
      if (syncingFromCm) return;
      const str = String(nextVal ?? '');
      const cur = view.state.doc.toString();
      if (str === cur) return;
      view.dispatch({ changes: { from: 0, to: cur.length, insert: str } });
    },
    destroy: () => destroyEditor(textareaEl),
  };
}

/**
 * Pushes a programmatically updated `<textarea>.value` into its mounted CodeMirror instance.
 *
 * @param {HTMLTextAreaElement | null | undefined} textareaEl
 * @returns {boolean}
 */
export function syncFromTextarea(textareaEl) {
  if (!textareaEl) return false;
  const entry = mountedEditors.get(textareaEl);
  if (!entry) return false;
  const next = textareaEl.value || '';
  const cur = entry.view.state.doc.toString();
  if (next !== cur) {
    entry.view.dispatch({ changes: { from: 0, to: cur.length, insert: next } });
  }
  return true;
}

/**
 * Automatically mounts CodeMirror 6 on all unmounted `<textarea data-lmcp-editor="...">` inside `rootEl`.
 *
 * @param {ParentNode} [rootEl]
 * @returns {number} Number of editors newly mounted.
 */
export function enhanceAll(rootEl = globalThis.document) {
  if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return 0;
  let count = 0;
  const nodes = Array.from(rootEl.querySelectorAll('textarea[data-lmcp-editor]'));
  for (const node of nodes) {
    const el = /** @type {HTMLTextAreaElement} */ (node);
    if (el.dataset.lmcpEditorMounted === '1') continue;
    const rawLang = (el.dataset.lmcpEditor || 'text').toLowerCase();
    const lang =
      rawLang === 'yaml' || rawLang === 'sql' || rawLang === 'json'
        ? /** @type {'yaml' | 'sql' | 'json'} */ (rawLang)
        : 'text';
    const onSubmit = () => {
      if (el.form && typeof el.form.requestSubmit === 'function') {
        el.form.requestSubmit();
      } else {
        el.dispatchEvent(
          new globalThis.CustomEvent('lmcp:editor-submit', { bubbles: true, detail: { value: el.value } })
        );
      }
    };
    if (mountEditor(el, { lang, onSubmit })) count += 1;
  }
  return count;
}

const win = /** @type {any} */ (globalThis.window);
if (win) {
  win.LmcpEditor = {
    mountEditor,
    destroyEditor,
    syncFromTextarea,
    enhanceAll,
  };
}
