// @ts-check
import { diffLines, diffWordsWithSpace } from 'diff';
import { escapeHtml } from './audit-formatter.js';

const MAX_WORD_DIFF_LINE_SUM = 2000;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_DIFF_LINES = 10_000;

/**
 * Returns the UTF-8 byte length of a string safely across Node.js and browser contexts.
 *
 * @param {string} s
 * @returns {number}
 */
function byteLengthUtf8(s) {
  if (typeof Buffer !== 'undefined') return Buffer.byteLength(s, 'utf8');
  return new TextEncoder().encode(s).length;
}

/**
 * Counts newline-separated lines up to `MAX_DIFF_LINES + 1`.
 *
 * @param {string} s
 * @returns {number}
 */
function countLinesCapped(s) {
  let n = 1;
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) === 10) {
      n += 1;
      if (n > MAX_DIFF_LINES) return n;
    }
  }
  return n;
}

/**
 * Splits a diff chunk value into individual lines without a phantom trailing empty line.
 *
 * @param {string} chunkValue
 * @returns {string[]}
 */
function splitChunkLines(chunkValue) {
  const normalized = chunkValue.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Computes intra-line word-level HTML highlights for a modified line pair.
 * Skips word-level diffing when `oldLine.length + newLine.length > MAX_WORD_DIFF_LINE_SUM`.
 *
 * @param {string} oldLine
 * @param {string} newLine
 * @returns {{ oldHtml: string, newHtml: string }}
 */
function highlightModifiedPair(oldLine, newLine) {
  if (oldLine.length + newLine.length > MAX_WORD_DIFF_LINE_SUM) {
    return { oldHtml: escapeHtml(oldLine), newHtml: escapeHtml(newLine) };
  }
  const parts = diffWordsWithSpace(oldLine, newLine);
  let oldHtml = '';
  let newHtml = '';
  for (const part of parts) {
    const escaped = escapeHtml(part.value);
    if (part.removed) {
      oldHtml += `<mark class="diff-word-del">${escaped}</mark>`;
    } else if (part.added) {
      newHtml += `<mark class="diff-word-add">${escaped}</mark>`;
    } else {
      oldHtml += escaped;
      newHtml += escaped;
    }
  }
  return { oldHtml, newHtml };
}

/**
 * Renders a structured, XSS-safe HTML diff table (side-by-side split or unified)
 * with intra-line word highlights, context collapsing, and line-count truncation.
 *
 * @param {string} oldText
 * @param {string} newText
 * @param {{ mode?: 'split' | 'unified', contextLines?: number, maxLines?: number }} [options]
 * @returns {string}
 */
export function renderStructuredDiffHtml(oldText, newText, options = {}) {
  const oldStr = String(oldText ?? '');
  const newStr = String(newText ?? '');

  if (oldStr.includes('\u0000') || newStr.includes('\u0000')) {
    return '<div class="lmcp-diff lmcp-diff-empty">Binary content cannot be diffed.</div>';
  }
  if (oldStr === newStr) {
    return '<div class="lmcp-diff lmcp-diff-empty">No differences.</div>';
  }

  const mode = options.mode === 'unified' ? 'unified' : 'split';
  const contextLines =
    typeof options.contextLines === 'number' && options.contextLines >= 0 ? Math.floor(options.contextLines) : 3;
  const maxLines = typeof options.maxLines === 'number' && options.maxLines > 0 ? Math.floor(options.maxLines) : 400;

  const normOld = oldStr.replace(/\r\n/g, '\n');
  const normNew = newStr.replace(/\r\n/g, '\n');
  const oldTooLarge = normOld.length > MAX_DIFF_BYTES || byteLengthUtf8(normOld) > MAX_DIFF_BYTES;
  const newTooLarge = normNew.length > MAX_DIFF_BYTES || byteLengthUtf8(normNew) > MAX_DIFF_BYTES;
  if (
    oldTooLarge ||
    newTooLarge ||
    countLinesCapped(normOld) > MAX_DIFF_LINES ||
    countLinesCapped(normNew) > MAX_DIFF_LINES
  ) {
    return '<div class="lmcp-diff lmcp-diff-empty">Diff too large to render safely (exceeds 256 KB or 10,000 lines).</div>';
  }

  const chunks = diffLines(normOld, normNew);

  /**
   * @typedef {{
   *   type: 'ctx' | 'change' | 'collapse',
   *   oldLn?: number | '',
   *   newLn?: number | '',
   *   oldHtml?: string,
   *   newHtml?: string,
   *   oldClass?: string,
   *   newClass?: string,
   *   prefix?: '+' | '-' | ' ',
   *   collapsedCount?: number,
   * }} DiffRow
   */

  /** @type {DiffRow[]} */
  const rows = [];
  let oldLn = 1;
  let newLn = 1;
  let truncated = false;

  /**
   * @param {DiffRow} row
   */
  const pushRow = (row) => {
    if (rows.length >= maxLines) {
      truncated = true;
      return false;
    }
    rows.push(row);
    return true;
  };

  for (let i = 0; i < chunks.length && !truncated; i += 1) {
    const chunk = chunks[i];
    const lines = splitChunkLines(chunk.value);

    // Pair adjacent removed + added chunks for intra-line highlights
    if (chunk.removed && i + 1 < chunks.length && chunks[i + 1].added) {
      const delLines = lines;
      const addLines = splitChunkLines(chunks[i + 1].value);
      i += 1;

      if (mode === 'split') {
        const pairCount = Math.max(delLines.length, addLines.length);
        for (let k = 0; k < pairCount && !truncated; k += 1) {
          const hasDel = k < delLines.length;
          const hasAdd = k < addLines.length;
          if (hasDel && hasAdd) {
            const { oldHtml, newHtml } = highlightModifiedPair(delLines[k], addLines[k]);
            pushRow({
              type: 'change',
              oldLn: oldLn++,
              newLn: newLn++,
              oldHtml,
              newHtml,
              oldClass: 'diff-del diff-chg',
              newClass: 'diff-add diff-chg',
            });
          } else if (hasDel) {
            pushRow({
              type: 'change',
              oldLn: oldLn++,
              newLn: '',
              oldHtml: escapeHtml(delLines[k]),
              newHtml: '',
              oldClass: 'diff-del',
              newClass: 'diff-empty',
            });
          } else {
            pushRow({
              type: 'change',
              oldLn: '',
              newLn: newLn++,
              oldHtml: '',
              newHtml: escapeHtml(addLines[k]),
              oldClass: 'diff-empty',
              newClass: 'diff-add',
            });
          }
        }
      } else {
        const pairLen = Math.min(delLines.length, addLines.length);
        /** @type {Array<{ oldHtml: string, newHtml: string } | undefined>} */
        const pairCache = new Array(pairLen);
        const getPair = (/** @type {number} */ k) => {
          let cached = pairCache[k];
          if (!cached) {
            cached = highlightModifiedPair(delLines[k], addLines[k]);
            pairCache[k] = cached;
          }
          return cached;
        };
        for (let k = 0; k < delLines.length && !truncated; k += 1) {
          const oldHtml = k < pairLen ? getPair(k).oldHtml : escapeHtml(delLines[k]);
          pushRow({
            type: 'change',
            oldLn: oldLn++,
            newLn: '',
            oldHtml,
            oldClass: 'diff-del',
            prefix: '-',
          });
        }
        for (let k = 0; k < addLines.length && !truncated; k += 1) {
          const newHtml = k < pairLen ? getPair(k).newHtml : escapeHtml(addLines[k]);
          pushRow({
            type: 'change',
            oldLn: '',
            newLn: newLn++,
            newHtml,
            newClass: 'diff-add',
            prefix: '+',
          });
        }
      }
      continue;
    }

    if (chunk.removed) {
      for (const line of lines) {
        if (
          !pushRow({
            type: 'change',
            oldLn: oldLn++,
            newLn: '',
            oldHtml: escapeHtml(line),
            newHtml: '',
            oldClass: 'diff-del',
            newClass: 'diff-empty',
            prefix: '-',
          })
        ) {
          break;
        }
      }
      continue;
    }

    if (chunk.added) {
      for (const line of lines) {
        if (
          !pushRow({
            type: 'change',
            oldLn: '',
            newLn: newLn++,
            oldHtml: '',
            newHtml: escapeHtml(line),
            oldClass: 'diff-empty',
            newClass: 'diff-add',
            prefix: '+',
          })
        ) {
          break;
        }
      }
      continue;
    }

    // Unchanged context block — collapse middle if larger than 2 * contextLines + 1
    const isFirst = i === 0;
    const isLast = i === chunks.length - 1;
    const headCount = isFirst ? 0 : contextLines;
    const tailCount = isLast ? 0 : contextLines;

    if (lines.length > headCount + tailCount + 1) {
      for (let k = 0; k < headCount && !truncated; k += 1) {
        const html = escapeHtml(lines[k]);
        pushRow({ type: 'ctx', oldLn: oldLn++, newLn: newLn++, oldHtml: html, newHtml: html, prefix: ' ' });
      }
      const skipped = lines.length - headCount - tailCount;
      oldLn += skipped;
      newLn += skipped;
      pushRow({ type: 'collapse', collapsedCount: skipped });
      for (let k = lines.length - tailCount; k < lines.length && !truncated; k += 1) {
        const html = escapeHtml(lines[k]);
        pushRow({ type: 'ctx', oldLn: oldLn++, newLn: newLn++, oldHtml: html, newHtml: html, prefix: ' ' });
      }
    } else {
      for (const line of lines) {
        const html = escapeHtml(line);
        if (!pushRow({ type: 'ctx', oldLn: oldLn++, newLn: newLn++, oldHtml: html, newHtml: html, prefix: ' ' })) {
          break;
        }
      }
    }
  }

  const colSpan = 4;
  const htmlRows = rows.map((r) => {
    if (r.type === 'collapse') {
      return `<tr class="diff-collapsed"><td colspan="${colSpan}" class="mono">… ${r.collapsedCount} unchanged lines …</td></tr>`;
    }
    if (mode === 'split') {
      const oCls = r.oldClass ? ` ${r.oldClass}` : '';
      const nCls = r.newClass ? ` ${r.newClass}` : '';
      return (
        `<tr>` +
        `<td class="diff-gutter mono${oCls}">${r.oldLn}</td>` +
        `<td class="diff-code mono${oCls}">${r.oldHtml ?? ''}</td>` +
        `<td class="diff-gutter mono${nCls}">${r.newLn}</td>` +
        `<td class="diff-code mono${nCls}">${r.newHtml ?? ''}</td>` +
        `</tr>`
      );
    }
    const rowCls = r.prefix === '+' ? ' diff-add' : r.prefix === '-' ? ' diff-del' : '';
    const content = r.prefix === '+' ? (r.newHtml ?? '') : (r.oldHtml ?? '');
    return (
      `<tr class="${rowCls.trim()}">` +
      `<td class="diff-gutter mono">${r.oldLn}</td>` +
      `<td class="diff-gutter mono">${r.newLn}</td>` +
      `<td class="diff-sign mono">${r.prefix ?? ' '}</td>` +
      `<td class="diff-code mono">${content}</td>` +
      `</tr>`
    );
  });

  if (truncated) {
    htmlRows.push(
      `<tr class="diff-collapsed"><td colspan="${colSpan}" class="mono">… diff truncated at ${maxLines} lines …</td></tr>`
    );
  }

  const tableClass = mode === 'split' ? 'diff-table diff-split' : 'diff-table diff-unified';
  return `<div class="table-wrap lmcp-diff" tabindex="0" role="region" aria-label="Diff comparison"><table class="${tableClass}" aria-label="Diff comparison"><tbody>${htmlRows.join('')}</tbody></table></div>`;
}
