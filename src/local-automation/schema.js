// @ts-check
/**
 * Zod schemas and YAML/JSON serialization helpers for `Local Automation` workflows,
 * DAG steps, schedules, and run records.
 */
import { z } from 'zod';
import YAML from 'yaml';
import { WORKFLOW_TARGET_SERVICE_IDS } from '../shared/service-catalog.js';

export const WORKFLOW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const STEP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const MAX_WORKFLOW_STEPS = 20;
export const MAX_STEP_TIMEOUT_MS = 120_000;
export const MAX_AGENT_STEP_TIMEOUT_MS = 900_000; // 15 minutes
export const DEFAULT_STEP_TIMEOUT_MS = 30_000;
export const MAX_STEP_RETRIES = 2;
export const MAX_PARALLEL_BRANCHES = 3;
export const MAX_WORKFLOW_TIMEOUT_MS = 1_800_000; // 30 minutes
export const MAX_INTERMEDIATE_PAYLOAD_BYTES = 5 * 1024 * 1024; // 5 MiB

export const ALLOWED_TARGET_SERVICES = WORKFLOW_TARGET_SERVICE_IDS;

export const WorkflowInputSchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'object', 'array']).default('string'),
  description: z.string().max(300).optional(),
  required: z.boolean().default(false),
  default: z.unknown().optional(),
});

export const WorkflowStepSchema = z
  .object({
    id: z.string().regex(STEP_ID_RE, 'Step id must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/'),
    service: z.enum(
      /** @type {[import('../shared/service-catalog.js').ServiceId, ...import('../shared/service-catalog.js').ServiceId[]]} */ (
        ALLOWED_TARGET_SERVICES
      )
    ),
    tool: z
      .string()
      .min(1)
      .max(128)
      .refine(
        (name) => !name.startsWith('automation_') && !name.startsWith('macro_'),
        'Workflow steps cannot recursively invoke automation_* or macro_* tools.'
      ),
    args: z.record(z.string(), z.unknown()).default({}),
    dependsOn: z.array(z.string().regex(STEP_ID_RE)).max(MAX_WORKFLOW_STEPS).default([]),
    when: z.string().max(500).optional(),
    onError: z.enum(['fail', 'continue']).default('fail'),
    onErrorStepId: z.string().regex(STEP_ID_RE).optional(),
    retries: z.number().int().min(0).max(MAX_STEP_RETRIES).default(0),
    retryBackoffMs: z.number().int().min(0).max(30_000).optional(),
    forEach: z
      .object({
        items: z.string().min(1).max(300),
        maxItems: z.number().int().min(1).max(50).default(20),
        concurrency: z.number().int().min(1).max(MAX_PARALLEL_BRANCHES).default(1),
      })
      .optional(),
    timeoutMs: z.number().int().min(1000).max(MAX_AGENT_STEP_TIMEOUT_MS).default(DEFAULT_STEP_TIMEOUT_MS),
    readOnlyHint: z.boolean().optional(),
  })
  .superRefine((step, ctx) => {
    if (step.service !== 'agents' && step.timeoutMs > MAX_STEP_TIMEOUT_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Step timeoutMs cannot exceed ${MAX_STEP_TIMEOUT_MS}ms for service "${step.service}" (15m cap is scoped to "agents").`,
        path: ['timeoutMs'],
      });
    }
  });

export const WorkflowScheduleSchema = z.object({
  enabled: z.boolean().default(false),
  cron: z.string().min(1).max(120),
  timezone: z.string().min(1).max(80).default('UTC'),
  missedRunPolicy: z.enum(['skip', 'run_once']).default('skip'),
  allowUnattendedWrite: z.boolean().default(false),
  notifyOn: z.enum(['never', 'failure', 'always']).default('failure'),
});

export const WorkflowWebhookSchema = z.object({
  enabled: z.boolean().default(false),
  allowUnattendedWrite: z.boolean().default(false),
  maxPayloadBytes: z.number().int().min(1024).max(262_144).default(65_536),
  maxSkewSeconds: z.number().int().min(30).max(3600).default(300),
  requireTimestamp: z.boolean().optional(),
  notifyOn: z.enum(['never', 'failure', 'always']).default('failure'),
});

export const WorkflowFileWatchTriggerSchema = z.object({
  enabled: z.boolean().default(false),
  mount: z.string().min(1).max(120),
  glob: z.string().max(240).default('**/*'),
  events: z
    .array(z.enum(['add', 'change', 'unlink']))
    .min(1)
    .max(3)
    .default(['change']),
  debounceMs: z.number().int().min(50).max(60_000).default(1000),
  allowUnattendedWrite: z.boolean().default(false),
});

export const WorkflowDownloadCompleteTriggerSchema = z.object({
  enabled: z.boolean().default(false),
  status: z.enum(['completed', 'failed']).default('completed'),
  allowUnattendedWrite: z.boolean().default(false),
});

export const WorkflowConnectorWebhookTriggerSchema = z.object({
  enabled: z.boolean().default(false),
  connectionId: z.string().min(1).max(80),
  eventType: z.string().max(120).optional(),
  allowUnattendedWrite: z.boolean().default(false),
});

export const WorkflowTriggersSchema = z.object({
  fileWatch: WorkflowFileWatchTriggerSchema.optional(),
  downloadComplete: WorkflowDownloadCompleteTriggerSchema.optional(),
  connectorWebhook: WorkflowConnectorWebhookTriggerSchema.optional(),
});

export const WorkflowDefinitionSchema = z
  .object({
    id: z.string().regex(WORKFLOW_ID_RE, 'Workflow id must match /^[a-z0-9][a-z0-9_-]{0,63}$/'),
    name: z.string().min(1).max(120),
    description: z.string().max(600).default(''),
    enabled: z.boolean().default(true),
    exposeAsTool: z.boolean().default(false),
    allowRemoteMcp: z.boolean().optional(),
    inputs: z.record(z.string(), WorkflowInputSchema).default({}),
    steps: z.array(WorkflowStepSchema).min(1).max(MAX_WORKFLOW_STEPS),
    schedule: WorkflowScheduleSchema.nullable().optional(),
    webhook: WorkflowWebhookSchema.nullable().optional(),
    triggers: WorkflowTriggersSchema.nullable().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .superRefine((wf, ctx) => {
    const ids = new Set();
    for (let i = 0; i < wf.steps.length; i += 1) {
      const step = wf.steps[i];
      if (ids.has(step.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate step id "${step.id}".`,
          path: ['steps', i, 'id'],
        });
      }
      ids.add(step.id);
    }
    for (let i = 0; i < wf.steps.length; i += 1) {
      const step = wf.steps[i];
      for (const dep of step.dependsOn) {
        if (!ids.has(dep)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Step "${step.id}" depends on unknown step "${dep}".`,
            path: ['steps', i, 'dependsOn'],
          });
        }
        if (dep === step.id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Step "${step.id}" cannot depend on itself.`,
            path: ['steps', i, 'dependsOn'],
          });
        }
      }
      if (step.onErrorStepId) {
        if (!ids.has(step.onErrorStepId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Step "${step.id}" onErrorStepId references unknown step "${step.onErrorStepId}".`,
            path: ['steps', i, 'onErrorStepId'],
          });
        }
        if (step.onErrorStepId === step.id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Step "${step.id}" onErrorStepId cannot reference itself.`,
            path: ['steps', i, 'onErrorStepId'],
          });
        }
      }
    }
    // Verify DAG acyclicity via Kahn's algorithm
    const inDegree = new Map();
    const adj = new Map();
    for (const s of wf.steps) {
      inDegree.set(s.id, s.dependsOn.length);
      adj.set(s.id, []);
    }
    for (const s of wf.steps) {
      for (const dep of s.dependsOn) {
        if (adj.has(dep)) adj.get(dep).push(s.id);
      }
      if (s.onErrorStepId && adj.has(s.id) && ids.has(s.onErrorStepId) && s.onErrorStepId !== s.id) {
        adj.get(s.id).push(s.onErrorStepId);
        inDegree.set(s.onErrorStepId, (inDegree.get(s.onErrorStepId) ?? 0) + 1);
      }
    }
    const queue = [];
    for (const [id, deg] of inDegree.entries()) {
      if (deg === 0) queue.push(id);
    }
    let visited = 0;
    while (queue.length > 0) {
      const cur = queue.shift();
      visited += 1;
      for (const nxt of adj.get(cur) ?? []) {
        const nextDeg = (inDegree.get(nxt) ?? 1) - 1;
        inDegree.set(nxt, nextDeg);
        if (nextDeg === 0) queue.push(nxt);
      }
    }
    if (visited !== wf.steps.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Workflow steps contain a dependency cycle.',
        path: ['steps'],
      });
    }
  });

