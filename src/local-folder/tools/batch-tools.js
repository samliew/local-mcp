// @ts-check
import { createFsTools } from './fs-tools.js';

/**
 * Creates tools that collapse many round trips into one call.
 *
 * @returns {import('./fs-tools.js').FolderToolDefinition[]}
 */
export function createBatchTools() {
  const editTool = createFsTools().find((t) => t.name === 'edit_file');
  if (!editTool) throw new Error('edit_file tool is required by batch_edit.');
  return [
    {
      name: 'batch_edit',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Apply edit_file operations to many files in one call (each file gets its own Undo snapshot). Stops at the first failure unless continueOnError is true.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          continueOnError: { type: 'boolean' },
          files: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              description: 'Same arguments as edit_file (mount, path, oldText/newText, edits[], startLine/endLine).',
              properties: { mount: { type: 'string' }, path: { type: 'string' } },
              required: ['path'],
            },
          },
        },
        required: ['files'],
      },
      handler: async (args, ctx) => {
        const files = Array.isArray(args.files) ? args.files : [];
        if (files.length === 0) throw new Error('files must be a non-empty array.');
        if (files.length > 50) throw new Error('batch_edit supports at most 50 files per call.');
        const continueOnError = args.continueOnError === true;
        /** @type {Array<{ path: string, ok: boolean, error?: string, result?: unknown }>} */
        const results = [];
        let failed = 0;
        for (const [i, raw] of files.entries()) {
          if (ctx.signal?.aborted) throw new Error('Request cancelled.');
          const item = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
          const itemPath = String(item.path ?? '');
          try {
            const result = await editTool.handler(item, ctx);
            results.push({ path: itemPath, ok: true, result });
          } catch (err) {
            failed += 1;
            results.push({ path: itemPath, ok: false, error: err instanceof Error ? err.message : String(err) });
            if (!continueOnError) break;
          }
          ctx.reportProgress?.(i + 1, files.length, `Edited ${itemPath}`);
        }
        return { ok: failed === 0, applied: results.length - failed, failed, results };
      },
    },
  ];
}
