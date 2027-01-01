// @ts-check
import crypto from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { redactInlineCredentials } from '../shared/audit-log.js';
import { buildBrowserWorkflowYaml, extractTemplateParams, normalizeWorkflowId } from '../shared/workflow-export.js';

/**
 * @typedef {Object} RecordedRecipeStep
 * @property {string} tool
 * @property {Record<string, unknown>} arguments
 * @property {import('./aria-resolver.js').AriaMatchSpec} [match]
 * @property {string} [cssFallback]
 * @property {string} [urlPattern]
 * @property {string} [waitFor]
 * @property {boolean} [optional]
 * @property {number} [waitMs]
 */

/**
 * @typedef {Object} CapturedTaskTrace
 * @property {string} traceId
 * @property {string} task
 * @property {string | null} startUrl
 * @property {string} status
 * @property {string} createdAt
 * @property {RecordedRecipeStep[]} steps
 */

/**
 * @typedef {Object} SemanticRecipe
 * @property {string} key
 * @property {string} domain
 * @property {string} taskNormalized
 * @property {RecordedRecipeStep[]} steps
 * @property {number} hits
 * @property {string} updatedAt
 */

const DEFAULT_MAX_RECIPES = 100;

/**
 * Extracts a normalized lowercase hostname from a URL string, or `'*'` if absent/invalid.
 *
 * @param {string | null | undefined} urlOrDomain
 * @returns {string}
 */
export function normalizeRecipeDomain(urlOrDomain) {
  const raw = String(urlOrDomain ?? '')
    .trim()
    .toLowerCase();
  if (!raw || raw === '*') return '*';
  try {
    const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return parsed.hostname.replace(/\.+$/, '') || '*';
  } catch {
    return '*';
  }
}

/**
 * Builds a deterministic normalized cache key from `(domain, taskText)` while preserving `{{placeholder}}` names.
 *
 * @param {string | null | undefined} urlOrDomain
 * @param {string} taskText
 * @returns {{ key: string, domain: string, taskNormalized: string }}
 */
export function buildRecipeKey(urlOrDomain, taskText) {
  const domain = normalizeRecipeDomain(urlOrDomain);
  const taskNormalized = String(taskText ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/, '');
  return {
    key: `${domain}::${taskNormalized}`,
    domain,
    taskNormalized,
  };
}

/**
 * Checks recursively whether any raw secret value appears inside a value (defense-in-depth
 * so recipes NEVER persist raw passwords or tokens).
 *
 * @param {unknown} value
 * @param {string[]} secretValues
 * @returns {boolean}
 */
function containsRawSecret(value, secretValues) {
  if (secretValues.length === 0) return false;
  if (typeof value === 'string') {
    return secretValues.some((s) => {
      if (s.length < 2) return false;
      if (value.includes(s)) return true;
      try {
        const encoded = encodeURIComponent(s);
        return encoded !== s && value.includes(encoded);
      } catch {
        return false;
      }
    });
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsRawSecret(item, secretValues));
  }
  if (value && typeof value === 'object') {
    return Object.values(/** @type {Record<string, unknown>} */ (value)).some((v) =>
      containsRawSecret(v, secretValues)
    );
  }
  return false;
}

/**
 * Persistent, atomic, owner-only (`0o600`) LRU store for self-healing semantic browser recipes
 * (`~/.local-mcp/recipes.json`). Enables zero-LLM replay of repeat workflows while
 * guaranteeing raw secrets are never persisted.
 */
export class RecipeStore {
  /**
   * @param {string} recipesFile
   * @param {number} [maxRecipes]
   */
  constructor(recipesFile, maxRecipes = DEFAULT_MAX_RECIPES) {
    this.recipesFile = recipesFile;
    this.maxRecipes = maxRecipes;
    /** @type {Map<string, SemanticRecipe>} */
    this._recipes = new Map();
    /** @type {Promise<void>} */
    this._saveQueue = Promise.resolve();
  }

