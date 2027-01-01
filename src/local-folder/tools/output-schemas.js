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
  batch_search: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      count: { type: 'integer' },
      totalQueries: { type: 'integer' },
      truncated: { type: 'boolean' },
      maxChars: { type: 'integer' },
      results: { type: 'array' },
    },
    required: ['ok', 'count', 'totalQueries', 'truncated', 'results'],
  },
  read_slices: {
    type: 'object',
    properties: {
      outlines: { type: 'array' },
      slices: { type: 'array' },
      symbols: { type: 'array' },
      usedBytes: { type: 'integer' },
      maxBytes: { type: 'integer' },
      budgetExceeded: { type: 'boolean' },
    },
    required: ['outlines', 'slices', 'symbols', 'usedBytes', 'maxBytes', 'budgetExceeded'],
  },
  batch_stat: {
    type: 'object',
    properties: {
      entries: { type: 'array' },
    },
    required: ['entries'],
  },
  list_directories: {
    type: 'object',
    properties: {
      directories: { type: 'array' },
    },
    required: ['directories'],
  },
  git_inspect: {
    type: 'object',
    properties: {
      mount: { type: 'string' },
      status: { type: 'string' },
      diff: { type: 'string' },
      log: { type: 'string' },
      branches: { type: 'string' },
    },
    required: ['mount', 'status', 'diff', 'log'],
  },
  batch_file_ops: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      applied: { type: 'integer' },
      failed: { type: 'integer' },
      results: { type: 'array' },
    },
    required: ['ok', 'applied', 'failed', 'results'],
  },
  folder_create_preset: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      preset: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          command: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } },
          mount: { type: ['string', 'null'] },
        },
        required: ['id', 'name', 'command', 'args'],
      },
      suggested: { type: 'boolean' },
    },
    required: ['ok', 'preset', 'suggested'],
  },
  folder_run_checks: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      passed: { type: 'integer' },
      failed: { type: 'integer' },
      results: { type: 'array' },
    },
    required: ['ok', 'passed', 'failed', 'results'],
  },
  snapshot_list: {
    type: 'object',
    properties: { count: { type: 'integer' }, snapshots: { type: 'array' } },
    required: ['count', 'snapshots'],
  },
  snapshot_get: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      mount: { type: 'string' },
      path: { type: 'string' },
      diff: { type: 'string' },
      reverted: { type: 'boolean' },
    },
    required: ['id', 'mount', 'path', 'diff'],
  },
  snapshot_revert: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      id: { type: 'string' },
      action: { type: 'string' },
    },
    required: ['ok', 'id', 'action'],
  },
  archive_create: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      outputPath: { type: 'string' },
      format: { type: 'string' },
      fileCount: { type: 'integer' },
      archiveBytes: { type: 'integer' },
    },
    required: ['ok', 'mount', 'outputPath', 'fileCount'],
  },
  archive_list: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      archivePath: { type: 'string' },
      format: { type: 'string' },
      entryCount: { type: 'integer' },
      totalUncompressedBytes: { type: 'integer' },
      truncated: { type: 'boolean' },
      unsafeEntries: { type: 'array' },
      entries: { type: 'array' },
    },
    required: ['ok', 'mount', 'archivePath', 'format', 'entryCount', 'entries'],
  },
  archive_extract: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      format: { type: 'string' },
      outputDir: { type: 'string' },
      entryCount: { type: 'integer' },
      files: { type: 'array', items: { type: 'string' } },
    },
    required: ['ok', 'mount', 'outputDir', 'entryCount', 'files'],
  },
  git_blame: {
    type: 'object',
    properties: {
      mount: { type: 'string' },
      path: { type: 'string' },
      startLine: { type: 'integer' },
      endLine: { type: 'integer' },
      output: { type: 'string' },
    },
    required: ['mount', 'path', 'output'],
  },
  git_stage: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      staged: { type: 'array', items: { type: 'string' } },
    },
    required: ['ok', 'mount', 'staged'],
  },
  git_unstage: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      unstaged: { type: 'array', items: { type: 'string' } },
    },
    required: ['ok', 'mount', 'unstaged'],
  },
  git_commit: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      sha: { type: 'string' },
      output: { type: 'string' },
    },
    required: ['ok', 'mount', 'sha'],
  },
  git_checkout: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      ref: { type: 'string' },
      createBranch: { type: 'boolean' },
    },
    required: ['ok', 'mount', 'ref'],
  },
  git_stash: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      action: { type: 'string' },
      output: { type: 'string' },
    },
    required: ['ok', 'mount', 'action'],
  },
  git_diff_apply: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      mount: { type: 'string' },
      checkOnly: { type: 'boolean' },
      output: { type: 'string' },
    },
    required: ['ok', 'mount', 'checkOnly'],
  },
  git_worktree_create: {
    type: 'object',
    properties: {
      worktree_id: { type: 'string' },
      mount: { type: 'string' },
      session_id: { type: 'string' },
      branch_name: { type: 'string' },
      base_ref: { type: 'string' },
      path: { type: 'string' },
      created_at: { type: 'string' },
    },
    required: ['worktree_id', 'mount', 'session_id', 'branch_name', 'path'],
  },
  git_worktree_list: {
    type: 'object',
    properties: {
      worktrees: { type: 'array' },
    },
    required: ['worktrees'],
  },
  git_worktree_diff: {
    type: 'object',
    properties: {
      worktree_id: { type: 'string' },
      mount: { type: 'string' },
      branch_name: { type: 'string' },
      base_ref: { type: 'string' },
      status: { type: 'string' },
      diff: { type: 'string' },
    },
    required: ['worktree_id', 'mount', 'branch_name', 'base_ref', 'status', 'diff'],
  },
  git_worktree_remove: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      worktree_id: { type: 'string' },
      removed_path: { type: 'string' },
      pruned: { type: 'boolean' },
    },
    required: ['ok', 'worktree_id', 'removed_path', 'pruned'],
  },
});
