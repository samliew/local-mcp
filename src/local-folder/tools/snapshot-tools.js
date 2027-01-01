// @ts-check
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { homedir } from 'node:os';
import { requireApprovalAndRevalidate } from '../../shared/approval-guard.js';
import { getDefaultDataDir } from '../../shared/runtime-info.js';
import { checkSecretGuard } from '../secret-guard.js';

const MAX_DIFF_PREVIEW_CHARS = 16 * 1024;

/**
 * Checks whether an absolute path resolves inside the `~/.local-mcp` data directory.
 *
 * @param {string} absPath
 * @returns {boolean}
 */
function isInsideLocalMcpDataDir(absPath) {
  const normalized = path.resolve(absPath);
  const dirs = new Set([path.resolve(homedir(), '.local-mcp'), getDefaultDataDir()]);
  for (const dataDir of dirs) {
    const rel = path.relative(dataDir, normalized);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

/**
 * Builds MCP tools for inspecting and reverting `local-folder` undo snapshots.
 *
 * @returns {import('./fs-tools.js').FolderToolDefinition[]}
 */
export function createSnapshotTools() {
  return [
    {
      name: 'snapshot_list',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'List recent file mutation snapshots recorded for 1-click Undo.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Maximum snapshots to return (1-100, default: 25).' },
          path_prefix: { type: 'string', description: 'Optional relative path prefix filter.' },
        },
      },
      handler: async (args, ctx) => {
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 25));
        const prefix = typeof args.path_prefix === 'string' ? args.path_prefix.trim().replace(/\\/g, '/') : '';
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const all = ctx.snapshots.list(100);
        const filtered = all
          .filter((rec) => {
            if (sgEnabled && checkSecretGuard(rec.relPath).blocked) return false;
            if (!prefix) return true;
            return rec.relPath.replace(/\\/g, '/').startsWith(prefix);
          })
          .slice(0, limit)
          .map((rec) => ({
            id: rec.id,
            timestamp: rec.timestamp,
            tool: rec.tool,
            mount: rec.mountName,
            path: rec.relPath,
            existedBefore: rec.existedBefore,
            byteSize: rec.byteSize,
            reverted: rec.reverted,
          }));
        return { count: filtered.length, snapshots: filtered };
      },
    },
    {
      name: 'snapshot_get',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'Inspect metadata and a bounded unified diff preview for a recorded file snapshot.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Snapshot ID returned by snapshot_list or file write tools.' },
        },
        required: ['id'],
      },
      handler: async (args, ctx) => {
        const id = String(args.id || '').trim();
        if (!id) throw new Error('Snapshot id is required.');
        const rec = ctx.snapshots.get(id);
        if (!rec) throw new Error(`Snapshot "${id}" not found.`);
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        if (sgEnabled && checkSecretGuard(rec.relPath).blocked) {
          throw new Error('Secret Guard blocked snapshot_get on sensitive path.');
        }
        const before = rec.beforeContent ?? '';
        const after = rec.afterContent ?? '';
        const diff =
          rec.beforeContent === null && rec.afterContent === null
            ? '(no text content captured)'
            : createTwoFilesPatch(rec.relPath, rec.relPath, before, after, 'before', 'after', { context: 3 }).slice(
                0,
                MAX_DIFF_PREVIEW_CHARS
              );
        return {
          id: rec.id,
          timestamp: rec.timestamp,
          tool: rec.tool,
          mount: rec.mountName,
          path: rec.relPath,
          existedBefore: rec.existedBefore,
          byteSize: rec.byteSize,
          reverted: rec.reverted,
          diff,
        };
      },
    },
    {
      name: 'snapshot_revert',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Revert a recorded file mutation snapshot after verifying mount containment.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Snapshot ID to revert.' },
          dry_run: { type: 'boolean', description: 'Preview the revert action without modifying disk.' },
          force: { type: 'boolean', description: 'Force revert even if the file changed externally.' },
        },
        required: ['id'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Read-Only Mode is active. snapshot_revert is blocked.');
        const id = String(args.id || '').trim();
        if (!id) throw new Error('Snapshot id is required.');
        const rec = ctx.snapshots.get(id);
        if (!rec) throw new Error(`Snapshot "${id}" not found.`);
        const sgEnabled = sec.secretGuardEnabled !== false;
        const shellEnabled = Boolean(sec.shellEnabled);
        const checkMovedFromGuard = (/** @type {boolean} */ enabled, /** @type {boolean} */ liveShell) => {
          if (!rec.movedFromAbs) return;
          const fromMount = ctx.mounts.listMounts().find((m) => m.name === (rec.movedFromMountName || rec.mountName));
          const fromRel = fromMount
            ? path.relative(path.resolve(fromMount.rootPath), path.resolve(rec.movedFromAbs)).replace(/\\/g, '/')
            : rec.movedFromAbs;
          const fromGuard = checkSecretGuard(fromRel, { isWrite: true, shellEnabled: liveShell, enabled });
          if (fromGuard.blocked) {
            throw new Error(
              `Secret Guard blocked snapshot_revert on original source path.${fromGuard.reason ? ` (${fromGuard.reason})` : ''}`
            );
          }
        };
        if (checkSecretGuard(rec.relPath, { isWrite: true, shellEnabled, enabled: sgEnabled }).blocked) {
          throw new Error('Secret Guard blocked snapshot_revert on sensitive path.');
        }
        checkMovedFromGuard(sgEnabled, shellEnabled);
        if (isInsideLocalMcpDataDir(rec.absPath)) {
          throw new Error('Blocked snapshot_revert inside local-mcp data directory.');
        }
        // Ensure target still resolves inside its mounted root.
        await ctx.mounts.resolvePath({ mount: rec.mountName, path: rec.relPath });

        if (args.dry_run === true) {
          const plannedAction =
            rec.tool === 'move_file' && rec.movedFromAbs ? 'moved_back' : rec.existedBefore ? 'restored' : 'deleted';
          return {
            ok: true,
            dryRun: true,
            id: rec.id,
            mount: rec.mountName,
            path: rec.relPath,
            action: plannedAction,
          };
        }

        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'snapshot_revert',
          summary: `${rec.mountName}:${rec.relPath} (${rec.id})`,
          opts: { scopeKey: `snapshot_revert:${rec.mountName}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: () => {
            const liveSec = ctx.getSecurity();
            const liveSg = liveSec.secretGuardEnabled !== false;
            const liveShell = Boolean(liveSec.shellEnabled);
            if (checkSecretGuard(rec.relPath, { isWrite: true, shellEnabled: liveShell, enabled: liveSg }).blocked) {
              throw new Error('Secret Guard blocked snapshot_revert after approval.');
            }
            checkMovedFromGuard(liveSg, liveShell);
          },
        });

        const result = await ctx.snapshots.revert(id, {
          force: Boolean(args.force),
          verifyPath: async (absPath, mountName) => {
            if (isInsideLocalMcpDataDir(absPath)) {
              throw new Error('Blocked snapshot_revert inside local-mcp data directory.');
            }
            const mount = ctx.mounts.listMounts().find((m) => m.name === mountName);
            if (!mount) {
              throw new Error(`Mount "${mountName}" is no longer mounted.`);
            }
            const rel = path.relative(path.resolve(mount.rootPath), path.resolve(absPath));
            if (rel.startsWith('..') || path.isAbsolute(rel)) {
              throw new Error('Snapshot target is outside its mounted root.');
            }
            if (typeof ctx.mounts.verifyWithinMount === 'function') {
              await ctx.mounts.verifyWithinMount(absPath, mountName);
            }
            const liveSec = ctx.getSecurity();
            if (
              checkSecretGuard(rel.replace(/\\/g, '/'), {
                isWrite: true,
                shellEnabled: Boolean(liveSec.shellEnabled),
                enabled: liveSec.secretGuardEnabled !== false,
              }).blocked
            ) {
              throw new Error('Secret Guard blocked snapshot_revert on sensitive path.');
            }
          },
        });
        return {
          ok: true,
          dryRun: false,
          id: result.id,
          mount: rec.mountName,
          path: rec.relPath,
          action: result.action,
        };
      },
    },
  ];
}