  /**
   * Loads persisted recipes from disk (ignoring `ENOENT` or corrupt JSON safely).
   *
   * @returns {Promise<void>}
   */
  async load() {
    try {
      const raw = await readFile(this.recipesFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      this._recipes.clear();
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const rec = /** @type {Record<string, unknown>} */ (item);
        if (typeof rec.key !== 'string' || !Array.isArray(rec.steps) || rec.steps.length === 0) continue;
        this._recipes.set(rec.key, /** @type {SemanticRecipe} */ (item));
      }
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code !== 'ENOENT') {
        // Ignore corrupt file rather than crashing startup.
      }
    }
  }

  /**
   * Finds a cached semantic recipe for `(urlOrDomain, taskText)`.
   *
   * @param {string | null | undefined} urlOrDomain
   * @param {string} taskText
   * @returns {SemanticRecipe | null}
   */
  find(urlOrDomain, taskText) {
    const { key } = buildRecipeKey(urlOrDomain, taskText);
    const hit = this._recipes.get(key);
    if (!hit) return null;
    // Refresh LRU order
    this._recipes.delete(key);
    this._recipes.set(key, hit);
    return {
      ...hit,
      steps: structuredClone(hit.steps),
    };
  }

  /**
   * Records or updates a secret-free semantic recipe and persists atomically (`0o600`).
   * Refuses to store if any raw secret value or inline credential is detected in `steps` or `taskText`.
   *
   * @param {string | null | undefined} urlOrDomain
   * @param {string} taskText
   * @param {RecordedRecipeStep[]} steps
   * @param {Record<string, string>} [secrets]
   * @returns {Promise<boolean>} True if saved, false if skipped.
   */
  async saveRecipe(urlOrDomain, taskText, steps, secrets = {}) {
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > 30) return false;
    if (redactInlineCredentials(taskText) !== taskText) {
      return false;
    }
    if (typeof urlOrDomain === 'string' && redactInlineCredentials(urlOrDomain) !== urlOrDomain) {
      return false;
    }
    const serializedSteps = JSON.stringify(steps);
    if (redactInlineCredentials(serializedSteps) !== serializedSteps) {
      return false;
    }
    const secretValues = Object.values(secrets).filter((v) => typeof v === 'string' && v.length >= 2);
    if (
      containsRawSecret(taskText, secretValues) ||
      containsRawSecret(urlOrDomain, secretValues) ||
      containsRawSecret(steps, secretValues)
    ) {
      return false;
    }

    const { key, domain, taskNormalized } = buildRecipeKey(urlOrDomain, taskText);
    if (!taskNormalized) return false;

    const existing = this._recipes.get(key);
    /** @type {SemanticRecipe} */
    const recipe = {
      key,
      domain,
      taskNormalized,
      steps: steps.map((s) => ({
        tool: s.tool,
        arguments: structuredClone(s.arguments ?? {}),
        ...(s.match ? { match: structuredClone(s.match) } : {}),
        ...(s.cssFallback ? { cssFallback: s.cssFallback } : {}),
        ...(s.urlPattern ? { urlPattern: s.urlPattern } : {}),
        ...(s.waitFor ? { waitFor: s.waitFor } : {}),
        ...(s.optional ? { optional: true } : {}),
        ...(typeof s.waitMs === 'number' && s.waitMs > 0 ? { waitMs: s.waitMs } : {}),
      })),
      hits: existing ? existing.hits + 1 : 1,
      updatedAt: new Date().toISOString(),
    };

    this._recipes.delete(key);
    this._recipes.set(key, recipe);

    while (this._recipes.size > this.maxRecipes) {
      const oldestKey = this._recipes.keys().next().value;
      if (oldestKey !== undefined) this._recipes.delete(oldestKey);
    }

    await this.save();
    return true;
  }

  /**
   * Increments hit count on a recipe after successful zero-LLM replay.
   *
   * @param {string} key
   * @returns {Promise<void>}
   */
  async recordHit(key) {
    const existing = this._recipes.get(key);
    if (!existing) return;
    existing.hits += 1;
    existing.updatedAt = new Date().toISOString();
    await this.save();
  }

  /**
   * Deletes a recipe by key (e.g. if UI changed and healing failed).
   *
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  async deleteRecipe(key) {
    const removed = this._recipes.delete(key);
    if (removed) await this.save();
    return removed;
  }

  /**
   * Lists all stored recipes (most recently used first).
   *
   * @returns {SemanticRecipe[]}
   */
  list() {
    return [...this._recipes.values()].reverse();
  }

  /**
   * Exports all stored recipes as a portable, secret-free array for backup/restore.
   *
   * @returns {SemanticRecipe[]}
   */
  exportAll() {
    return structuredClone([...this._recipes.values()]);
  }

  /**
   * Restores recipes from a backup array (skipping any malformed or credential-bearing entry).
   *
   * @param {unknown} items
   * @returns {Promise<number>} Number of restored recipes.
   */
  async importAll(items) {
    if (!Array.isArray(items)) return 0;
    let count = 0;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rec = /** @type {Record<string, unknown>} */ (item);
      if (typeof rec.key !== 'string' || !Array.isArray(rec.steps) || rec.steps.length === 0) continue;
      const serialized = JSON.stringify(rec.steps);
      if (redactInlineCredentials(serialized) !== serialized) continue;
      this._recipes.set(rec.key, /** @type {SemanticRecipe} */ (structuredClone(item)));
      count += 1;
    }
    if (count > 0) await this.save();
    return count;
  }

  /**
   * Clears all cached recipes.
   *
   * @returns {Promise<void>}
   */
  async clear() {
    this._recipes.clear();
    await this.save();
  }

  /**
   * Atomically persists recipes to disk with `0o600` permissions, serialized to avoid NTFS races.
   *
   * @returns {Promise<void>}
   */
  save() {
    const snapshot = `${JSON.stringify([...this._recipes.values()], null, 2)}\n`;
    const run = async () => {
      const dir = path.dirname(this.recipesFile);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
      const tmpFile = `${this.recipesFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        await writeFile(tmpFile, snapshot, { encoding: 'utf8', mode: 0o600 });
        await chmod(tmpFile, 0o600).catch(() => {});
        await rename(tmpFile, this.recipesFile);
      } catch (err) {
        await unlink(tmpFile).catch(() => {});
        throw err;
      }
      await chmod(this.recipesFile, 0o600).catch(() => {});
    };
    const next = this._saveQueue.then(run, run);
    this._saveQueue = next.catch(() => {});
    return next;
  }
}

/**
 * Converts a captured `browser_run_task` trace into a parameterized `browser_batch_steps`
 * recipe object (`{{param:default}}` syntax) and optionally persists it under
 * `<recipesDir>/browser-recipes/<id>.json` with owner-only `0o600` permissions.
 *
 * @param {Pick<CapturedTaskTrace, 'task' | 'startUrl' | 'steps'>} trace
 * @param {{ name?: string, defaultParams?: Record<string, string>, secrets?: Record<string, string>, recipeStore?: RecipeStore | null, recipesDir?: string | null }} [opts]
 * @returns {Promise<{ id: string, domain: string, task: string, params: Array<{ name: string, defaultValue?: string }>, batchSteps: Array<Record<string, unknown>>, savedToStore: boolean, filePath: string | null }>}
 */
export async function exportTraceAsRecipe(trace, opts = {}) {
  if (!trace || !Array.isArray(trace.steps) || trace.steps.length === 0) {
    throw new Error('Cannot export trace as recipe: no recorded steps available.');
  }
  const secretValues = Object.values(opts.secrets ?? {}).filter((v) => typeof v === 'string' && v.length >= 2);
  if (containsRawSecret(trace.steps, secretValues) || containsRawSecret(trace.task, secretValues)) {
    throw new Error('Refusing to export recipe containing raw secret values.');
  }
  const serializedSteps = JSON.stringify(trace.steps);
  if (redactInlineCredentials(serializedSteps) !== serializedSteps) {
    throw new Error('Refusing to export recipe containing inline credentials.');
  }

  const id = normalizeWorkflowId(opts.name || trace.task || 'browser-recipe');
  const domain = normalizeRecipeDomain(trace.startUrl);
  const defaultParams = opts.defaultParams ?? {};

  // Inject `{{param:default}}` syntax for non-sensitive defaults while keeping secrets bare (`{{password}}`).
  /** @param {unknown} val @returns {unknown} */
  const applyDefaults = (val) => {
    if (typeof val === 'string') {
      return val.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (match, pName) => {
        if (Object.prototype.hasOwnProperty.call(defaultParams, pName)) {
          return `{{${pName}:${defaultParams[pName]}}}`;
        }
        return match;
      });
    }
    if (Array.isArray(val)) return val.map(applyDefaults);
    if (val && typeof val === 'object') {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (val))) {
        out[k] = applyDefaults(v);
      }
      return out;
    }
    return val;
  };

  const parameterizedSteps = /** @type {RecordedRecipeStep[]} */ (applyDefaults(structuredClone(trace.steps)));
  const batchSteps = parameterizedSteps.map((s) => ({
    tool: s.tool,
    args: s.arguments ?? {},
    ...(s.match ? { match: s.match } : {}),
    ...(s.cssFallback ? { cssFallback: s.cssFallback } : {}),
    ...(s.urlPattern ? { urlPattern: s.urlPattern } : {}),
    ...(s.waitFor ? { waitFor: s.waitFor } : {}),
    ...(s.waitMs ? { waitMs: s.waitMs } : {}),
    ...(s.optional ? { optional: true } : {}),
  }));

  const savedToStore = opts.recipeStore
    ? await opts.recipeStore.saveRecipe(trace.startUrl, trace.task, parameterizedSteps, opts.secrets ?? {})
    : false;

  /** @type {string | null} */
  let filePath = null;
  if (typeof opts.recipesDir === 'string' && opts.recipesDir.trim()) {
    const dir = path.join(opts.recipesDir, 'browser-recipes');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    filePath = path.join(dir, `${id}.json`);
    const payload = JSON.stringify(
      { id, domain, task: trace.task, steps: batchSteps, exportedAt: new Date().toISOString() },
      null,
      2
    );
    const tmpFile = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmpFile, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpFile, filePath);
    await chmod(filePath, 0o600).catch(() => {});
  }

  return {
    id,
    domain,
    task: trace.task,
    params: extractTemplateParams(parameterizedSteps),
    batchSteps,
    savedToStore,
    filePath,
  };
}

/**
 * Exports a captured `browser_run_task` trace as a schema-valid `Local Automation` YAML workflow.
 *
 * @param {Pick<CapturedTaskTrace, 'task' | 'startUrl' | 'steps'>} trace
 * @param {{ id?: string, name?: string, description?: string, secrets?: Record<string, string> }} [opts]
 * @returns {{ workflow: Record<string, unknown>, yaml: string }}
 */
export function exportTraceAsAutomationYaml(trace, opts = {}) {
  if (!trace || !Array.isArray(trace.steps) || trace.steps.length === 0) {
    throw new Error('Cannot export trace as Automation YAML: no recorded steps available.');
  }
  const secretValues = Object.values(opts.secrets ?? {}).filter((v) => typeof v === 'string' && v.length >= 2);
  if (containsRawSecret(trace.steps, secretValues) || containsRawSecret(trace.task, secretValues)) {
    throw new Error('Refusing to export Automation YAML containing raw secret values.');
  }
  const serialized = JSON.stringify(trace.steps);
  if (redactInlineCredentials(serialized) !== serialized) {
    throw new Error('Refusing to export Automation YAML containing inline credentials.');
  }
  return buildBrowserWorkflowYaml({
    id: opts.id || opts.name || trace.task,
    name: opts.name || trace.task || 'Exported Browser Workflow',
    description:
      opts.description ||
      `Deterministic workflow exported from browser_run_task (${normalizeRecipeDomain(trace.startUrl)}).`,
    steps: trace.steps,
  });
}

/**
 * Reads exported recipe JSON files from `<dataDir>/browser-recipes/` for backup bundles,
 * skipping unreadable, malformed, or credential-bearing files.
 *
 * @param {string} dataDir
 * @returns {Promise<Array<{ id: string, data: Record<string, unknown> }>>}
 */
export async function readExportedBrowserRecipeFiles(dataDir) {
  const dir = path.join(dataDir, 'browser-recipes');
  /** @type {string[]} */
  let entries;
  try {
    entries = await readdir(dir);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return [];
    throw err;
  }
  /** @type {Array<{ id: string, data: Record<string, unknown> }>} */
  const out = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const rawId = name.slice(0, -5);
    const id = normalizeWorkflowId(rawId);
    if (!id) continue;
    try {
      const raw = await readFile(path.join(dir, name), 'utf8');
      if (redactInlineCredentials(raw) !== raw) continue;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push({ id, data: /** @type {Record<string, unknown>} */ (parsed) });
      }
    } catch {
      // Skip corrupt files
    }
  }
  return out;
}

/**
 * Restores exported recipe JSON files into `<dataDir>/browser-recipes/` with `0o600` permissions,
 * validating IDs and skipping malformed or credential-bearing entries.
 *
 * @param {string} dataDir
 * @param {unknown} files
 * @param {{ replace?: boolean }} [opts]
 * @returns {Promise<number>}
 */
export async function restoreExportedBrowserRecipeFiles(dataDir, files, opts = {}) {
  if (!Array.isArray(files) && !opts.replace) return 0;
  const dir = path.join(dataDir, 'browser-recipes');
  if (opts.replace) {
    try {
      const existing = await readdir(dir);
      for (const name of existing) {
        if (name.endsWith('.json')) {
          await unlink(path.join(dir, name)).catch(() => {});
        }
      }
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') throw err;
    }
  }
  if (!Array.isArray(files) || files.length === 0) return 0;
  let restored = 0;
  for (const item of files) {
    if (!item || typeof item !== 'object') continue;
    const rec = /** @type {Record<string, unknown>} */ (item);
    if (typeof rec.id !== 'string' || !rec.data || typeof rec.data !== 'object' || Array.isArray(rec.data)) continue;
    const id = normalizeWorkflowId(rec.id);
    if (!id) continue;
    const serialized = JSON.stringify(rec.data, null, 2);
    if (redactInlineCredentials(serialized) !== serialized) continue;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => {});
    const target = path.join(dir, `${id}.json`);
    const tmpFile = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmpFile, `${serialized}\n`, { encoding: 'utf8', mode: 0o600 });
      await chmod(tmpFile, 0o600).catch(() => {});
      await rename(tmpFile, target);
    } catch (err) {
      await unlink(tmpFile).catch(() => {});
      throw err;
    }
    await chmod(target, 0o600).catch(() => {});
    restored += 1;
  }
  return restored;
}
