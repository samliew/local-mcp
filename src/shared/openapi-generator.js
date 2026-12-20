// @ts-check

/**
 * @typedef {Object} McpToolDefinition
 * @property {string} name
 * @property {string} [description]
 * @property {Record<string, unknown>} [inputSchema]
 * @property {string} [category]
 * @property {boolean} [readOnlyAllowed]
 * @property {{ readOnlyHint?: boolean, destructiveHint?: boolean, idempotentHint?: boolean, openWorldHint?: boolean }} [annotations]
 */

/**
 * @typedef {Object} GenerateOpenApiOptions
 * @property {string} serviceId
 * @property {string} serviceName
 * @property {string} [version]
 * @property {string} serverUrl
 * @property {McpToolDefinition[]} tools
 * @property {string[]} [disabledTools]
 * @property {boolean} [readOnly]
 * @property {(tool: McpToolDefinition) => boolean} [isToolAllowed]
 */

/**
 * Sanitizes a tool name into a valid OpenAPI `operationId`.
 *
 * @param {string} serviceId
 * @param {string} toolName
 * @returns {string}
 */
export function sanitizeOperationId(serviceId, toolName) {
  return `${serviceId}_${toolName}`.replace(/[^A-Za-z0-9_]/g, '_');
}

/**
 * Normalizes an MCP `inputSchema` for OpenAPI 3.1 `requestBody` embedding.
 *
 * @param {Record<string, unknown> | undefined} rawSchema
 * @returns {Record<string, unknown>}
 */
function normalizeInputSchema(rawSchema) {
  if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) {
    return { type: 'object', properties: {}, additionalProperties: true };
  }
  const copy = { ...rawSchema };
  delete copy.$schema;
  if (!copy.type) {
    copy.type = 'object';
  }
  if (copy.type === 'object' && !copy.properties) {
    copy.properties = {};
  }
  return copy;
}

/**
 * Converts live MCP tool definitions for a service into a valid OpenAPI 3.1.0 document.
 *
 * @param {GenerateOpenApiOptions} opts
 * @returns {Record<string, unknown>}
 */
export function generateOpenApiSpec(opts) {
  const {
    serviceId,
    serviceName,
    version = '1.0.0',
    serverUrl,
    tools,
    disabledTools = [],
    readOnly = false,
    isToolAllowed,
  } = opts;

  const disabledSet = new Set(disabledTools);
  /** @type {Record<string, unknown>} */
  const paths = {};

  for (const tool of tools) {
    if (!tool?.name) continue;
    if (disabledSet.has(tool.name)) continue;
    if (
      readOnly &&
      tool.readOnlyAllowed !== true &&
      (tool.annotations?.readOnlyHint === false ||
        (typeof tool.category === 'string' && tool.category !== 'read' && tool.category !== 'web'))
    ) {
      continue;
    }
    if (isToolAllowed && !isToolAllowed(tool)) continue;

    const schema = normalizeInputSchema(tool.inputSchema);
    const hasRequired = Array.isArray(schema.required) && schema.required.length > 0;
    const summary = (tool.description || tool.name).split('\n')[0].slice(0, 120);

    paths[`/${serviceId}/call/${encodeURIComponent(tool.name)}`] = {
      post: {
        operationId: sanitizeOperationId(serviceId, tool.name),
        summary,
        description: tool.description || '',
        requestBody: {
          required: hasRequired,
          content: {
            'application/json': {
              schema,
            },
          },
        },
        responses: {
          200: {
            description: 'Tool executed successfully',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    ok: { type: 'boolean' },
                    tool: { type: 'string' },
                    result: { type: 'object' },
                  },
                },
              },
            },
          },
          400: { description: 'Invalid request body or tool arguments' },
          401: { description: 'Authentication required' },
          403: { description: 'Forbidden by scope, Read-Only Mode, Per-Tool Access, or ApprovalQueue' },
          404: { description: 'OpenAPI disabled or tool not found' },
          503: { description: 'Service paused or unavailable' },
          504: { description: 'ApprovalQueue timeout' },
        },
      },
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: `local-mcp — ${serviceName}`,
      version,
      description: `OpenAPI 3.1 REST Action endpoints for the ${serviceId} MCP service.`,
    },
    servers: [{ url: serverUrl.replace(/\/+$/, '') }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Master Keyring token (lmcp_...) or OAuth 2.1 access token.',
        },
      },
    },
    paths,
  };
}
