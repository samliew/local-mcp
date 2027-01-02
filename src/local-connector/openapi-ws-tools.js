// @ts-check
import { LRUCache } from 'lru-cache';
import { WebSocket as UndiciWebSocket } from 'undici';
import YAML from 'yaml';
import { getPinnedPool, pinnedFetch, validateOutboundUrl } from '../shared/ssrf-guard.js';

/** @type {LRUCache<string, RegExp>} */
const schemaRegexCache = new LRUCache({ max: 128 });

/**
 * Compiles or retrieves a cached RegExp for JSON Schema `pattern` validation.
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
function getCachedSchemaRegex(pattern) {
  let re = schemaRegexCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern);
    schemaRegexCache.set(pattern, re);
  }
  return re;
}

/**
 * Parses an OpenAPI document from JSON or YAML text.
 * Tries JSON first for speed, then falls back to strict YAML parsing with alias cap.
 *
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
function parseOpenApiText(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return /** @type {Record<string, unknown>} */ (parsed);
    }
  } catch {
    // Fall back to YAML parsing below.
  }
  const parsed = YAML.parse(text, { merge: false, maxAliasCount: 50 });
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OpenAPI spec must parse to a JSON or YAML object.');
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

const MAX_OPENAPI_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_OPENAPI_ACTIONS = 100;
export const MAX_ACTION_SCHEMA_BYTES = 16 * 1024; // 16 KiB per action
const MAX_REF_DEPTH = 4;
const MAX_SCHEMA_DEPTH = 8;
const MAX_WS_BYTES = 256 * 1024;
const MAX_WS_TIMEOUT_MS = 60_000;
const ALLOWED_METHODS = new Set(['get', 'head', 'options', 'post', 'put', 'patch', 'delete']);

const COMPACT_SCHEMA_KEYS = [
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'additionalProperties',
  'nullable',
  'format',
  'default',
  'description',
];

/**
 * Checks whether an OpenAPI object contains circular `$ref` loops.
 *
 * @param {Record<string, unknown>} doc
 */
function assertNoRecursiveRefs(doc) {
  /** @type {Map<string, Set<string>>} */
  const graph = new Map();
  const components = doc.components && typeof doc.components === 'object' ? /** @type {any} */ (doc.components) : {};
  const sections = ['schemas', 'parameters', 'requestBodies'];
  const collectRefs = (/** @type {unknown} */ node, /** @type {Set<string>} */ out) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) collectRefs(item, out);
      return;
    }
    const rec = /** @type {Record<string, unknown>} */ (node);
    if (typeof rec.$ref === 'string') {
      for (const sec of sections) {
        const prefix = `#/components/${sec}/`;
        if (rec.$ref.startsWith(prefix)) {
          out.add(`${sec}:${rec.$ref.slice(prefix.length)}`);
          break;
        }
      }
    }
    for (const v of Object.values(rec)) collectRefs(v, out);
  };
  for (const sec of sections) {
    const entries = components[sec] && typeof components[sec] === 'object' ? components[sec] : {};
    for (const [name, obj] of Object.entries(entries)) {
      const refs = new Set();
      collectRefs(obj, refs);
      graph.set(`${sec}:${name}`, refs);
    }
  }
  const visiting = new Set();
  const visited = new Set();
  const dfs = (/** @type {string} */ node) => {
    if (visiting.has(node)) {
      const label = node.replace(/^schemas:/, '');
      throw new Error(`Recursive OpenAPI $ref cycle detected at "${label}".`);
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const next of graph.get(node) ?? []) {
      if (graph.has(next)) dfs(next);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const name of graph.keys()) dfs(name);
}

/**
 * Resolves a local `#/components/...` JSON pointer inside an OpenAPI document.
 *
 * @param {Record<string, unknown>} doc
 * @param {string} ref
 * @returns {unknown}
 */
function resolveLocalRef(doc, ref) {
  if (!ref.startsWith('#/')) return undefined;
  const segments = ref
    .slice(2)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  /** @type {unknown} */
  let cursor = doc;
  for (const seg of segments) {
    if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') return undefined;
    if (!cursor || typeof cursor !== 'object' || !Object.prototype.hasOwnProperty.call(cursor, seg)) {
      return undefined;
    }
    cursor = /** @type {Record<string, unknown>} */ (cursor)[seg];
  }
  return cursor;
}

