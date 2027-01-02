// @ts-check
import { z } from 'zod';
import { requireApprovalAndRevalidate } from '../../shared/approval-guard.js';
import { zodToToolInputSchema } from '../../shared/schemas.js';

const createWorktreeSchema = z
  .object({
    mount: z.string().min(1).describe('Source Git mount alias.'),
    branch_name: z
      .string()
      .min(1)
      .optional()
      .describe('Optional branch name to create (defaults to wt/<mount>-<session>).'),
    base_ref: z.string().min(1).optional().describe('Optional base Git ref or commit SHA (default: HEAD).'),
    session_id: z
      .string()
      .min(1)
      .optional()
      .describe('Optional session ID for collision-free wt-<mount>-<session> alias.'),
  })
  .strict();

const listWorktreesSchema = z
  .object({
    mount: z.string().min(1).optional().describe('Optional source mount filter.'),
  })
  .strict();

const diffWorktreeSchema = z
  .object({
    worktree_id: z.string().min(1).describe('Worktree identifier returned by git_worktree_create.'),
    base_ref: z
      .string()
      .min(1)
      .optional()
      .describe('Optional base ref to diff against (defaults to creation base_ref).'),
  })
  .strict();

const removeWorktreeSchema = z
  .object({
    worktree_id: z.string().min(1).describe('Worktree identifier to remove (never auto-merges).'),
    force: z.boolean().optional().describe('Force removal even with uncommitted changes (default: false).'),
    prune: z.boolean().optional().describe('Run git worktree prune on the source repo after removal (default: true).'),
  })
  .strict();

/**
 * Throws when a mount is configured read-only.
 *
 * @param {import('../mount-manager.js').FolderMount} mount
 * @param {string} toolName
 */
function assertMountWritable(mount, toolName) {
  if (mount.readOnly) {
    throw new Error(`Mount "${mount.name}" is read-only. ${toolName} is blocked.`);
  }
}

/**
 * Builds the 4 `git_worktree_*` MCP tools backed by a {@link WorktreeManager}.
 *
 * @param {{
 *   worktreeManager: import('../worktrees.js').WorktreeManager,
 * }} options
 * @returns {import('./fs-tools.js').FolderToolDefinition[]}
 */
export function createWorktreeTools(options) {
  const manager = options.worktreeManager;

  return [
    {
      name: 'git_worktree_create',
      category: 'git',
      requiredScope: 'folder:write',
      description:
        'Create an isolated ephemeral Git worktree under <dataDir>/worktrees/ mounted as wt-<mount>-<session>. Never mutates the primary checkout.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      zodSchema: createWorktreeSchema,
      inputSchema: zodToToolInputSchema(createWorktreeSchema),
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) {
          throw new Error('Read-Only Mode is active. git_worktree_create is blocked.');
        }
        const mountName = String(args.mount || '').trim();
        const mount = ctx.mounts.getMount(mountName);
        if (!mount) {
          throw new Error(`Unknown mount "${mountName}".`);
        }
        assertMountWritable(mount, 'git_worktree_create');
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'git_worktree_create',
          summary: { mount: mount.name, branch_name: args.branch_name, base_ref: args.base_ref },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: () => {
            const latest = ctx.mounts.getMount(mount.name);
            if (!latest) throw new Error(`Mount "${mount.name}" was removed while awaiting approval.`);
            assertMountWritable(latest, 'git_worktree_create');
          },
        });
        return manager.createWorktree({
          mount: mount.name,
          branch_name: typeof args.branch_name === 'string' ? args.branch_name : undefined,
          base_ref: typeof args.base_ref === 'string' ? args.base_ref : undefined,
          session_id: typeof args.session_id === 'string' ? args.session_id : undefined,
          signal: ctx.signal,
        });
      },
    },
    {
      name: 'git_worktree_list',
      category: 'git',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'List active isolated ephemeral Git worktrees managed by Local Folder.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: listWorktreesSchema,
      inputSchema: zodToToolInputSchema(listWorktreesSchema),
      handler: async (args, ctx) => {
        const allowedMounts = new Set(ctx.mounts.listMounts().map((m) => m.name));
        const filterMount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined;
        if (filterMount && !ctx.mounts.getMount(filterMount)) {
          throw new Error(`Unknown mount "${filterMount}".`);
        }
        const worktrees = manager.listWorktrees({ mount: filterMount }).filter((wt) => allowedMounts.has(wt.mount));
        return { worktrees };
      },
    },
    {
      name: 'git_worktree_diff',
      category: 'git',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'Show git status and diff against base_ref inside a managed ephemeral Git worktree.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: diffWorktreeSchema,
      inputSchema: zodToToolInputSchema(diffWorktreeSchema),
      handler: async (args, ctx) => {
        const worktreeId = String(args.worktree_id || '').trim();
        const wt = manager.getWorktree(worktreeId);
        if (!wt) {
          throw new Error(`Unknown worktree "${worktreeId}".`);
        }
        if (!ctx.mounts.getMount(wt.mount)) {
          throw new Error(`Mount "${wt.mount}" is not available.`);
        }
        return manager.diffWorktree({
          worktree_id: worktreeId,
          base_ref: typeof args.base_ref === 'string' ? args.base_ref : undefined,
          signal: ctx.signal,
        });
      },
    },
    {
      name: 'git_worktree_remove',
      category: 'git',
      requiredScope: 'folder:write',
      description: 'Remove an ephemeral Git worktree and unregister its mount (never auto-merges changes).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: removeWorktreeSchema,
      inputSchema: zodToToolInputSchema(removeWorktreeSchema),
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) {
          throw new Error('Read-Only Mode is active. git_worktree_remove is blocked.');
        }
        const worktreeId = String(args.worktree_id || '').trim();
        const wt = manager.getWorktree(worktreeId);
        if (!wt) {
          throw new Error(`Unknown worktree "${worktreeId}".`);
        }
        const parentMount = ctx.mounts.getMount(wt.mount);
        if (!parentMount) {
          throw new Error(`Mount "${wt.mount}" is not available.`);
        }
        assertMountWritable(parentMount, 'git_worktree_remove');
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'git_worktree_remove',
          summary: { worktree_id: worktreeId, mount: wt.mount, force: Boolean(args.force) },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: () => {
            if (!manager.getWorktree(worktreeId)) {
              throw new Error(`Worktree "${worktreeId}" was removed while awaiting approval.`);
            }
            const liveMount = ctx.mounts.getMount(wt.mount);
            if (!liveMount) {
              throw new Error(`Mount "${wt.mount}" is no longer available.`);
            }
            assertMountWritable(liveMount, 'git_worktree_remove');
          },
        });
        return manager.removeWorktree({
          worktree_id: worktreeId,
          force: args.force === true,
          prune: args.prune !== false,
          signal: ctx.signal,
        });
      },
    },
  ];
}
