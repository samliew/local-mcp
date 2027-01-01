// @ts-check
import { z } from 'zod';

/**
 * Creates the Local Folder semantic / hybrid search tools:
 * - `semantic_search` (read-only)
 * - `index_status` (read-only)
 * - `index_rebuild` (idempotent index rebuild)
 *
 * @param {{
 *   getSemanticIndex: () => import('../semantic-index.js').MountSemanticIndex,
 * }} deps
 */
export function createSemanticSearchTools(deps) {
  const { getSemanticIndex } = deps;

  return [
    {
      name: 'semantic_search',
      title: 'Semantic & Hybrid Search',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description:
        'Search across mounted folders using BM25 full-text keyword search or hybrid BM25 + vector semantic search (when embeddings are enabled). Respects Secret Guard and .gitignore.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      zodSchema: z.object({
        query: z.string().min(1).max(1000).describe('Natural-language or keyword search query.'),
        mount: z.string().optional().describe('Optional mount name to scope the search to.'),
        mode: z
          .enum(['hybrid', 'keyword', 'vector'])
          .optional()
          .describe('Search mode (defaults to hybrid, falling back gracefully to keyword when embeddings are off).'),
        glob: z.string().optional().describe('Optional relative path glob filter (e.g., "src/**/*.js").'),
        ext: z.string().optional().describe('Optional file extension filter (e.g., ".md" or "js").'),
        limit: z.number().int().min(1).max(25).optional().describe('Maximum results to return (1-25, default 10).'),
        min_score: z.number().min(0).optional().describe('Minimum score threshold.'),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Natural-language or keyword search query.' },
          mount: { type: 'string', description: 'Optional mount name to scope the search to.' },
          mode: {
            type: 'string',
            enum: ['hybrid', 'keyword', 'vector'],
            description:
              'Search mode (defaults to hybrid, falling back gracefully to keyword when embeddings are off).',
          },
          glob: { type: 'string', description: 'Optional relative path glob filter (e.g., "src/**/*.js").' },
          ext: { type: 'string', description: 'Optional file extension filter (e.g., ".md" or "js").' },
          limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Maximum results (1-25, default 10).' },
          min_score: { type: 'number', minimum: 0, description: 'Minimum score threshold.' },
        },
        required: ['query'],
      },
      /**
       * @param {Record<string, unknown>} args
       * @param {any} ctx
       */
      handler: async (args, ctx) => {
        const index = getSemanticIndex();
        const allowedMounts =
          typeof ctx?.mounts?.listMounts === 'function'
            ? ctx.mounts.listMounts().map((/** @type {{ name: string }} */ m) => m.name)
            : undefined;
        const res = await index.search({
          query: String(args.query || ''),
          mount: typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined,
          allowedMounts,
          mode: args.mode === 'keyword' || args.mode === 'vector' || args.mode === 'hybrid' ? args.mode : 'hybrid',
          glob: typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : undefined,
          ext: typeof args.ext === 'string' && args.ext.trim() ? args.ext.trim() : undefined,
          limit: typeof args.limit === 'number' ? args.limit : 10,
          minScore: typeof args.min_score === 'number' ? args.min_score : 0,
          signal: ctx?.signal,
        });
        return {
          structuredContent: res,
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        };
      },
    },
    {
      name: 'index_status',
      title: 'Search Index Status',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description:
        'Return per-mount semantic search index counts (files, chunks, embedded chunks), embedding mode, overflow flag, and last updated timestamp.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      zodSchema: z.object({}),
      inputSchema: {
        type: 'object',
        properties: {},
      },
      /**
       * @param {Record<string, unknown>} _args
       * @param {any} ctx
       */
      handler: async (_args, ctx) => {
        const allowedMounts =
          typeof ctx?.mounts?.listMounts === 'function'
            ? ctx.mounts.listMounts().map((/** @type {{ name: string }} */ m) => m.name)
            : undefined;
        const status = getSemanticIndex().getStatus(allowedMounts ? { allowedMounts } : undefined);
        return {
          structuredContent: status,
          content: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
        };
      },
    },
    {
      name: 'index_rebuild',
      title: 'Rebuild Search Index',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description:
        'Rebuild the non-destructive local search index cache for one mount or all mounted folders. Supports cancellation via signal.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      zodSchema: z.object({
        mount: z.string().optional().describe('Optional mount name to rebuild (defaults to all mounts).'),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name to rebuild (defaults to all mounts).' },
        },
      },
      /**
       * @param {Record<string, unknown>} args
       * @param {any} ctx
       */
      handler: async (args, ctx) => {
        const index = getSemanticIndex();
        const mount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined;
        const allowedMounts =
          typeof ctx?.mounts?.listMounts === 'function'
            ? ctx.mounts.listMounts().map((/** @type {{ name: string }} */ m) => m.name)
            : undefined;
        const status = await index.rebuildAll({ mount, allowedMounts, signal: ctx?.signal });
        const payload = { rebuilt: mount || 'all', status };
        return {
          structuredContent: payload,
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      },
    },
  ];
}