/**
 * Dereferences local `#/components/schemas/...` refs up to `MAX_REF_DEPTH` and strips
 * non-validation metadata into a compact JSON Schema subset.
 *
 * @param {unknown} node
 * @param {Record<string, unknown>} doc
 * @param {number} [refDepth=0]
 * @param {number} [depth=0]
 * @param {Set<string>} [seenRefs]
 * @returns {Record<string, unknown> | undefined}
 */
function compactSchema(node, doc, refDepth = 0, depth = 0, seenRefs = new Set()) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
  if (depth > MAX_SCHEMA_DEPTH) return undefined;
  const rec = /** @type {Record<string, unknown>} */ (node);

  if (typeof rec.$ref === 'string') {
    if (seenRefs.has(rec.$ref)) {
      throw new Error(`Recursive OpenAPI $ref cycle detected at "${rec.$ref}".`);
    }
    if (refDepth >= MAX_REF_DEPTH) return undefined;
    const target = resolveLocalRef(doc, rec.$ref);
    if (!target || typeof target !== 'object') return undefined;
    const nextSeen = new Set(seenRefs);
    nextSeen.add(rec.$ref);
    return compactSchema(target, doc, refDepth + 1, depth, nextSeen);
  }

  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of COMPACT_SCHEMA_KEYS) {
    if (rec[key] === undefined) continue;
    if (
      key === 'properties' &&
      rec.properties &&
      typeof rec.properties === 'object' &&
      !Array.isArray(rec.properties)
    ) {
      /** @type {Record<string, unknown>} */
      const props = {};
      for (const [pk, pv] of Object.entries(/** @type {Record<string, unknown>} */ (rec.properties))) {
        if (pk === '__proto__' || pk === 'constructor' || pk === 'prototype') continue;
        const compacted = compactSchema(pv, doc, refDepth, depth + 1, seenRefs);
        if (compacted) props[pk] = compacted;
      }
      if (Object.keys(props).length > 0) out.properties = props;
    } else if (key === 'items') {
      const compacted = compactSchema(rec.items, doc, refDepth, depth + 1, seenRefs);
      if (compacted) out.items = compacted;
    } else if (key === 'required' && Array.isArray(rec.required)) {
      const reqList = rec.required.filter((r) => typeof r === 'string').slice(0, 100);
      if (reqList.length > 0) out.required = reqList;
    } else if (key === 'enum' && Array.isArray(rec.enum)) {
      out.enum = rec.enum.slice(0, 100);
    } else if (key === 'additionalProperties') {
      if (typeof rec.additionalProperties === 'boolean') {
        out.additionalProperties = rec.additionalProperties;
      } else if (rec.additionalProperties && typeof rec.additionalProperties === 'object') {
        const compacted = compactSchema(rec.additionalProperties, doc, refDepth, depth + 1, seenRefs);
        if (compacted) out.additionalProperties = compacted;
      }
    } else if (key === 'description' && typeof rec.description === 'string') {
      const desc = rec.description.trim().slice(0, 200);
      if (desc) out.description = desc;
    } else if (key === 'pattern' && typeof rec.pattern === 'string') {
      if (isSafeSchemaRegex(rec.pattern)) {
        out.pattern = rec.pattern;
      }
    } else if (
      typeof rec[key] === 'string' ||
      typeof rec[key] === 'number' ||
      typeof rec[key] === 'boolean' ||
      (key === 'type' && Array.isArray(rec[key]))
    ) {
      out[key] = rec[key];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Checks whether a JSON Schema regex `pattern` is safe to evaluate (ReDoS guard).
 * Rejects patterns > 256 chars, backreferences, lookarounds, and nested quantifiers.
 *
 * @param {string} pattern
 * @returns {boolean}
 */
export function isSafeSchemaRegex(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 256) {
    return false;
  }
  // Reject backreferences (\1 .. \9) and lookarounds ((?=...), (?!...), (?<=...), (?<!...))
  if (/\\[1-9]/.test(pattern) || /\(\?[=!<]/.test(pattern)) {
    return false;
  }
  // Reject adjacent quantifiers (e.g. ++, *+, {2,}+)
  if (/([+*?]|\{\d+,?\d*\})\s*([+*?]|\{\d+,?\d*\})/.test(pattern)) {
    return false;
  }
  // Reject grouped quantifiers or alternation nested inside quantified groups (e.g. (a+)+, (a|a?)+, (a|aa)+, ([a-z]|[a-c])+)
  // and reject runs of >= 3 directly adjacent quantified atoms (e.g. a*a*a*b, .*.*.*x)
  let inClass = false;
  let escaped = false;
  let adjacentQuantified = 0;
  /** @type {Array<{ hasQuantifier: boolean, hasAlternation: boolean, prevAdjacent: number }>} */
  const groupStack = [];
  const isQuantStart = (/** @type {string | undefined} */ c) => c === '+' || c === '*' || c === '?' || c === '{';
  const skipBraceQuant = (/** @type {number} */ startIdx) => {
    const closeIdx = pattern.indexOf('}', startIdx);
    return closeIdx === -1 ? startIdx : closeIdx;
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      const next = pattern[i + 1];
      if (isQuantStart(next)) {
        adjacentQuantified += 1;
        if (adjacentQuantified >= 3) return false;
        if (groupStack.length > 0) groupStack[groupStack.length - 1].hasQuantifier = true;
        i = next === '{' ? skipBraceQuant(i + 1) : i + 1;
      } else {
        adjacentQuantified = 0;
      }
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (ch === ']') {
        inClass = false;
        const next = pattern[i + 1];
        if (isQuantStart(next)) {
          adjacentQuantified += 1;
          if (adjacentQuantified >= 3) return false;
          if (groupStack.length > 0) groupStack[groupStack.length - 1].hasQuantifier = true;
          i = next === '{' ? skipBraceQuant(i + 1) : i + 1;
        } else {
          adjacentQuantified = 0;
        }
      }
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      groupStack.push({ hasQuantifier: false, hasAlternation: false, prevAdjacent: adjacentQuantified });
      adjacentQuantified = 0;
      continue;
    }
    if (ch === '|') {
      adjacentQuantified = 0;
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasAlternation = true;
      }
      continue;
    }
    if (ch === ')') {
      const frame = groupStack.pop();
      const hadQuant = frame?.hasQuantifier ?? false;
      const hadAlt = frame?.hasAlternation ?? false;
      const next = pattern[i + 1];
      const quantified = isQuantStart(next);
      if ((hadQuant || hadAlt) && quantified) {
        return false;
      }
      if (quantified) {
        adjacentQuantified = (frame?.prevAdjacent ?? 0) + 1;
        if (adjacentQuantified >= 3) return false;
        i = next === '{' ? skipBraceQuant(i + 1) : i + 1;
      } else {
        adjacentQuantified = 0;
      }
      if (groupStack.length > 0) {
        if (hadQuant || quantified) groupStack[groupStack.length - 1].hasQuantifier = true;
        if (hadAlt) groupStack[groupStack.length - 1].hasAlternation = true;
      }
      continue;
    }
    if (isQuantStart(ch)) {
      if (ch === '{') {
        i = skipBraceQuant(i);
      }
      adjacentQuantified += 1;
      if (adjacentQuantified >= 3) return false;
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    // Single literal/atom: peek whether it is immediately quantified
    const next = pattern[i + 1];
    if (isQuantStart(next)) {
      adjacentQuantified += 1;
      if (adjacentQuantified >= 3) return false;
      if (groupStack.length > 0) groupStack[groupStack.length - 1].hasQuantifier = true;
      i = next === '{' ? skipBraceQuant(i + 1) : i + 1;
    } else {
      adjacentQuantified = 0;
    }
  }
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deterministic recursive JSON Schema subset validator for OpenAPI pre-flight validation.
 *
 * @param {unknown} value
 * @param {Record<string, unknown> | undefined} schema
 * @param {string} [path='$']
 * @param {number} [depth=0]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateAgainstJsonSchema(value, schema, path = '$', depth = 0) {
  /** @type {string[]} */
  const errors = [];
  if (!schema || typeof schema !== 'object' || depth > MAX_SCHEMA_DEPTH) {
    return { ok: true, errors };
  }

  if (value === null) {
    if (
      schema.nullable === true ||
      schema.type === 'null' ||
      (Array.isArray(schema.type) && schema.type.includes('null'))
    ) {
      return { ok: true, errors };
    }
    if (schema.type !== undefined) {
      errors.push(
        `${path}: must not be null (expected ${Array.isArray(schema.type) ? schema.type.join('|') : schema.type}).`
      );
      return { ok: false, errors };
    }
    return { ok: true, errors };
  }

  if (value === undefined) {
    return { ok: true, errors };
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matchesType = allowedTypes.some((t) => {
      if (t === 'string') return typeof value === 'string';
      if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
      if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (t === 'boolean') return typeof value === 'boolean';
      if (t === 'array') return Array.isArray(value);
      if (t === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
      if (t === 'null') return value === null;
      return true;
    });
    if (!matchesType) {
      errors.push(
        `${path}: expected type ${allowedTypes.join('|')}, got ${Array.isArray(value) ? 'array' : typeof value}.`
      );
      return { ok: false, errors };
    }
  }

  if (Array.isArray(schema.enum)) {
    const found = schema.enum.some((e) => Object.is(e, value));
    if (!found) {
      errors.push(`${path}: value must be one of [${schema.enum.map((e) => JSON.stringify(e)).join(', ')}].`);
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} is less than minLength ${schema.minLength}.`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} exceeds maxLength ${schema.maxLength}.`);
    }
    if (typeof schema.pattern === 'string') {
      if (!isSafeSchemaRegex(schema.pattern)) {
        errors.push(`${path}: unsafe schema regex pattern rejected.`);
      } else {
        const re = getCachedSchemaRegex(schema.pattern);
        if (!re.test(value)) {
          errors.push(`${path}: string does not match pattern /${schema.pattern}/.`);
        }
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: value ${value} is less than minimum ${schema.minimum}.`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: value ${value} exceeds maximum ${schema.maximum}.`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} is less than minItems ${schema.minItems}.`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} exceeds maxItems ${schema.maxItems}.`);
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        const sub = validateAgainstJsonSchema(
          value[i],
          /** @type {Record<string, unknown>} */ (schema.items),
          `${path}[${i}]`,
          depth + 1
        );
        if (!sub.ok) errors.push(...sub.errors);
        if (errors.length >= 20) break;
      }
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = /** @type {Record<string, unknown>} */ (value);
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (
          typeof reqKey === 'string' &&
          (!Object.prototype.hasOwnProperty.call(obj, reqKey) || obj[reqKey] === undefined)
        ) {
          errors.push(`${path}.${reqKey}: required property is missing.`);
        }
      }
    }
    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? /** @type {Record<string, Record<string, unknown>>} */ (schema.properties)
        : null;
    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined) {
          const sub = validateAgainstJsonSchema(obj[k], propSchema, `${path}.${k}`, depth + 1);
          if (!sub.ok) errors.push(...sub.errors);
          if (errors.length >= 20) break;
        }
      }
    }
    if (schema.additionalProperties === false && props) {
      for (const k of Object.keys(obj)) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          errors.push(`${path}.${k}: additional property is not allowed.`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Converts an OpenAPI operationId or raw identifier into a valid `ConnectorAction` slug.
 *
 * @param {string} raw
 * @returns {string}
 */
export function toConnectorActionSlug(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return cleaned || 'action';
}

/**
 * Extracts compact parameter map (`pathParams` / `queryParams`) from OpenAPI parameters.
 *
 * @param {unknown[]} rawParams
 * @param {Record<string, unknown>} doc
 * @returns {{ pathParams?: Record<string, Record<string, unknown>>, queryParams?: Record<string, Record<string, unknown>> }}
 */
function extractOperationParameters(rawParams, doc) {
  /** @type {Record<string, Record<string, unknown>>} */
  const pathParams = {};
  /** @type {Record<string, Record<string, unknown>>} */
  const queryParams = {};

  for (const raw of rawParams) {
    if (!raw || typeof raw !== 'object') continue;
    let p = /** @type {Record<string, unknown>} */ (raw);
    if (typeof p.$ref === 'string') {
      const resolved = resolveLocalRef(doc, p.$ref);
      if (!resolved || typeof resolved !== 'object') continue;
      p = /** @type {Record<string, unknown>} */ (resolved);
    }
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    const location = typeof p.in === 'string' ? p.in.trim().toLowerCase() : '';
    if (!name || (location !== 'path' && location !== 'query')) continue;
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;

    const schema = compactSchema(p.schema, doc) ?? {};
    /** @type {Record<string, unknown>} */
    const entry = {
      ...schema,
      ...(p.required === true || location === 'path' ? { required: true } : {}),
    };
    if (location === 'path') {
      pathParams[name] = entry;
    } else {
      queryParams[name] = entry;
    }
  }

  return {
    ...(Object.keys(pathParams).length > 0 ? { pathParams } : {}),
    ...(Object.keys(queryParams).length > 0 ? { queryParams } : {}),
  };
}

/**
 * Extracts compact JSON requestBody schema from an OpenAPI operation.
 *
 * @param {unknown} rawBody
 * @param {Record<string, unknown>} doc
 * @returns {Record<string, unknown> | undefined}
 */
function extractRequestBodySchema(rawBody, doc) {
  if (!rawBody || typeof rawBody !== 'object') return undefined;
  let bodyRec = /** @type {Record<string, unknown>} */ (rawBody);
  if (typeof bodyRec.$ref === 'string') {
    const resolved = resolveLocalRef(doc, bodyRec.$ref);
    if (!resolved || typeof resolved !== 'object') return undefined;
    bodyRec = /** @type {Record<string, unknown>} */ (resolved);
  }
  const content =
    bodyRec.content && typeof bodyRec.content === 'object' && !Array.isArray(bodyRec.content)
      ? /** @type {Record<string, unknown>} */ (bodyRec.content)
      : null;
  if (!content) return undefined;
  const jsonMedia =
    content['application/json'] ?? Object.entries(content).find(([ct]) => ct.toLowerCase().includes('json'))?.[1];
  if (!jsonMedia || typeof jsonMedia !== 'object') return undefined;
  const schema = compactSchema(/** @type {Record<string, unknown>} */ (jsonMedia).schema, doc);
  return schema;
}

/**
 * Enforces the `MAX_ACTION_SCHEMA_BYTES` (16 KiB) serialized schema cap per action.
 *
 * @param {{ pathParams?: Record<string, unknown>, queryParams?: Record<string, unknown>, requestBodySchema?: Record<string, unknown> }} schemas
 * @returns {{ pathParams?: Record<string, unknown>, queryParams?: Record<string, unknown>, requestBodySchema?: Record<string, unknown> }}
 */
function enforceActionSchemaCap(schemas) {
  const bytes = Buffer.byteLength(JSON.stringify(schemas), 'utf8');
  if (bytes <= MAX_ACTION_SCHEMA_BYTES) return schemas;
  // Drop requestBodySchema first if oversized, keeping compact param schemas
  const withoutBody = {
    ...(schemas.pathParams ? { pathParams: schemas.pathParams } : {}),
    ...(schemas.queryParams ? { queryParams: schemas.queryParams } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(withoutBody), 'utf8') <= MAX_ACTION_SCHEMA_BYTES) {
    return withoutBody;
  }
  return {};
}

/**
 * Parses an OpenAPI 3.x JSON document (or fetches from an `https://` URL via `pinnedFetch`)
 * and extracts up to 100 safe operation action definitions with compact pre-flight schemas.
 *
 * @param {{
 *   spec?: string | Record<string, unknown>,
 *   url?: string,
 *   pathPrefix?: string,
 *   tag?: string,
 *   methods?: string[],
 * }} input
 * @returns {Promise<{
 *   title: string,
 *   version: string,
 *   baseUrl?: string,
 *   actionCount: number,
 *   truncated: boolean,
 *   actions: Array<{
 *     id: string,
 *     method: string,
 *     path: string,
 *     summary: string,
 *     tags?: string[],
 *     pathParams?: Record<string, unknown>,
 *     queryParams?: Record<string, unknown>,
 *     requestBodySchema?: Record<string, unknown>,
 *   }>
 * }>}
 */
export async function parseOpenApiOperations(input) {
  /** @type {Record<string, unknown>} */
  let doc;
  if (input.url) {
    const u = String(input.url).trim();
    if (!u.startsWith('https://')) {
      throw new Error('OpenAPI spec URL must use https://.');
    }
    const res = await pinnedFetch(u, { maxBytes: MAX_OPENAPI_BYTES, timeoutMs: 10_000 });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Failed to fetch OpenAPI spec (HTTP ${res.status}).`);
    }
    const text = res.body.toString('utf8');
    if (Buffer.byteLength(text, 'utf8') > MAX_OPENAPI_BYTES) {
      throw new Error(`OpenAPI spec exceeds ${MAX_OPENAPI_BYTES} bytes cap.`);
    }
    doc = parseOpenApiText(text);
  } else if (typeof input.spec === 'string') {
    if (Buffer.byteLength(input.spec, 'utf8') > MAX_OPENAPI_BYTES) {
      throw new Error(`OpenAPI spec exceeds ${MAX_OPENAPI_BYTES} bytes cap.`);
    }
    doc = parseOpenApiText(input.spec);
  } else if (input.spec && typeof input.spec === 'object' && !Array.isArray(input.spec)) {
    const raw = JSON.stringify(input.spec);
    if (Buffer.byteLength(raw, 'utf8') > MAX_OPENAPI_BYTES) {
      throw new Error(`OpenAPI spec exceeds ${MAX_OPENAPI_BYTES} bytes cap.`);
    }
    doc = input.spec;
  } else {
    throw new Error('Either spec (JSON object/string) or https:// url is required.');
  }

  if (!doc || typeof doc !== 'object' || !doc.paths || typeof doc.paths !== 'object') {
    throw new Error('Invalid OpenAPI document: missing "paths" object.');
  }
  assertNoRecursiveRefs(doc);

  const info = /** @type {Record<string, unknown>} */ (doc.info && typeof doc.info === 'object' ? doc.info : {});
  const servers = Array.isArray(doc.servers) ? doc.servers : [];
  let baseUrl;
  const firstServer = servers[0];
  if (firstServer && typeof firstServer === 'object' && typeof (/** @type {any} */ (firstServer).url) === 'string') {
    const candidate = /** @type {any} */ (firstServer).url.trim();
    if (/^https?:\/\//i.test(candidate)) {
      baseUrl = candidate;
    } else if (input.url && candidate.startsWith('/')) {
      try {
        baseUrl = new URL(candidate, input.url).toString();
      } catch {
        baseUrl = undefined;
      }
    }
  }
  const pathPrefix = typeof input.pathPrefix === 'string' && input.pathPrefix.trim() ? input.pathPrefix.trim() : '';
  const tagFilter = typeof input.tag === 'string' && input.tag.trim() ? input.tag.trim().toLowerCase() : '';
  const methodFilter =
    Array.isArray(input.methods) && input.methods.length > 0
      ? new Set(input.methods.map((m) => String(m).trim().toLowerCase()).filter((m) => ALLOWED_METHODS.has(m)))
      : null;

  /** @type {Array<{ id: string, method: string, path: string, summary: string, tags?: string[], pathParams?: Record<string, unknown>, queryParams?: Record<string, unknown>, requestBodySchema?: Record<string, unknown> }>} */
  const actions = [];
  let truncated = false;

  for (const [routePath, pathItem] of Object.entries(/** @type {Record<string, unknown>} */ (doc.paths))) {
    if (pathPrefix && !routePath.startsWith(pathPrefix)) continue;
    if (!pathItem || typeof pathItem !== 'object') continue;
    const pathRec = /** @type {Record<string, unknown>} */ (pathItem);
    const sharedParams = Array.isArray(pathRec.parameters) ? pathRec.parameters : [];
    for (const [method, op] of Object.entries(pathRec)) {
      const m = method.toLowerCase();
      if (!ALLOWED_METHODS.has(m) || !op || typeof op !== 'object') continue;
      if (methodFilter && !methodFilter.has(m)) continue;
      const opRec = /** @type {Record<string, unknown>} */ (op);
      const opTags = Array.isArray(opRec.tags) ? opRec.tags.map((t) => String(t)) : [];
      if (tagFilter && !opTags.some((t) => t.toLowerCase() === tagFilter)) continue;
      if (actions.length >= MAX_OPENAPI_ACTIONS) {
        truncated = true;
        break;
      }
      const rawId =
        typeof opRec.operationId === 'string' && opRec.operationId.trim()
          ? opRec.operationId.trim()
          : `${m}_${routePath.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`;
      const opParams = Array.isArray(opRec.parameters) ? opRec.parameters : [];
      const extractedParams = extractOperationParameters([...sharedParams, ...opParams], doc);
      const reqBodySchema = extractRequestBodySchema(opRec.requestBody, doc);
      const cappedSchemas = enforceActionSchemaCap({
        ...extractedParams,
        ...(reqBodySchema ? { requestBodySchema: reqBodySchema } : {}),
      });
      actions.push({
        id: rawId.slice(0, 80),
        method: m.toUpperCase(),
        path: routePath,
        summary: String(opRec.summary || opRec.description || '').slice(0, 200),
        ...(opTags.length > 0 ? { tags: opTags } : {}),
        ...cappedSchemas,
      });
    }
    if (truncated) break;
  }

  return {
    title: String(info.title || 'Untitled API'),
    version: String(info.version || '1.0.0'),
    ...(baseUrl ? { baseUrl } : {}),
    actionCount: actions.length,
    truncated,
    actions,
  };
}

/**
 * Validates a `ws://` or `wss://` URL against SSRF guardrails.
 *
 * @param {string} rawUrl
 * @param {{ blockedLocalPorts?: number[], allowPrivate?: boolean }} [options]
 * @returns {Promise<URL>}
 */
export async function validateWebSocketUrl(rawUrl, options = {}) {
  const { parsed } = await validateAndPinWebSocketUrl(rawUrl, options);
  return parsed;
}

/**
 * Validates a WebSocket URL and returns both the parsed URL and pinned IP target.
 *
 * @param {string} rawUrl
 * @param {{ blockedLocalPorts?: number[], allowPrivate?: boolean }} [options]
 * @returns {Promise<{ parsed: URL, httpEquivalent: string, resolvedIps: Array<{ address: string, family: number }> }>}
 */
async function validateAndPinWebSocketUrl(rawUrl, options = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid WebSocket URL "${rawUrl}".`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('WebSocket URL must use ws:// or wss://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('WebSocket URL must not contain embedded credentials.');
  }
  const httpEquivalent = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}${parsed.pathname}${parsed.search}`;
  const verdict = await validateOutboundUrl(httpEquivalent, {
    allowPrivate: options.allowPrivate,
    blockedLocalPorts: options.blockedLocalPorts ? new Set(options.blockedLocalPorts) : undefined,
  });
  if (!verdict.ok) {
    throw new Error(verdict.reason || `WebSocket target "${rawUrl}" blocked by SSRF guard.`);
  }
  return { parsed, httpEquivalent, resolvedIps: verdict.resolvedIps };
}

/**
 * Scrubs raw and URL-encoded secret values from WebSocket message payloads.
 *
 * @param {string} text
 * @param {string[]} secretVariants
 * @returns {string}
 */
function scrubWsMessage(text, secretVariants) {
  let out = text;
  for (const sec of secretVariants) {
    if (out.includes(sec)) {
      out = out.split(sec).join('[REDACTED]');
    }
  }
  return out;
}

/**
 * Runs a bounded WebSocket exchange (send optional message and/or listen for up to `maxMessages`)
 * enforcing SSRF validation with pinned DNS, optional auth headers, AbortSignal cancellation,
 * binary byte cap (256 KiB), ordered Blob decoding, secret scrubbing, and timeout cap (≤ 60s).
 *
 * @param {{
 *   url: string,
 *   message?: string,
 *   headers?: Record<string, string>,
 *   maxMessages?: number,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 *   blockedLocalPorts?: number[],
 *   allowPrivate?: boolean,
 *   signal?: AbortSignal,
 *   scrubSecrets?: string[],
 * }} opts
 * @returns {Promise<{ ok: boolean, url: string, messages: string[], totalBytes: number, timedOut: boolean, truncated: boolean }>}
 */
export async function runBoundedWebSocket(opts) {
  if (opts.signal?.aborted) {
    throw new Error('WebSocket request cancelled.');
  }
  const { parsed, httpEquivalent, resolvedIps } = await validateAndPinWebSocketUrl(opts.url, {
    blockedLocalPorts: opts.blockedLocalPorts,
    allowPrivate: opts.allowPrivate,
  });
  if (opts.signal?.aborted) {
    throw new Error('WebSocket request cancelled.');
  }
  const timeoutMs = Math.min(MAX_WS_TIMEOUT_MS, Math.max(200, Math.floor(Number(opts.timeoutMs) || 5_000)));
  const maxMessages = Math.min(100, Math.max(1, Math.floor(Number(opts.maxMessages) || 10)));
  const maxBytes = Math.min(MAX_WS_BYTES, Math.max(256, Math.floor(Number(opts.maxBytes) || MAX_WS_BYTES)));

  const secretVariantSet = new Set();
  if (Array.isArray(opts.scrubSecrets)) {
    for (const s of opts.scrubSecrets) {
      if (typeof s !== 'string' || s.length < 4) continue;
      secretVariantSet.add(s);
      try {
        const enc = encodeURIComponent(s);
        if (enc !== s && enc.length >= 4) secretVariantSet.add(enc);
      } catch {
        // Ignore invalid UTF-16
      }
    }
  }
  const secretVariants = Array.from(secretVariantSet).sort((a, b) => b.length - a.length);

  const pinned = resolvedIps[0];
  const dispatcher = pinned ? getPinnedPool(new URL(httpEquivalent), pinned) : undefined;
  /** @type {Record<string, unknown>} */
  const wsInit = {};
  if (dispatcher) wsInit.dispatcher = dispatcher;
  if (opts.headers && typeof opts.headers === 'object') wsInit.headers = opts.headers;

  return new Promise((resolve, reject) => {
    const ws = new UndiciWebSocket(parsed.toString(), wsInit);
    /** @type {string[]} */
    const messages = [];
    let totalBytes = 0;
    let reservedBytes = 0;
    let settled = false;
    let timedOut = false;
    let truncated = false;
    /** @type {Promise<void>} */
    let decodeChain = Promise.resolve();

    const onOpen = () => {
      if (settled) return;
      if (typeof opts.message === 'string') {
        if (Buffer.byteLength(opts.message, 'utf8') > maxBytes) {
          finish(new Error(`Outbound WebSocket message exceeds ${maxBytes} byte cap.`));
          return;
        }
        try {
          ws.send(opts.message);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      }
    };

    const onMessage = (/** @type {any} */ evt) => {
      if (settled) return;
      const data = evt.data;
      decodeChain = decodeChain.then(async () => {
        if (settled) return;
        let bytes;
        let text;
        if (typeof data === 'string') {
          bytes = Buffer.byteLength(data, 'utf8');
          text = data;
        } else if (data instanceof ArrayBuffer) {
          bytes = data.byteLength;
          text = Buffer.from(data).toString('utf8');
        } else if (ArrayBuffer.isView(data)) {
          bytes = data.byteLength;
          text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
        } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
          bytes = data.size;
          if (reservedBytes + bytes > maxBytes) {
            truncated = true;
            finish(null);
            return;
          }
          reservedBytes += bytes;
          try {
            text = await data.text();
          } catch (err) {
            reservedBytes = Math.max(0, reservedBytes - bytes);
            finish(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          if (settled) return;
          totalBytes += bytes;
          messages.push(secretVariants.length > 0 ? scrubWsMessage(text, secretVariants) : text);
          if (messages.length >= maxMessages) {
            finish(null);
          }
          return;
        } else {
          text = String(data ?? '');
          bytes = Buffer.byteLength(text, 'utf8');
        }
        if (settled) return;
        if (reservedBytes + bytes > maxBytes) {
          truncated = true;
          finish(null);
          return;
        }
        reservedBytes += bytes;
        totalBytes += bytes;
        messages.push(secretVariants.length > 0 ? scrubWsMessage(text, secretVariants) : text);
        if (messages.length >= maxMessages) {
          finish(null);
        }
      });
      decodeChain.catch((err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });
    };

    const onError = () => {
      finish(new Error('WebSocket connection error.'));
    };

    const onClose = () => {
      decodeChain.finally(() => finish(null));
    };

    const onAbort = () => {
      finish(new Error('WebSocket request cancelled.'));
    };

    const finish = (/** @type {Error | null} */ err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
      try {
        if (typeof (/** @type {any} */ (ws).terminate) === 'function' && (err || timedOut || truncated)) {
          /** @type {any} */ (ws).terminate();
        } else {
          ws.close();
        }
      } catch {
        // Ignore close/terminate errors
      }
      if (err) reject(err);
      else resolve({ ok: true, url: parsed.toString(), messages, totalBytes, timedOut, truncated });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finish(null);
    }, timeoutMs);

    opts.signal?.addEventListener('abort', onAbort, { once: true });
    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);
  });
}
