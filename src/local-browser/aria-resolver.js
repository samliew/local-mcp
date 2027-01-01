// @ts-check
import crypto from 'node:crypto';
import { LRUCache } from 'lru-cache';

/** Error code emitted when a mutating call targets a detached, evicted, or replaced element ref. */
export const STALE_ELEMENT_REF = 'STALE_ELEMENT_REF';

/** Standard remediation hint appended to `STALE_ELEMENT_REF` errors. */
export const STALE_ELEMENT_REMEDIATION_HINT =
  'Take a fresh browser_snapshot to obtain current element refs before retrying this action.';

/** Mutating Playwright MCP tools whose element refs must be verified before dispatch. */
export const MUTATING_REF_TOOLS = new Set([
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'click',
  'type',
  'fill',
  'fill_form',
  'select_option',
]);

/**
 * @typedef {Object} AriaNode
 * @property {string} ref
 * @property {string} role
 * @property {string} name
 * @property {string} rawLine
 */

/**
 * @typedef {Object} AriaMatchSpec
 * @property {string} [role] - Pipe-separated role alternatives, e.g. "button|link" or "textbox".
 * @property {string} [text] - Pipe-separated text/label alternatives, e.g. "username|email".
 * @property {string} [name] - Alias for `text`.
 * @property {number} [index] - Optional 0-based index when multiple elements match.
 * @property {boolean} [exact] - Require exact case-insensitive label match.
 */

/**
 * @typedef {Object} AriaMatchResult
 * @property {string} ref
 * @property {string} role
 * @property {string} name
 * @property {number} score
 * @property {boolean} ambiguous
 */

/**
 * @typedef {Object} FastPathStep
 * @property {string} tool
 * @property {Record<string, unknown>} arguments
 * @property {AriaMatchSpec} [match]
 * @property {boolean} [optional]
 * @property {number} [waitMs]
 */

const COMPLEX_TASK_RE =
  /\b(?:compare|cheapest|expensive|best|summarize|summary|analyze|extract|list all|find all|if\s+the|unless|except|check whether|verify if|filter|sort|calculate|count|how many|tell me|what is|read the|scrape)\b/i;

/**
 * Parses `@playwright/mcp` ARIA snapshot lines containing `[ref=...]`.
 * Handles lines such as:
 * - `- button "Sign in" [ref=e5]`
 * - `- textbox "Email address" [ref=e12]: foo@bar.com`
 * - `- link "Download latest invoice" [ref=e9] [cursor=pointer]`
 *
 * @param {string} snapshotText
 * @returns {AriaNode[]}
 */
export function parseAriaNodes(snapshotText) {
  /** @type {AriaNode[]} */
  const nodes = [];
  const lines = String(snapshotText ?? '').split(/\r?\n/);

  for (const line of lines) {
    const refMatch = /\[ref=([A-Za-z0-9_-]+)\]/.exec(line);
    if (!refMatch) continue;
    const ref = refMatch[1];

    const roleMatch = /^\s*-\s*([A-Za-z0-9_-]+)/.exec(line);
    const role = roleMatch ? roleMatch[1].toLowerCase() : 'generic';

    // Extract quoted accessible name, or trailing `: value` text if unquoted
    let name = '';
    const quotedMatch = /"((?:\\.|[^"\\])*)"/.exec(line);
    if (quotedMatch) {
      name = quotedMatch[1].replace(/\\"/g, '"').trim();
    } else {
      const afterRef = line.slice(refMatch.index + refMatch[0].length);
      const colonIdx = afterRef.indexOf(':');
      if (colonIdx !== -1) {
        name = afterRef.slice(colonIdx + 1).trim();
      }
    }

    nodes.push({ ref, role, name, rawLine: line.trim() });
  }

  return nodes;
}

/**
 * Looks up an ARIA node by its `ref` ID inside a snapshot (used when recording semantic recipes).
 *
 * @param {string} snapshotText
 * @param {string} ref
 * @returns {AriaNode | null}
 */
export function findNodeByRef(snapshotText, ref) {
  if (!ref) return null;
  const nodes = parseAriaNodes(snapshotText);
  return nodes.find((n) => n.ref === ref) ?? null;
}

