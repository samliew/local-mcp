// @ts-check
/**
 * Shared typo-tolerant fuzzy search powered by `@leeoniya/ufuzzy`.
 * Used by both `UnifiedMcpGateway` (`tools_search`) and the Dashboard Command Palette.
 */
import uFuzzy from '@leeoniya/ufuzzy';

const defaultUf = new uFuzzy({
  intraMode: 1,
  intraIns: 1,
  intraSub: 1,
  intraTrn: 1,
  intraDel: 1,
  interSplit: "[^a-zA-Z0-9']+",
});

/**
 * Ranks items against `query` using `@leeoniya/ufuzzy` with exact/prefix boost.
 *
 * @template T
 * @param {string} query
 * @param {T[]} items
 * @param {(item: T) => string} getText
 * @param {{ limit?: number, getPrimary?: (item: T) => string }} [opts]
 * @returns {Array<{ item: T, score: number, ranges: number[] | null }>}
 */
export function fuzzySearchItems(query, items, getText, opts = {}) {
  const q = String(query ?? '').trim();
  const limit = opts.limit ?? items.length;
  if (!q) {
    return items.slice(0, limit).map((item) => ({ item, score: 0, ranges: null }));
  }
  if (items.length === 0) return [];

  const haystack = items.map((item) => String(getText(item) ?? '').replace(/[_/-]/g, ' '));
  const qLower = q.toLowerCase();

  /** @type {Map<number, { score: number, ranges: number[] | null }>} */
  const matched = new Map();

  // 1. Primary uFuzzy search (handles typos, multi-token, and out-of-order words)
  try {
    const [idxs, info, order] = defaultUf.search(haystack, q, 1, 1e3);
    if (idxs && idxs.length > 0) {
      if (info && order && order.length > 0) {
        const total = order.length;
        for (let rank = 0; rank < total; rank += 1) {
          const infoIdx = order[rank];
          const itemIdx = info.idx[infoIdx];
          const ranges = info.ranges?.[infoIdx] ?? null;
          matched.set(itemIdx, {
            score: 500 + (total - rank),
            ranges: Array.isArray(ranges) ? ranges : null,
          });
        }
      } else {
        for (let i = 0; i < idxs.length; i += 1) {
          matched.set(idxs[i], { score: 450 - i, ranges: null });
        }
      }
    }
  } catch {
    // Fall back to substring matching if query contains unusual characters
  }

  // 2. Exact / prefix / substring boost (and fallback when uFuzzy returns empty on symbols)
  for (let i = 0; i < items.length; i += 1) {
    const primary = String(opts.getPrimary ? opts.getPrimary(items[i]) : haystack[i]).toLowerCase();
    const full = haystack[i].toLowerCase();
    let boost = 0;
    if (primary === qLower) boost = 1000;
    else if (primary.startsWith(qLower)) boost = 800;
    else if (primary.includes(qLower)) boost = 600;
    else if (full.includes(qLower)) boost = 300;

    if (boost > 0) {
      const existing = matched.get(i);
      if (existing) {
        existing.score += boost;
      } else {
        const idx = primary.indexOf(qLower);
        matched.set(i, {
          score: boost,
          ranges: idx !== -1 ? [idx, idx + qLower.length] : null,
        });
      }
    }
  }

  const ranked = [...matched.entries()]
    .map(([idx, meta]) => ({ item: items[idx], score: meta.score, ranges: meta.ranges }))
    .sort((a, b) => b.score - a.score);

  return ranked.slice(0, limit);
}

/**
 * Safely highlights `[start, end, ...]` character ranges in `text` using `<mark class="fuzzy-hl">`.
 * Always passes non-markup slices through `escapeHtml`.
 *
 * @param {string} text
 * @param {number[] | null | undefined} ranges
 * @param {(s: string) => string} escapeHtml
 * @returns {string}
 */
export function highlightRangesHtml(text, ranges, escapeHtml) {
  const str = String(text ?? '');
  if (!Array.isArray(ranges) || ranges.length < 2) {
    return escapeHtml(str);
  }
  let out = '';
  let cursor = 0;
  for (let i = 0; i + 1 < ranges.length; i += 2) {
    const start = Math.max(cursor, Math.min(str.length, ranges[i]));
    const end = Math.max(start, Math.min(str.length, ranges[i + 1]));
    if (start > cursor) {
      out += escapeHtml(str.slice(cursor, start));
    }
    if (end > start) {
      out += `<mark class="fuzzy-hl">${escapeHtml(str.slice(start, end))}</mark>`;
    }
    cursor = end;
  }
  if (cursor < str.length) {
    out += escapeHtml(str.slice(cursor));
  }
  return out;
}
