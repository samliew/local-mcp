// @ts-check
import crypto from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { redactInlineCredentials } from '../shared/audit-log.js';

/**
 * @typedef {Object} RecordedRecipeStep
 * @property {string} tool
 * @property {Record<string, unknown>} arguments
 * @property {import('./aria-resolver.js').AriaMatchSpec} [match]
 * @property {boolean} [optional]
 * @property {number} [waitMs]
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