/**
 * Splits a pipe-separated matcher pattern (`"username|email"`) into normalized lowercase terms.
 *
 * @param {string | undefined} raw
 * @returns {string[]}
 */
function splitAlternatives(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split('|')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Resolves a semantic {@link AriaMatchSpec} against a Playwright ARIA snapshot in <1ms.
 * Returns the highest-scoring matching element `ref` and an `ambiguous` flag when multiple
 * candidates tie closely and no explicit `index` was provided.
 *
 * @param {string} snapshotText
 * @param {AriaMatchSpec} match
 * @returns {AriaMatchResult | null}
 */
export function resolveAriaMatch(snapshotText, match) {
  if (!match || typeof match !== 'object') return null;
  const nodes = parseAriaNodes(snapshotText);
  if (nodes.length === 0) return null;

  const roleAlts = splitAlternatives(match.role);
  const textAlts = splitAlternatives(match.text ?? match.name);
  const exact = Boolean(match.exact);

  if (roleAlts.length === 0 && textAlts.length === 0) {
    return null;
  }

  /** @type {Array<{ node: AriaNode, score: number }>} */
  const scored = [];

  for (const node of nodes) {
    if (roleAlts.length > 0 && !roleAlts.includes(node.role)) {
      continue;
    }

    let textScore = 0;
    if (textAlts.length === 0) {
      textScore = 0.6;
    } else {
      const lowerName = node.name.toLowerCase();
      const lowerRaw = node.rawLine.toLowerCase();
      for (const alt of textAlts) {
        if (lowerName === alt) {
          textScore = Math.max(textScore, 1.0);
        } else if (!exact) {
          if (lowerName.startsWith(alt) || lowerName.endsWith(alt)) {
            textScore = Math.max(textScore, 0.9);
          } else if (lowerName.includes(alt)) {
            textScore = Math.max(textScore, 0.8);
          } else if (lowerRaw.includes(alt)) {
            textScore = Math.max(textScore, 0.65);
          } else {
            // Check all words in alt appear in name (e.g. "latest invoice" matches "Download Latest Invoice")
            const words = alt.split(/\s+/).filter((w) => w.length >= 2);
            if (words.length > 1 && words.every((w) => lowerName.includes(w))) {
              textScore = Math.max(textScore, 0.78);
            }
          }
        }
      }
    }

    if (textScore <= 0) continue;
    const roleBonus = roleAlts.length > 0 ? 0.1 : 0;
    scored.push({ node, score: textScore + roleBonus });
  }

  if (scored.length === 0) return null;

  scored.sort((a, b) => b.score - a.score);

  if (typeof match.index === 'number' && Number.isInteger(match.index) && match.index >= 0) {
    const picked = scored[match.index];
    if (!picked) return null;
    return {
      ref: picked.node.ref,
      role: picked.node.role,
      name: picked.node.name,
      score: picked.score,
      ambiguous: false,
    };
  }

  const best = scored[0];
  const second = scored[1];
  const ambiguous = Boolean(second && Math.abs(best.score - second.score) < 0.08);

  return {
    ref: best.node.ref,
    role: best.node.role,
    name: best.node.name,
    score: best.score,
    ambiguous,
  };
}

/**
 * Strips surrounding quotes from a captured argument value.
 *
 * @param {string} raw
 * @returns {string}
 */
function unquote(raw) {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

/**
 * Deterministic zero-LLM fast-path compiler for simple, unambiguous plain-language browser tasks
 * (e.g. "Login with username {{username}} and password {{password}}, then download the latest invoice from the payments page").
 *
 * Returns `null` immediately if the task contains complex reasoning, comparisons, conditionals,
 * or any unrecognized clause so complex tasks escalate straight to the local/cloud LLM.
 *
 * @param {string} taskText
 * @param {string | null} [startUrl]
 * @returns {{ steps: FastPathStep[] } | null}
 */
export function compileFastPathPlan(taskText, startUrl = null) {
  const trimmed = String(taskText ?? '').trim();
  if (!trimmed || trimmed.length > 500 || COMPLEX_TASK_RE.test(trimmed)) {
    return null;
  }

  /** @type {FastPathStep[]} */
  const steps = [];
  if (startUrl) {
    steps.push({ tool: 'browser_navigate', arguments: { url: startUrl } });
  }

  // Split sequential clauses on ", then ", " then ", " and then ", "; "
  const clauses = trimmed
    .replace(/\.+$/, '')
    .split(/(?:,\s*then\s+|\s+and\s+then\s+|\s+then\s+|;\s*)/i)
    .map((c) => c.trim())
    .filter(Boolean);

  if (clauses.length === 0 || clauses.length > 8) {
    return null;
  }

  for (const clause of clauses) {
    // 1. Navigate / go to / open URL
    const navMatch = /^(?:go to|navigate to|open|visit)\s+(https?:\/\/\S+)$/i.exec(clause);
    if (navMatch) {
      steps.push({ tool: 'browser_navigate', arguments: { url: navMatch[1] } });
      continue;
    }

    // 2. Login / sign in with username X and password Y
    const loginMatch =
      /^(?:log\s*in|sign\s*in)\s+(?:with\s+)?(?:user(?:name)?|email)\s+([^\s,]+)\s+and\s+pass(?:word)?\s+([^\s,]+)$/i.exec(
        clause
      );
    if (loginMatch) {
      const userVal = unquote(loginMatch[1]);
      const passVal = unquote(loginMatch[2]);
      steps.push({
        tool: 'browser_type',
        match: { role: 'textbox', text: 'username|email|user|login' },
        arguments: { text: userVal },
        waitMs: 1500,
      });
      steps.push({
        tool: 'browser_type',
        match: { role: 'textbox', text: 'password|passcode' },
        arguments: { text: passVal, submit: true },
        waitMs: 1000,
      });
      steps.push({
        tool: 'browser_click',
        match: { role: 'button|link', text: 'log in|login|sign in|submit|continue' },
        arguments: {},
        optional: true,
        waitMs: 800,
      });
      continue;
    }

    // 3. Type/enter VALUE into FIELD
    const typeIntoMatch =
      /^(?:type|enter|input)\s+(.+?)\s+(?:into|in)\s+(?:the\s+)?(.+?)(?:\s+(?:field|box|input))?$/i.exec(clause);
    if (typeIntoMatch) {
      steps.push({
        tool: 'browser_type',
        match: { role: 'textbox|searchbox|combobox', text: unquote(typeIntoMatch[2]) },
        arguments: { text: unquote(typeIntoMatch[1]) },
        waitMs: 1500,
      });
      continue;
    }

    // 4. Fill FIELD with VALUE
    const fillWithMatch = /^fill\s+(?:in\s+)?(?:the\s+)?(.+?)\s+(?:field\s+)?with\s+(.+)$/i.exec(clause);
    if (fillWithMatch) {
      steps.push({
        tool: 'browser_type',
        match: { role: 'textbox|searchbox|combobox', text: unquote(fillWithMatch[1]) },
        arguments: { text: unquote(fillWithMatch[2]) },
        waitMs: 1500,
      });
      continue;
    }

    // 5. Download TARGET from the PAGE page
    const downloadFromMatch =
      /^download\s+(?:the\s+)?(.+?)\s+from\s+(?:the\s+)?(.+?)(?:\s+(?:page|tab|section))?$/i.exec(clause);
    if (downloadFromMatch) {
      const targetText = unquote(downloadFromMatch[1]);
      const pageText = unquote(downloadFromMatch[2]);
      steps.push({
        tool: 'browser_click',
        match: { role: 'link|button|tab|menuitem', text: pageText },
        arguments: {},
        waitMs: 2000,
      });
      steps.push({
        tool: 'browser_click',
        match: { role: 'link|button', text: `download ${targetText}|${targetText}|download` },
        arguments: {},
        waitMs: 2000,
      });
      continue;
    }

    // 6. Download TARGET
    const downloadMatch = /^download\s+(?:the\s+)?(.+)$/i.exec(clause);
    if (downloadMatch) {
      const targetText = unquote(downloadMatch[1]);
      steps.push({
        tool: 'browser_click',
        match: { role: 'link|button', text: `download ${targetText}|${targetText}|download` },
        arguments: {},
        waitMs: 1500,
      });
      continue;
    }

    // 7. Click / press / open TARGET
    const clickMatch =
      /^(?:click|press|tap|select|open)\s+(?:on\s+)?(?:the\s+)?(.+?)(?:\s+(?:button|link|tab|menu))?$/i.exec(clause);
    if (clickMatch) {
      steps.push({
        tool: 'browser_click',
        match: { role: 'button|link|tab|menuitem|checkbox|radio', text: unquote(clickMatch[1]) },
        arguments: {},
        waitMs: 1500,
      });
      continue;
    }

    // 8. Wait N seconds / Wait for TEXT
    const waitSecMatch = /^wait\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)$/i.exec(clause);
    if (waitSecMatch) {
      steps.push({ tool: 'browser_wait_for', arguments: { time: Math.min(15, Number(waitSecMatch[1])) } });
      continue;
    }
    const waitTextMatch = /^wait\s+for\s+(.+)$/i.exec(clause);
    if (waitTextMatch) {
      steps.push({ tool: 'browser_wait_for', arguments: { text: unquote(waitTextMatch[1]) } });
      continue;
    }

    // Unrecognized or complex clause -> bail out cleanly so LLM handles it
    return null;
  }

  return steps.length > 0 ? { steps } : null;
}

/**
 * @typedef {Object} ElementRefEntry
 * @property {number} elementId - Monotonically increasing session-scoped ID (never reused).
 * @property {string} rawRef - Underlying Playwright ARIA ref (e.g. `e5`).
 * @property {string} fingerprint - Deterministic SHA-256 fingerprint of `(frameUrl, role, name)`.
 * @property {string} role
 * @property {string} name
 * @property {string} frameUrl
 * @property {number} generation - Snapshot generation in which this binding was last observed.
 * @property {boolean} stale - True once detached or replaced by a different DOM node.
 */

/**
 * @typedef {Object} RefVerificationResult
 * @property {true} ok
 * @property {ElementRefEntry | null} entry
 */

/**
 * @typedef {Object} RefVerificationError
 * @property {false} ok
 * @property {typeof STALE_ELEMENT_REF} code
 * @property {string} reason
 * @property {string} remediation_hint
 * @property {string} ref
 * @property {string} [updated_diff]
 */

/**
 * Computes a deterministic 16-hex-char fingerprint binding an element ref to its
 * frame URL, ARIA role, and accessible name.
 *
 * @param {Pick<AriaNode, 'role' | 'name'>} node
 * @param {string} [frameUrl]
 * @returns {string}
 */
export function computeElementFingerprint(node, frameUrl = '') {
  const payload = `${String(frameUrl || '').trim()}|${String(node.role || '').toLowerCase()}|${String(node.name || '').trim()}`;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Parses a monotonic element ID formatted as `el-<N>` (or numeric `<N>`).
 * Returns `null` for standard Playwright refs like `e12`.
 *
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseMonotonicElementId(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const m = /^el-(\d+)$/i.exec(raw.trim());
    if (m) {
      const n = Number.parseInt(m[1], 10);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    }
  }
  return null;
}

/**
 * Per-session monotonic, non-reusable element ref registry backed by `LRUCache`.
 * - `nextElementId` starts at `1` and never resets within a session/tab.
 * - Detached or replaced DOM nodes mark their prior `elementId` stale instead of
 *   silently rebinding it to a newly mounted element.
 * - Mutating calls (`click`, `type`, `fill_form`, `select_option`) can verify refs
 *   before dispatch and fail with `STALE_ELEMENT_REF` when stale/evicted/mismatched.
 */
export class SessionElementRefRegistry {
  /**
   * @param {{ maxEntries?: number }} [options]
   */
  constructor(options = {}) {
    const maxEntries =
      typeof options.maxEntries === 'number' && Number.isInteger(options.maxEntries) && options.maxEntries > 0
        ? options.maxEntries
        : 1000;
    this.nextElementId = 1;
    this.generation = 0;
    /** @type {LRUCache<number, ElementRefEntry>} */
    this._byId = new LRUCache({ max: maxEntries });
    /** @type {LRUCache<string, number>} */
    this._activeByRawRef = new LRUCache({ max: maxEntries });
    /** @type {Map<string, ElementRefEntry>} */
    this._latestByRawRef = new Map();
  }

  /**
   * Registers all ARIA nodes from a freshly captured snapshot, advancing `generation`.
   * Matching `(frameUrl, rawRef, fingerprint)` entries retain their monotonic `elementId`;
   * changed or newly mounted nodes receive a brand-new monotonic `elementId` while the
   * previous binding is permanently marked `stale`.
   *
   * @param {string} snapshotText
   * @param {string} [frameUrl]
   * @returns {ElementRefEntry[]}
   */
  registerSnapshot(snapshotText, frameUrl = '') {
    const nodes = parseAriaNodes(snapshotText);
    const normalizedFrame = String(frameUrl || '').trim();
    this.generation += 1;
    const gen = this.generation;
    /** @type {Set<string>} */
    const seenRawRefs = new Set();
    /** @type {ElementRefEntry[]} */
    const registered = [];

    for (const node of nodes) {
      const fingerprint = computeElementFingerprint(node, normalizedFrame);
      const rawKey = `${normalizedFrame}|${node.ref}`;
      seenRawRefs.add(node.ref);

      const prevId = this._activeByRawRef.get(rawKey);
      const prevEntry = prevId !== undefined ? this._byId.get(prevId) : undefined;
      if (prevEntry && !prevEntry.stale && prevEntry.fingerprint === fingerprint) {
        prevEntry.generation = gen;
        this._byId.set(prevEntry.elementId, prevEntry);
        this._activeByRawRef.set(rawKey, prevEntry.elementId);
        this._latestByRawRef.set(node.ref, prevEntry);
        registered.push(prevEntry);
        continue;
      }

      // Old node under this raw ref was replaced: mark previous monotonic ID permanently stale.
      if (prevEntry) {
        prevEntry.stale = true;
      }

      const elementId = this.nextElementId++;
      /** @type {ElementRefEntry} */
      const entry = {
        elementId,
        rawRef: node.ref,
        fingerprint,
        role: node.role,
        name: node.name,
        frameUrl: normalizedFrame,
        generation: gen,
        stale: false,
      };
      this._byId.set(elementId, entry);
      this._activeByRawRef.set(rawKey, elementId);
      this._latestByRawRef.set(node.ref, entry);
      registered.push(entry);
    }

    // Mark nodes absent from the latest snapshot as detached/stale.
    for (const [rawRef, entry] of this._latestByRawRef.entries()) {
      if (!seenRawRefs.has(rawRef)) {
        entry.stale = true;
        this._latestByRawRef.delete(rawRef);
      }
    }

    return registered;
  }

  /**
   * Looks up a registered entry by its monotonic `elementId` (or `el-<N>` string).
   *
   * @param {number | string} elementIdOrTag
   * @returns {ElementRefEntry | null}
   */
  getById(elementIdOrTag) {
    const id = parseMonotonicElementId(elementIdOrTag);
    if (id === null) return null;
    return this._byId.get(id) ?? null;
  }

  /**
   * Verifies a ref for a mutating tool call against the latest snapshot binding.
   * Accepts either a monotonic `el-<N>` / numeric ID or a raw Playwright ref (e.g. `e5`),
   * optionally constrained by `expectedFingerprint` and/or `expectedGeneration`.
   *
   * @param {string | number} ref
   * @param {{ expectedFingerprint?: string, expectedGeneration?: number }} [constraints]
   * @returns {RefVerificationResult | RefVerificationError}
   */
  verifyRef(ref, constraints = {}) {
    if (this.generation === 0) {
      return { ok: true, entry: null };
    }
    const refStr = String(ref ?? '').trim();
    if (!refStr) {
      return { ok: true, entry: null };
    }

    const monoId = parseMonotonicElementId(ref);
    const buildUpdatedDiff = () => {
      const active = [...this._latestByRawRef.values()]
        .filter((e) => !e.stale)
        .slice(0, 12)
        .map((e) => `- ${e.role}${e.name ? ` "${e.name}"` : ''} [ref=el-${e.elementId}]`);
      return active.length > 0 ? active.join('\n') : '(no active interactive elements in latest snapshot)';
    };
    if (monoId !== null) {
      const entry = this._byId.get(monoId);
      if (!entry) {
        return {
          ok: false,
          code: STALE_ELEMENT_REF,
          ref: refStr,
          reason: `Element ref "${refStr}" is unknown or evicted from the session registry.`,
          remediation_hint: STALE_ELEMENT_REMEDIATION_HINT,
          updated_diff: buildUpdatedDiff(),
        };
      }
      const latest = this._latestByRawRef.get(entry.rawRef);
      if (entry.stale || !latest || latest.elementId !== entry.elementId || latest.fingerprint !== entry.fingerprint) {
        return {
          ok: false,
          code: STALE_ELEMENT_REF,
          ref: refStr,
          reason: `Element ref "${refStr}" (${entry.role} "${entry.name}") is detached or replaced by a newer DOM node.`,
          remediation_hint: STALE_ELEMENT_REMEDIATION_HINT,
          updated_diff: buildUpdatedDiff(),
        };
      }
      if (constraints.expectedFingerprint && entry.fingerprint !== constraints.expectedFingerprint) {
        return {
          ok: false,
          code: STALE_ELEMENT_REF,
          ref: refStr,
          reason: `Element ref "${refStr}" fingerprint mismatch (DOM element changed).`,
          remediation_hint: STALE_ELEMENT_REMEDIATION_HINT,
          updated_diff: buildUpdatedDiff(),
        };
      }
      if (typeof constraints.expectedGeneration === 'number' && entry.generation < constraints.expectedGeneration) {
        return {
          ok: false,
          code: STALE_ELEMENT_REF,
          ref: refStr,
          reason: `Element ref "${refStr}" generation ${entry.generation} predates expected generation ${constraints.expectedGeneration}.`,
          remediation_hint: STALE_ELEMENT_REMEDIATION_HINT,
          updated_diff: buildUpdatedDiff(),
        };
      }
      return { ok: true, entry };
    }

    // Raw Playwright ref (e.g. `e5`)
    const latest = this._latestByRawRef.get(refStr);
    if (!latest || latest.stale) {
      return {
        ok: false,
        code: STALE_ELEMENT_REF,
        ref: refStr,
        reason: `Element ref "${refStr}" is no longer present in the latest page snapshot.`,
        remediation_hint: STALE_ELEMENT_REMEDIATION_HINT,
        updated_diff: buildUpdatedDiff(),
      };
    }
    if (constraints.expectedFingerprint && latest.fingerprint !== constraints.expectedFingerprint) {
      return {
        ok: false,
        code: STALE_ELEMENT_REF,
        ref: refStr,
        reason: `Element ref "${refStr}" now points to a different element (${latest.role} "${latest.name}").`,
        remediation_hint: STALE_ELEMENT_REMEDIATION_HINT,
        updated_diff: buildUpdatedDiff(),
      };
    }
    if (typeof constraints.expectedGeneration === 'number' && latest.generation !== constraints.expectedGeneration) {
      return {
        ok: false,
        code: STALE_ELEMENT_REF,
        ref: refStr,
        reason: `Element ref "${refStr}" generation mismatch (expected ${constraints.expectedGeneration}, current ${latest.generation}).`,
        remediation_hint: STALE_ELEMENT_REMEDIATION_HINT,
        updated_diff: buildUpdatedDiff(),
      };
    }
    return { ok: true, entry: latest };
  }

  /**
   * Verifies every ref referenced by a mutating tool call (`browser_click`, `browser_type`,
   * `browser_fill_form`, `browser_select_option`).
   *
   * @param {string} toolName
   * @param {Record<string, unknown> | null | undefined} args
   * @returns {RefVerificationResult | RefVerificationError}
   */
  verifyToolCall(toolName, args) {
    if (this.generation === 0 || !args || typeof args !== 'object') {
      return { ok: true, entry: null };
    }
    const lower = String(toolName || '')
      .trim()
      .toLowerCase();
    if (!MUTATING_REF_TOOLS.has(lower)) {
      return { ok: true, entry: null };
    }

    /** @type {Array<{ ref: string | number, expectedFingerprint?: string, expectedGeneration?: number }>} */
    const checks = [];
    const topRef = args.elementId ?? args.ref;
    if (typeof topRef === 'string' || typeof topRef === 'number') {
      checks.push({
        ref: topRef,
        expectedFingerprint: typeof args.expectedFingerprint === 'string' ? args.expectedFingerprint : undefined,
        expectedGeneration: typeof args.expectedGeneration === 'number' ? args.expectedGeneration : undefined,
      });
    }
    if (Array.isArray(args.fields)) {
      for (const field of args.fields) {
        if (!field || typeof field !== 'object' || Array.isArray(field)) continue;
        const rec = /** @type {Record<string, unknown>} */ (field);
        const fRef = rec.elementId ?? rec.ref;
        if (typeof fRef === 'string' || typeof fRef === 'number') {
          checks.push({
            ref: fRef,
            expectedFingerprint: typeof rec.expectedFingerprint === 'string' ? rec.expectedFingerprint : undefined,
            expectedGeneration: typeof rec.expectedGeneration === 'number' ? rec.expectedGeneration : undefined,
          });
        }
      }
    }

    /** @type {ElementRefEntry | null} */
    let lastEntry = null;
    for (const check of checks) {
      const verdict = this.verifyRef(check.ref, {
        expectedFingerprint: check.expectedFingerprint,
        expectedGeneration: check.expectedGeneration,
      });
      if (!verdict.ok) return verdict;
      lastEntry = verdict.entry;
    }
    return { ok: true, entry: lastEntry };
  }

  /**
   * Translates monotonic `el-<N>` references inside mutating tool arguments back to
   * Playwright's underlying raw ref (e.g. `e5`) in-place before upstream forwarding.
   *
   * @param {string} toolName
   * @param {Record<string, unknown> | null | undefined} args
   * @returns {boolean} True if any argument was translated.
   */
  translateToolCallRefs(toolName, args) {
    if (!args || typeof args !== 'object') return false;
    const lower = String(toolName || '')
      .trim()
      .toLowerCase();
    if (!MUTATING_REF_TOOLS.has(lower)) return false;
    let changed = false;
    const translateOne = (/** @type {unknown} */ val) => {
      if (typeof val !== 'string' && typeof val !== 'number') return null;
      const monoId = parseMonotonicElementId(val);
      if (monoId === null) return null;
      const entry = this._byId.get(monoId);
      if (!entry || entry.stale) return null;
      return entry.rawRef;
    };
    const topRef = args.elementId ?? args.ref;
    const mappedTop = translateOne(topRef);
    if (mappedTop) {
      args.ref = mappedTop;
      if (Object.prototype.hasOwnProperty.call(args, 'elementId')) delete args.elementId;
      changed = true;
    }
    if (Array.isArray(args.fields)) {
      for (const field of args.fields) {
        if (!field || typeof field !== 'object' || Array.isArray(field)) continue;
        const rec = /** @type {Record<string, unknown>} */ (field);
        const mapped = translateOne(rec.elementId ?? rec.ref);
        if (mapped) {
          rec.ref = mapped;
          if (Object.prototype.hasOwnProperty.call(rec, 'elementId')) delete rec.elementId;
          changed = true;
        }
      }
    }
    return changed;
  }
}

/**
 * Rewrites raw Playwright `[ref=eN]` tags in snapshot text to monotonic `[ref=el-M]` tags
 * using the entries returned by {@link SessionElementRefRegistry#registerSnapshot}.
 *
 * @param {string} snapshotText
 * @param {ElementRefEntry[]} entries
 * @returns {string}
 */
export function rewriteSnapshotWithMonotonicRefs(snapshotText, entries) {
  if (!snapshotText || !Array.isArray(entries) || entries.length === 0) return snapshotText;
  /** @type {Map<string, number>} */
  const rawToMono = new Map();
  for (const e of entries) {
    rawToMono.set(e.rawRef, e.elementId);
  }
  return snapshotText.replace(/\[ref=([A-Za-z0-9_-]+)\]/g, (full, rawRef) => {
    const id = rawToMono.get(rawRef);
    return id !== undefined ? `[ref=el-${id}]` : full;
  });
}
