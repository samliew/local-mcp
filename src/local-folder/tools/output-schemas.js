// @ts-check

/**
 * JSON Schemas describing the `structuredContent` returned by selected Local Folder tools.
 * Clients that honour MCP `outputSchema` (2025-06-18+) get typed results without parsing text.
 *
 * @type {Readonly<Record<string, Record<string, unknown>>>}
 */
export const TOOL_OUTPUT_SCHEMAS = Object.freeze({
  batch_edit: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      applied: { type: 'integer' },
      failed: { type: 'integer' },
      results: { type: 'array' },
    },
    required: ['ok', 'applied', 'failed', 'results'],
  },
  read_file: {
    type: 'object',
    properties: {
      mount: { type: 'string' },
      path: { type: 'string' },
      totalLines: { type: 'integer' },
      startLine: { type: 'integer' },
      endLine: { type: 'integer' },
      truncated: { type: 'boolean' },
      nextStartLine: { type: 'integer' },
      content: { type: 'string' },
    },
    required: ['mount', 'path', 'totalLines', 'startLine', 'endLine', 'truncated', 'content'],
  },
  find_files: {
    type: 'object',
    properties: {
      mount: { type: 'string' },
      matches: { type: 'array', items: { type: 'string' } },
      nextCursor: { type: 'string' },
    },
    required: ['mount', 'matches'],
  },
  search_files: {
    type: 'object',
    properties: {
      mount: { type: 'string' },
      hits: {
        type: 'array',
        items: {
          type: 'object',
          properties: { path: { type: 'string' }, line: { type: 'integer' }, text: { type: 'string' } },
        },
      },
      engine: { type: 'string' },
      nextCursor: { type: 'string' },
    },
    required: ['mount', 'hits'],
  },
  file_outline: {
    type: 'object',
    properties: { mount: { type: 'string' }, path: { type: 'string' }, symbols: { type: 'array' } },
    required: ['mount', 'path', 'symbols'],
  },
  read_symbol: {
    type: 'object',
    properties: {
      mount: { type: 'string' },
      path: { type: 'string' },
      symbol: { type: 'string' },
      matches: { type: 'array' },
    },
    required: ['mount', 'path', 'symbol', 'matches'],
  },
  edit_file: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      path: { type: 'string' },
      snapshotId: { type: 'string' },
      diff: { type: 'string' },
    },
    required: ['ok'],
  },
});