/**
 * @typedef {z.infer<typeof WorkflowStepSchema>} WorkflowStep
 * @typedef {z.infer<typeof WorkflowScheduleSchema>} WorkflowSchedule
 * @typedef {z.infer<typeof WorkflowWebhookSchema>} WorkflowWebhook
 * @typedef {z.infer<typeof WorkflowDefinitionSchema>} WorkflowDefinition
 */

/**
 * @typedef {Object} WorkflowStepResult
 * @property {string} stepId
 * @property {string} service
 * @property {string} tool
 * @property {boolean} ok
 * @property {boolean} skipped
 * @property {number} durationMs
 * @property {number} attempts
 * @property {unknown} [output]
 * @property {string} [error]
 */

/**
 * @typedef {Object} WorkflowRunRecord
 * @property {string} runId
 * @property {string} workflowId
 * @property {string} workflowName
 * @property {'manual' | 'mcp' | 'cron' | 'rest' | 'webhook' | 'file_watch' | 'download_complete' | 'connector_webhook'} trigger
 * @property {'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'} status
 * @property {string} startedAt
 * @property {string | null} finishedAt
 * @property {number} durationMs
 * @property {Record<string, WorkflowStepResult>} steps
 * @property {string | null} error
 */

/**
 * Validates and normalises a workflow definition object.
 *
 * @param {unknown} raw
 * @returns {WorkflowDefinition}
 */
export function validateWorkflowDefinition(raw) {
  return WorkflowDefinitionSchema.parse(raw);
}

/**
 * Parses a YAML or JSON workflow document and validates it against `WorkflowDefinitionSchema`.
 *
 * @param {string} rawText
 * @returns {WorkflowDefinition}
 */
export function parseWorkflowDocument(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) {
    throw new Error('Workflow document cannot be empty.');
  }
  const parsed = YAML.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Workflow document must parse to a YAML or JSON object.');
  }
  return validateWorkflowDefinition(parsed);
}

/**
 * Serialises a workflow definition to YAML or pretty JSON.
 *
 * @param {WorkflowDefinition} workflow
 * @param {'yaml' | 'json'} [format]
 * @returns {string}
 */
export function serializeWorkflowDocument(workflow, format = 'yaml') {
  if (format === 'json') {
    return `${JSON.stringify(workflow, null, 2)}\n`;
  }
  return YAML.stringify(workflow);
}
