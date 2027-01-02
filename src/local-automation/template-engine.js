// @ts-check
/**
 * Safe template interpolation and predicate evaluator for `Local Automation`.
 *
 * Security invariants:
 * - Zero `eval` or `Function` execution.
 * - Strict own-property traversal only (`Object.prototype.hasOwnProperty.call`).
 * - Blocks `__proto__`, `prototype`, and `constructor` segments unconditionally.
 */

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const MUSTACHE_EXACT_RE = /^\{\{([^{}]+)\}\}$/;
const MUSTACHE_GLOBAL_RE = /\{\{([^{}]+)\}\}/g;
const STEP_REF_RE = /\{\{\s*steps(?:\.[a-zA-Z0-9_-]+|\[["'][a-zA-Z0-9_-]+["']\])/;
const PREDICATE_STEP_REF_RE = /\bsteps(?:\.[a-zA-Z0-9_-]+|\[["'][a-zA-Z0-9_-]+["']\])/;
const STEP_REF_EXTRACT_RE = /\bsteps(?:\.([a-zA-Z0-9_-]+)|\[["']([a-zA-Z0-9_-]+)["']\])/g;

/**
 * Splits a dotted/bracketed path expression (e.g. `steps.fetch.output.items[0].name`)
 * into validated segments.
 *
 * @param {string} expr
 * @returns {string[]}
 */
export function parsePathExpression(expr) {
  const raw = String(expr ?? '').trim();
  if (!raw) return [];
  const normalized = raw.replace(/\[["']([a-zA-Z0-9_-]+)["']\]/g, '.$1').replace(/\[(\d+)\]/g, '.$1');
  const parts = normalized.split('.').filter((s) => s.length > 0);
  for (const seg of parts) {
    if (FORBIDDEN_SEGMENTS.has(seg)) {
      throw new Error(`Forbidden prototype property access in expression: "${seg}"`);
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(seg)) {
      throw new Error(`Invalid path segment "${seg}" in expression "${expr}".`);
    }
  }
  return parts;
}

/**
 * Resolves a dotted/indexed path strictly on own properties of `context`.
 *
 * @param {Record<string, unknown>} context
 * @param {string} expr
 * @returns {unknown}
 */
export function resolvePath(context, expr) {
  const parts = parsePathExpression(expr);
  if (parts.length === 0) return undefined;
  /** @type {unknown} */
  let cur = context;
  for (const seg of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return undefined;
    }
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return undefined;
      const idx = Number(seg);
      if (idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) {
        return undefined;
      }
      cur = /** @type {Record<string, unknown>} */ (cur)[seg];
    }
  }
  return cur;
}

/**
 * Deeply interpolates `{{ expr }}` placeholders in strings, arrays, and objects.
 * When a string is *solely* `{{ expr }}`, its native resolved type (number, boolean, object, array)
 * is preserved; otherwise embedded placeholders are stringified.
 *
 * @param {unknown} value
 * @param {Record<string, unknown>} context
 * @param {number} [depth]
 * @returns {unknown}
 */
export function interpolateValue(value, context, depth = 0) {
  if (depth > 16) {
    throw new Error('Template interpolation exceeded maximum nesting depth.');
  }
  if (typeof value === 'string') {
    const exact = value.match(MUSTACHE_EXACT_RE);
    if (exact) {
      const resolved = resolvePath(context, exact[1].trim());
      return resolved === undefined ? '' : resolved;
    }
    return value.replace(MUSTACHE_GLOBAL_RE, (_m, expr) => {
      const resolved = resolvePath(context, String(expr).trim());
      if (resolved === undefined || resolved === null) return '';
      if (typeof resolved === 'object') return JSON.stringify(resolved);
      return String(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateValue(item, context, depth + 1));
  }
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_SEGMENTS.has(k)) continue;
      out[k] = interpolateValue(v, context, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Returns true if any string inside `value` references `{{ steps.* }}` or `{{ steps["*"] }}` dynamic outputs.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function hasDynamicStepReference(value) {
  if (typeof value === 'string') {
    return STEP_REF_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasDynamicStepReference(item));
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some((v) => hasDynamicStepReference(v));
  }
  return false;
}

/**
 * Returns true if a raw predicate expression (without `{{ }}`) references `steps.<id>` or `steps["<id>"]`.
 *
 * @param {unknown} expr
 * @returns {boolean}
 */
export function hasDynamicPredicateStepReference(expr) {
  if (typeof expr !== 'string') return false;
  return PREDICATE_STEP_REF_RE.test(expr);
}

/**
 * Collects all referenced step IDs from dot or bracket `steps` expressions across unescaped string leaves.
 *
 * @param {unknown} value
 * @param {Set<string>} [out]
 * @returns {Set<string>}
 */
export function collectStepReferences(value, out = new Set()) {
  if (typeof value === 'string') {
    STEP_REF_EXTRACT_RE.lastIndex = 0;
    let match;
    while ((match = STEP_REF_EXTRACT_RE.exec(value)) !== null) {
      const refId = match[1] || match[2];
      if (refId) out.add(refId);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStepReferences(item, out);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) {
      collectStepReferences(v, out);
    }
  }
  return out;
}

/**
 * Parses a literal token or resolves a context path inside a predicate.
 *
 * @param {string} raw
 * @param {Record<string, unknown>} context
 * @returns {unknown}
 */
function evalAtom(raw, context) {
  const token = raw.trim();
  if (token.startsWith('!')) {
    return !evalAtom(token.slice(1), context);
  }
  if (token === 'true') return true;
  if (token === 'false') return false;
  if (token === 'null') return null;
  if (token === 'undefined') return undefined;
  if (/^-?\d+(\.\d+)?$/.test(token)) return Number(token);
  if (
    (token.startsWith("'") && token.endsWith("'") && token.length >= 2) ||
    (token.startsWith('"') && token.endsWith('"') && token.length >= 2)
  ) {
    return token.slice(1, -1).replace(/\\([\\'"nrt])/g, (_m, ch) => {
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      if (ch === 't') return '\t';
      return ch;
    });
  }
  return resolvePath(context, token);
}

/**
 * Evaluates a single comparison or unary `!` clause (no `&&`/`||`).
 *
 * @param {string} clause
 * @param {Record<string, unknown>} context
 * @returns {boolean}
 */
/**
 * Finds the first index of `op` outside single- or double-quoted string literals.
 *
 * @param {string} str
 * @param {string} op
 * @returns {number}
 */
function indexOfUnquoted(str, op) {
  let quote = '';
  for (let i = 0; i <= str.length - op.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (str.startsWith(op, i)) return i;
  }
  return -1;
}

/**
 * Splits `str` on `sep` only outside single- or double-quoted string literals.
 *
 * @param {string} str
 * @param {string} sep
 * @returns {string[]}
 */
function splitUnquoted(str, sep) {
  /** @type {string[]} */
  const parts = [];
  let quote = '';
  let start = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (str.startsWith(sep, i)) {
      parts.push(str.slice(start, i));
      i += sep.length - 1;
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

/**
 * @param {string} clause
 * @param {Record<string, unknown>} context
 * @returns {boolean}
 */
function evalClause(clause, context) {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  for (const op of ['!==', '===', '!=', '==']) {
    const idx = indexOfUnquoted(trimmed, op);
    if (idx !== -1) {
      const left = evalAtom(trimmed.slice(0, idx), context);
      const right = evalAtom(trimmed.slice(idx + op.length), context);
      return op === '!=' || op === '!==' ? left !== right : left === right;
    }
  }
  for (const op of ['>=', '<=', '>', '<']) {
    const idx = indexOfUnquoted(trimmed, op);
    if (idx !== -1) {
      const rawLeft = evalAtom(trimmed.slice(0, idx), context);
      const rawRight = evalAtom(trimmed.slice(idx + op.length), context);
      if (rawLeft === null || rawLeft === undefined || rawRight === null || rawRight === undefined) {
        return false;
      }
      const left = Number(rawLeft);
      const right = Number(rawRight);
      if (Number.isNaN(left) || Number.isNaN(right)) return false;
      if (op === '>=') return left >= right;
      if (op === '<=') return left <= right;
      if (op === '>') return left > right;
      return left < right;
    }
  }
  if (trimmed.startsWith('!')) {
    let rest = trimmed;
    let invert = false;
    while (rest.startsWith('!')) {
      invert = !invert;
      rest = rest.slice(1).trim();
    }
    const base = evalClause(rest, context);
    return invert ? !base : base;
  }
  return Boolean(evalAtom(trimmed, context));
}

/**
 * Evaluates a safe boolean `when` predicate supporting `||`, `&&`, `!`, `==`, `===`, `!=`, and `!==`.
 *
 * @param {string | undefined | null} predicate
 * @param {Record<string, unknown>} context
 * @returns {boolean}
 */
export function evaluatePredicate(predicate, context) {
  if (predicate === undefined || predicate === null || String(predicate).trim() === '') {
    return true;
  }
  const expr = String(predicate).trim();
  const orBranches = splitUnquoted(expr, '||');
  for (const orBranch of orBranches) {
    const andClauses = splitUnquoted(orBranch, '&&');
    let branchOk = true;
    for (const clause of andClauses) {
      if (!evalClause(clause, context)) {
        branchOk = false;
        break;
      }
    }
    if (branchOk) return true;
  }
  return false;
}
