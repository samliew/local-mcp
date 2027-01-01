// @ts-check
/**
 * Shared `Local Automation` YAML workflow builder (placed in `src/shared/` to avoid
 * cross-service imports between `local-browser` and `local-automation`).
 */
import YAML from 'yaml';

const MAX_WORKFLOW_STEPS = 20;
const WORKFLOW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TEMPLATE_PARAM_RE = /\{\{([a-zA-Z0-9_.-]+)(?::([^}]*))?\}\}/g;

/**
 * Sanitizes an arbitrary label into a valid workflow ID matching `/^[a-z0-9][a-z0-9_-]{0,63}$/`.
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeWorkflowId(raw) {
  const slug = String(raw || 'browser-recipe')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (slug && WORKFLOW_ID_RE.test(slug)) return slug;
  return 'browser-recipe';
}

/**
 * Extracts unique `{{param}}` and `{{param:default}}` placeholders recursively from a value.
 *
 * @param {unknown} value
 * @returns {Array<{ name: string, defaultValue?: string }>}
 */
export function extractTemplateParams(value) {
  /** @type {Map<string, { name: string, defaultValue?: string }>} */
  const found = new Map();
  /** @param {unknown} node */
  const walk = (node) => {
    if (typeof node === 'string') {
      TEMPLATE_PARAM_RE.lastIndex = 0;
      let m;
      while ((m = TEMPLATE_PARAM_RE.exec(node)) !== null) {
        const name = m[1].trim();
        const def = m[2];
        if (!name || found.has(name)) continue;
        found.set(name, def !== undefined ? { name, defaultValue: def } : { name });
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === 'object') {
      for (const v of Object.values(/** @type {Record<string, unknown>} */ (node))) {
        walk(v);
      }
    }
  };
  walk(value);
  return [...found.values()];
}

/**
 * Builds a schema-valid `Local Automation` DAG workflow object and YAML string
 * from a list of captured browser steps.
 *
 * @param {{
 *   id?: string,
 *   name: string,
 *   description?: string,
 *   steps: Array<{ tool: string, arguments?: Record<string, unknown>, args?: Record<string, unknown>, match?: Record<string, unknown>, waitMs?: number }>,
 * }} input
 * @returns {{ workflow: Record<string, unknown>, yaml: string }}
 */
export function buildBrowserWorkflowYaml(input) {
  if (!input || !Array.isArray(input.steps) || input.steps.length === 0) {
    throw new Error('Cannot export workflow YAML: at least one step is required.');
  }
  const id = normalizeWorkflowId(input.id || input.name || 'browser-recipe');
  const name = String(input.name || 'Exported Browser Recipe')
    .trim()
    .slice(0, 120);
  const description = String(input.description || 'Exported deterministic browser trace workflow.')
    .trim()
    .slice(0, 600);

  const boundedSteps = input.steps.slice(0, MAX_WORKFLOW_STEPS);
  const params = extractTemplateParams(boundedSteps);
  /** @type {Record<string, { type: 'string', required: boolean, description: string, default?: string }>} */
  const inputs = {};
  for (const p of params) {
    inputs[p.name] = {
      type: 'string',
      required: p.defaultValue === undefined,
      description: `Parameter "${p.name}"`,
      ...(p.defaultValue !== undefined ? { default: p.defaultValue } : {}),
    };
  }

  const steps = boundedSteps.map((rawStep, idx) => {
    const tool = String(rawStep.tool || '').trim();
    if (!tool || tool.startsWith('automation_') || tool.startsWith('macro_')) {
      throw new Error(`Invalid workflow step tool "${tool}".`);
    }
    const baseArgs =
      rawStep.arguments && typeof rawStep.arguments === 'object'
        ? rawStep.arguments
        : rawStep.args && typeof rawStep.args === 'object'
          ? rawStep.args
          : {};
    /** @type {Record<string, unknown>} */
    const args = structuredClone(baseArgs);
    return {
      id: `step_${idx + 1}`,
      service: 'browser',
      tool,
      args,
      dependsOn: idx > 0 ? [`step_${idx}`] : [],
      onError: 'fail',
      retries: 0,
      timeoutMs: 30_000,
    };
  });

  const workflow = {
    id,
    name,
    description,
    enabled: true,
    exposeAsTool: false,
    inputs,
    steps,
  };

  return {
    workflow,
    yaml: YAML.stringify(workflow, { lineWidth: 120 }),
  };
}
