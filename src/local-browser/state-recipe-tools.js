// @ts-check
import { stat } from 'node:fs/promises';
import { requireApprovalAndRevalidate } from '../shared/approval-guard.js';
import {
  isValidProfileName,
  listNamedProfiles,
  listStorageStates,
  readStorageState,
  resolveStorageStatePath,
  writeStorageState,
} from './profile-manager.js';

const MAX_STATE_LIST_FILE_BYTES = 10 * 1024 * 1024;

/**
 * MCP tool definitions for browser profiles, storage states, and semantic recipes.
 *
 * @type {Array<{
 *   name: string,
 *   description: string,
 *   inputSchema: Record<string, unknown>,
 *   outputSchema: Record<string, unknown>,
 *   annotations: { readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean },
 * }>}
 */
export const BROWSER_STATE_RECIPE_TOOL_DEFS = [
  {
    name: 'browser_profile_list',
    description: 'List named persistent browser profiles and the active browser engine.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        engine: {
          type: 'string',
          description: 'Optional browser engine filter (chrome, chromium, msedge, firefox, webkit).',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        engine: { type: 'string' },
        profiles: { type: 'array' },
      },
      required: ['engine', 'profiles'],
    },
  },
  {
    name: 'browser_state_list',
    description: 'List saved Playwright storage-state snapshots with metadata (never returns raw cookies or tokens).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: {
        count: { type: 'integer' },
        states: { type: 'array' },
      },
      required: ['count', 'states'],
    },
  },
  {
    name: 'browser_state_save',
    description: 'Save a named Playwright storage-state JSON snapshot under profiles/<engine>/states/<name>.json.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Storage state name (1-48 lowercase letters, digits, hyphens, underscores).',
        },
        state: { type: 'object', description: 'Optional Playwright storage state object ({ cookies, origins }).' },
      },
      required: ['name'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        name: { type: 'string' },
        cookieCount: { type: 'integer' },
        originCount: { type: 'integer' },
      },
      required: ['ok', 'name'],
    },
  },
  {
    name: 'browser_state_load',
    description: 'Load a saved Playwright storage-state snapshot by name into the active browser context.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Saved storage state name.' },
      },
      required: ['name'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        name: { type: 'string' },
        cookieCount: { type: 'integer' },
        originCount: { type: 'integer' },
        applied: { type: 'boolean' },
      },
      required: ['ok', 'name', 'applied'],
    },
  },
  {
    name: 'browser_state_export',
    description:
      'Export a saved storage-state summary (or raw cookies/origins only for approved local loopback callers with include_secrets=true).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Saved storage state name.' },
        include_secrets: {
          type: 'boolean',
          description: 'Include raw cookie values and localStorage entries (local loopback + operator approval only).',
        },
      },
      required: ['name'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        cookieCount: { type: 'integer' },
        originCount: { type: 'integer' },
        domains: { type: 'array', items: { type: 'string' } },
        origins: { type: 'array', items: { type: 'string' } },
        redacted: { type: 'boolean' },
      },
      required: ['name', 'cookieCount', 'originCount', 'redacted'],
    },
  },
  {
    name: 'browser_recipe_list',
    description: 'List saved self-healing semantic browser recipes.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Optional domain filter.' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        count: { type: 'integer' },
        recipes: { type: 'array' },
      },
      required: ['count', 'recipes'],
    },
  },
  {
    name: 'browser_recipe_run',
    description: 'Execute a saved semantic browser recipe by key or domain + task.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Recipe key returned by browser_recipe_list.' },
        params: { type: 'object', description: 'Optional template placeholder values.' },
        self_heal_on_failure: {
          type: 'boolean',
          description:
            'When true, invokes a scoped repair run if a locator fails and proposes an updated recipe diff (gated by Read-Only Mode and ApprovalQueue).',
        },
      },
      required: ['key'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        key: { type: 'string' },
        stepCount: { type: 'integer' },
      },
      required: ['ok', 'key'],
    },
  },
  {
    name: 'browser_recipe_delete',
    description: 'Delete a saved semantic browser recipe by key.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Recipe key to delete.' },
      },
      required: ['key'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        key: { type: 'string' },
        deleted: { type: 'boolean' },
      },
      required: ['ok', 'key', 'deleted'],
    },
  },
];

export const BROWSER_STATE_RECIPE_TOOL_NAMES = new Set(BROWSER_STATE_RECIPE_TOOL_DEFS.map((t) => t.name));

