// @ts-check
import { z } from 'zod';

/**
 * Zod schema for per-service Task Agent configuration.
 */
export const TaskAgentSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    fallbackEnabled: z.boolean().optional(),
    maxSteps: z.number().int().min(1).max(50).optional(),
    timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
    llmTimeoutMs: z.number().int().min(1_000).max(300_000).optional(),
    visionFallback: z.boolean().optional(),
    localFallbackOrder: z.array(z.string()).optional(),
    cloudFallbackOrder: z.array(z.string()).optional(),
  })
  .passthrough();

/**
 * Zod schema for partial `config.json` settings updates (dashboard PATCH / CLI / import).
 */
export const SettingsPatchSchema = z
  .object({
    readOnlyMode: z.boolean().optional(),
    blockInternalUrls: z.boolean().optional(),
    allowedDomains: z.array(z.string()).optional(),
    blockedDomains: z.array(z.string()).optional(),
    approvalEnabled: z.boolean().optional(),
    approvalTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
    idleTimeoutMs: z.number().int().min(0).max(86_400_000).optional(),
    tunnelProvider: z.enum(['tailscale', 'cloudflare-quick', 'cloudflare-named', 'none']).optional(),
    linkMode: z.enum(['oauth', 'token']).optional(),
    services: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

/**
 * Converts a Zod schema to a JSON Schema object suitable for MCP `tools/list` `inputSchema`.
 *
 * @param {z.ZodTypeAny} schema
 * @returns {Record<string, unknown>}
 */
export function zodToToolInputSchema(schema) {
  const json = /** @type {Record<string, unknown>} */ (z.toJSONSchema(schema));
  if (!json.type) json.type = 'object';
  return json;
}

/**
 * Validates unknown input against a Zod schema, returning `{ ok: true, data }` or `{ ok: false, error }`.
 *
 * @template T
 * @param {z.ZodType<T>} schema
 * @param {unknown} input
 * @returns {{ ok: true, data: T } | { ok: false, error: string }}
 */
export function validateWithZod(schema, input) {
  const parsed = schema.safeParse(input);
  if (parsed.success) {
    return { ok: true, data: parsed.data };
  }
  const issues = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
    .join('; ');
  return { ok: false, error: issues || 'Validation failed' };
}
