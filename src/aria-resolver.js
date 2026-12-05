// @ts-check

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
