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

/**
 * Converts a standard JSON Schema node into a runtime Zod schema for MCP tool validation.
 *
 * @param {Record<string, unknown> | undefined | null} schema
 * @returns {z.ZodTypeAny}
 */
export function jsonSchemaToZod(schema) {
  if (!schema || typeof schema !== 'object') {
    return z.unknown();
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const allStrings = schema.enum.every((v) => typeof v === 'string');
    if (allStrings) {
      return z.enum(/** @type {[string, ...string[]]} */ (schema.enum));
    }
    const literals = schema.enum.map((v) => z.literal(/** @type {string | number | boolean} */ (v)));
    return literals.length === 1
      ? literals[0]
      : z.union(/** @type {[z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]} */ (/** @type {unknown} */ (literals)));
  }
  const type = schema.type;
  if (type === 'string') {
    let s = z.string();
    if (typeof schema.minLength === 'number') s = s.min(schema.minLength);
    if (typeof schema.maxLength === 'number') s = s.max(schema.maxLength);
    if (typeof schema.pattern === 'string') {
      try {
        s = s.regex(new RegExp(schema.pattern));
      } catch {
        // Ignore invalid regex patterns.
      }
    }
    return s;
  }
  if (type === 'number' || type === 'integer') {
    let n = z.number();
    if (type === 'integer') n = n.int();
    if (typeof schema.minimum === 'number') n = n.min(schema.minimum);
    if (typeof schema.maximum === 'number') n = n.max(schema.maximum);
    return n;
  }
  if (type === 'boolean') {
    return z.boolean();
  }
  if (type === 'array') {
    const itemSchema =
      schema.items && typeof schema.items === 'object'
        ? jsonSchemaToZod(/** @type {Record<string, unknown>} */ (schema.items))
        : z.unknown();
    let arr = z.array(itemSchema);
    if (typeof schema.minItems === 'number') arr = arr.min(schema.minItems);
    if (typeof schema.maxItems === 'number') arr = arr.max(schema.maxItems);
    return arr;
  }
  if (type === 'object' || schema.properties) {
    const props = /** @type {Record<string, Record<string, unknown>>} */ (
      schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
    );
    const reqSet = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
    /** @type {Record<string, z.ZodTypeAny>} */
    const shape = {};
    for (const [key, propSchema] of Object.entries(props)) {
      const base = jsonSchemaToZod(propSchema);
      shape[key] = reqSet.has(key) ? base : base.optional();
    }
    const obj = z.object(shape);
    return schema.additionalProperties === false ? obj.strict() : obj.passthrough();
  }
  return z.unknown();
}