/**
 * Executes a `browser_profile_*`, `browser_state_*`, or `browser_recipe_*` tool.
 *
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @param {{
 *   dataDir: string,
 *   engine?: string,
 *   readOnly?: boolean,
 *   getReadOnly?: () => boolean,
 *   isRemoteClient?: boolean,
 *   getIsRemoteClient?: () => boolean,
 *   signal?: AbortSignal,
 *   recipeStore?: import('./recipe-store.js').RecipeStore | null,
 *   requestApproval?: (toolName: string, summary: string, opts?: { signal?: AbortSignal }) => Promise<{ approved: boolean, reason?: string }>,
 *   onApplyStorageState?: (name: string, state: { cookies: unknown[], origins: unknown[] }) => Promise<boolean>,
 *   onCaptureStorageState?: () => Promise<{ cookies: unknown[], origins: unknown[] }>,
 *   onRunRecipe?: (recipe: import('./recipe-store.js').SemanticRecipe, params: Record<string, unknown>) => Promise<unknown>,
 *   onSelfHealRecipe?: (recipe: import('./recipe-store.js').SemanticRecipe, error: Error, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
 * }} deps
 * @returns {Promise<Record<string, unknown>>}
 */
export async function executeBrowserStateRecipeTool(toolName, args, deps) {
  const getReadOnly = () =>
    typeof deps.getReadOnly === 'function' ? Boolean(deps.getReadOnly()) : Boolean(deps.readOnly);
  const getIsRemoteClient = () =>
    typeof deps.getIsRemoteClient === 'function' ? Boolean(deps.getIsRemoteClient()) : Boolean(deps.isRemoteClient);
  const approvalOpts = deps.signal ? { signal: deps.signal } : undefined;
  const engine = String(args.engine || deps.engine || 'chrome')
    .trim()
    .toLowerCase();

  if (toolName === 'browser_profile_list') {
    const profiles = await listNamedProfiles(deps.dataDir, engine);
    return { engine, profiles };
  }

  if (toolName === 'browser_state_list') {
    const rawStates = await listStorageStates(deps.dataDir, engine);
    const states = [];
    for (const stName of rawStates) {
      let cookieCount = 0;
      let originCount = 0;
      let skippedOversized = false;
      try {
        const stPath = resolveStorageStatePath(deps.dataDir, engine, stName);
        const info = await stat(stPath);
        if (info.size > MAX_STATE_LIST_FILE_BYTES) {
          skippedOversized = true;
        } else {
          const parsed = await readStorageState(deps.dataDir, engine, stName);
          cookieCount = Array.isArray(parsed.cookies) ? parsed.cookies.length : 0;
          originCount = Array.isArray(parsed.origins) ? parsed.origins.length : 0;
        }
      } catch {
        // Ignore unreadable state metadata
      }
      states.push(
        skippedOversized
          ? { name: stName, cookieCount, originCount, oversized: true }
          : { name: stName, cookieCount, originCount }
      );
    }
    return { count: states.length, states };
  }

  if (toolName === 'browser_state_save') {
    if (getReadOnly()) throw new Error('Read-Only Mode is active. browser_state_save is blocked.');
    const name = String(args.name || '').trim();
    if (!isValidProfileName(name)) {
      throw new Error(
        `Invalid storage state name "${name}". Use 1-48 lowercase letters, digits, hyphens, or underscores.`
      );
    }
    await requireApprovalAndRevalidate({
      ctx: { requestApproval: deps.requestApproval },
      toolName: 'browser_state_save',
      summary: `Save storage state "${name}"`,
      opts: approvalOpts,
      getReadOnly,
    });
    let stateObj = /** @type {{ cookies?: unknown[], origins?: unknown[] } | null} */ (
      args.state && typeof args.state === 'object' ? args.state : null
    );
    if (!stateObj && deps.onCaptureStorageState) {
      stateObj = await deps.onCaptureStorageState();
    }
    if (!stateObj) {
      stateObj = { cookies: [], origins: [] };
    }
    const normalized = {
      cookies: Array.isArray(stateObj.cookies) ? stateObj.cookies : [],
      origins: Array.isArray(stateObj.origins) ? stateObj.origins : [],
    };
    await writeStorageState(deps.dataDir, engine, name, normalized);
    return {
      ok: true,
      name,
      cookieCount: normalized.cookies.length,
      originCount: normalized.origins.length,
    };
  }

  if (toolName === 'browser_state_load') {
    if (getReadOnly()) throw new Error('Read-Only Mode is active. browser_state_load is blocked.');
    const name = String(args.name || '').trim();
    if (!isValidProfileName(name)) {
      throw new Error(`Invalid storage state name "${name}".`);
    }
    await requireApprovalAndRevalidate({
      ctx: { requestApproval: deps.requestApproval },
      toolName: 'browser_state_load',
      summary: `Load storage state "${name}"`,
      opts: approvalOpts,
      getReadOnly,
    });
    const parsed = await readStorageState(deps.dataDir, engine, name);
    const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
    const origins = Array.isArray(parsed.origins) ? parsed.origins : [];
    const applied = deps.onApplyStorageState ? await deps.onApplyStorageState(name, { cookies, origins }) : false;
    return {
      ok: true,
      name,
      cookieCount: cookies.length,
      originCount: origins.length,
      applied,
    };
  }

  if (toolName === 'browser_state_export') {
    const name = String(args.name || '').trim();
    if (!isValidProfileName(name)) {
      throw new Error(`Invalid storage state name "${name}".`);
    }
    const includeSecrets = args.include_secrets === true;
    if (includeSecrets && getReadOnly()) {
      throw new Error('Read-Only Mode is active. Raw storage-state secret export is blocked.');
    }
    if (includeSecrets && getIsRemoteClient()) {
      throw new Error('Raw storage-state secret export is blocked for remote AI clients.');
    }
    if (includeSecrets) {
      await requireApprovalAndRevalidate({
        ctx: { requestApproval: deps.requestApproval },
        toolName: 'browser_state_export',
        summary: `Export raw cookies & localStorage for "${name}"`,
        opts: approvalOpts,
        getReadOnly,
        revalidate: () => {
          if (getIsRemoteClient()) {
            throw new Error('Raw storage-state secret export is blocked for remote AI clients.');
          }
        },
      });
    }
    const parsed = await readStorageState(deps.dataDir, engine, name);
    const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
    const origins = Array.isArray(parsed.origins) ? parsed.origins : [];
    const domains = [
      ...new Set(
        cookies
          .map((c) => (c && typeof c === 'object' ? String(/** @type {any} */ (c).domain || '') : ''))
          .filter(Boolean)
      ),
    ];
    const originUrls = [
      ...new Set(
        origins
          .map((o) => (o && typeof o === 'object' ? String(/** @type {any} */ (o).origin || '') : ''))
          .filter(Boolean)
      ),
    ];

    if (!includeSecrets) {
      return {
        name,
        cookieCount: cookies.length,
        originCount: origins.length,
        domains,
        origins: originUrls,
        redacted: true,
      };
    }

    return {
      name,
      cookieCount: cookies.length,
      originCount: origins.length,
      domains,
      origins: originUrls,
      redacted: false,
      state: { cookies, origins },
    };
  }

  if (toolName === 'browser_recipe_list') {
    const store = deps.recipeStore;
    if (!store) return { count: 0, recipes: [] };
    const domainFilter = typeof args.domain === 'string' ? args.domain.trim().toLowerCase() : '';
    const all = store.list();
    const filtered = domainFilter ? all.filter((r) => r.domain.toLowerCase().includes(domainFilter)) : all;
    return {
      count: filtered.length,
      recipes: filtered.map((r) => ({
        key: r.key,
        domain: r.domain,
        task: r.taskNormalized,
        stepCount: r.steps.length,
        hits: r.hits,
        updatedAt: r.updatedAt,
      })),
    };
  }

  if (toolName === 'browser_recipe_run') {
    if (getReadOnly()) throw new Error('Read-Only Mode is active. browser_recipe_run is blocked.');
    const key = String(args.key || '').trim();
    if (!key) throw new Error('Recipe key is required.');
    const store = deps.recipeStore;
    const recipe = store?.list().find((r) => r.key === key) ?? null;
    if (!recipe) throw new Error(`Browser recipe "${key}" not found.`);
    await requireApprovalAndRevalidate({
      ctx: { requestApproval: deps.requestApproval },
      toolName: 'browser_recipe_run',
      summary: `Run browser recipe "${key}"`,
      opts: approvalOpts,
      getReadOnly,
    });
    const params =
      args.params && typeof args.params === 'object' && !Array.isArray(args.params)
        ? /** @type {Record<string, unknown>} */ (args.params)
        : {};
    const selfHeal = args.self_heal_on_failure === true;
    try {
      const result = deps.onRunRecipe ? await deps.onRunRecipe(recipe, params) : { simulated: true };
      return { ok: true, key: recipe.key, stepCount: recipe.steps.length, result };
    } catch (err) {
      if (!selfHeal || !deps.onSelfHealRecipe) {
        throw err;
      }
      if (getReadOnly()) {
        throw new Error('Read-Only Mode is active. Recipe self-healing is blocked.');
      }
      await requireApprovalAndRevalidate({
        ctx: { requestApproval: deps.requestApproval },
        toolName: 'browser_recipe_run',
        summary: `Self-heal failed locator in recipe "${key}"`,
        opts: approvalOpts,
        getReadOnly,
      });
      const healErr = err instanceof Error ? err : new Error(String(err));
      const proposal = await deps.onSelfHealRecipe(recipe, healErr, params);
      return { ok: false, key: recipe.key, stepCount: recipe.steps.length, selfHealProposal: proposal };
    }
  }

  if (toolName === 'browser_recipe_delete') {
    if (getReadOnly()) throw new Error('Read-Only Mode is active. browser_recipe_delete is blocked.');
    const key = String(args.key || '').trim();
    if (!key) throw new Error('Recipe key is required.');
    await requireApprovalAndRevalidate({
      ctx: { requestApproval: deps.requestApproval },
      toolName: 'browser_recipe_delete',
      summary: `Delete browser recipe "${key}"`,
      opts: approvalOpts,
      getReadOnly,
    });
    const deleted = deps.recipeStore ? await deps.recipeStore.deleteRecipe(key) : false;
    return { ok: true, key, deleted };
  }

  throw new Error(`Unknown browser state/recipe tool "${toolName}".`);
}
