// @ts-check
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { homedir } from 'node:os';
import { requireApprovalAndRevalidate } from '../../shared/approval-guard.js';
import { getDefaultDataDir } from '../../shared/runtime-info.js';
import { checkSecretGuard } from '../secret-guard.js';

const MAX_DIFF_PREVIEW_CHARS = 16 * 1024;

/**
 * Checks whether an absolute path resolves inside the resolved `local-mcp` data directory,
 * carving an explicit scoped exception solely for `<dataDir>/worktrees/<mount_id>/<session_id>/`.
 *
 * @param {string} absPath
 * @returns {boolean}
 */
export function isInsideLocalMcpDataDir(absPath) {
  const normalized = path.resolve(absPath);
  const dirs = new Set([path.resolve(homedir(), '.local-mcp'), getDefaultDataDir()]);
  for (const dataDir of dirs) {
    const rel = path.relative(dataDir, normalized);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      // Allow scoped ephemeral worktrees: <dataDir>/worktrees/<mount_id>/<session_id>(/...)
      const segments = rel.split(/[\\/]+/).filter(Boolean);
      if (segments.length >= 3 && segments[0] === 'worktrees' && segments[1] !== '.' && segments[2] !== '.') {
        return false;
      }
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
        const allowedMounts = new Set(ctx.mounts.listMounts().map((m) => m.name));
        const all = ctx.snapshots.list(100);
        const filtered = all
          .filter((rec) => {
            if (!allowedMounts.has(rec.mountName)) return false;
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
        const mountObj = ctx.mounts.listMounts().find((m) => m.name === rec.mountName);
        if (!mountObj) {
          throw new Error(`Mount "${rec.mountName}" is not available.`);
        }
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
        const assertWritableMounts = () => {
          const targetMount = ctx.mounts.listMounts().find((m) => m.name === rec.mountName);
          if (!targetMount) {
            throw new Error(`Mount "${rec.mountName}" is not available or no longer mounted.`);
          }
          if (targetMount.readOnly) {
            throw new Error(`Mount "${rec.mountName}" is read-only. snapshot_revert is blocked.`);
          }
          if (rec.movedFromAbs) {
            const fromMountName = rec.movedFromMountName || rec.mountName;
            const fromMount = ctx.mounts.listMounts().find((m) => m.name === fromMountName);
            if (!fromMount) {
              throw new Error(`Mount "${fromMountName}" is not available or no longer mounted.`);
            }
            if (fromMount.readOnly) {
              throw new Error(`Mount "${fromMountName}" is read-only. snapshot_revert is blocked.`);
            }
          }
        };
        assertWritableMounts();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const shellEnabled = Boolean(sec.shellEnabled);
        const checkMovedFromGuard = (/** @type {boolean} */ enabled, /** @type {boolean} */ liveShell) => {
          if (!rec.movedFromAbs) return;
          const fromMount = ctx.mounts.listMounts().find((m) => m.name === (rec.movedFromMountName || rec.mountName));
          if (!fromMount) {
            throw new Error(`Mount "${rec.movedFromMountName || rec.mountName}" is not available.`);
          }
          const fromRel = path
            .relative(path.resolve(fromMount.rootPath), path.resolve(rec.movedFromAbs))
            .replace(/\\/g, '/');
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
            assertWritableMounts();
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
              throw new Error(`Mount "${mountName}" is not available or no longer mounted.`);
            }
            if (mount.readOnly) {
              throw new Error(`Mount "${mountName}" is read-only. snapshot_revert is blocked.`);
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
    {
      name: 'folder_checkpoint_create',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Pin one or more Undo snapshots into a persisted SQLite review checkpoint.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Mount alias owning the snapshots.' },
          title: { type: 'string', description: 'Short label describing the grouped changes.' },
          snapshot_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'One or more snapshot IDs to pin in this checkpoint.',
          },
          worktree_id: { type: 'string', description: 'Optional ephemeral worktree ID.' },
        },
        required: ['mount', 'title', 'snapshot_ids'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) {
          throw new Error('Read-Only Mode is active. folder_checkpoint_create is blocked.');
        }
        const mount = String(args.mount || '').trim();
        const mountObj = ctx.mounts.listMounts().find((m) => m.name === mount);
        if (!mountObj) {
          throw new Error(`Mount "${mount}" is not available.`);
        }
        if (mountObj.readOnly) {
          throw new Error(`Mount "${mount}" is read-only. folder_checkpoint_create is blocked.`);
        }
        const title = String(args.title || '').trim();
        const snapshotIds = Array.isArray(args.snapshot_ids) ? args.snapshot_ids.map((id) => String(id)) : [];
        const worktreeId = typeof args.worktree_id === 'string' ? args.worktree_id.trim() : null;
        if (typeof ctx.snapshots.createCheckpoint !== 'function') {
          throw new Error('Review checkpoints are not supported by this SnapshotStore.');
        }
        const sgEnabled = sec.secretGuardEnabled !== false;
        const shellEnabled = Boolean(sec.shellEnabled);
        for (const snapId of snapshotIds) {
          const rec = ctx.snapshots.get(String(snapId).trim());
          if (!rec) {
            throw new Error(`Snapshot "${snapId}" not found.`);
          }
          if (rec.mountName !== mountObj.name) {
            throw new Error(`Snapshot "${snapId}" belongs to mount "${rec.mountName}", not "${mountObj.name}".`);
          }
          if (checkSecretGuard(rec.relPath, { isWrite: true, shellEnabled, enabled: sgEnabled }).blocked) {
            throw new Error(`Secret Guard blocked folder_checkpoint_create on sensitive path "${rec.relPath}".`);
          }
        }
        const ckpt = ctx.snapshots.createCheckpoint({ mount: mountObj.name, title, snapshotIds, worktreeId });
        return { ok: true, checkpoint: ckpt };
      },
    },
    {
      name: 'folder_checkpoint_list',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'List persisted SQLite review checkpoints with optional mount and status filters.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount alias filter.' },
          status: { type: 'string', enum: ['pending', 'accepted', 'reverted'] },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (typeof ctx.snapshots.listCheckpoints !== 'function') {
          return { count: 0, checkpoints: [] };
        }
        const allowedMounts = new Set(ctx.mounts.listMounts().map((m) => m.name));
        const mount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined;
        if (mount && !allowedMounts.has(mount)) {
          throw new Error(`Mount "${mount}" is not available.`);
        }
        const status =
          args.status === 'pending' || args.status === 'accepted' || args.status === 'reverted'
            ? args.status
            : undefined;
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const checkpoints = ctx.snapshots
          .listCheckpoints({ mount, status })
          .filter((ckpt) => allowedMounts.has(ckpt.mount))
          .map((ckpt) => ({
            ...ckpt,
            files: sgEnabled ? ckpt.files.filter((f) => !checkSecretGuard(f.path).blocked) : ckpt.files,
          }));
        return { count: checkpoints.length, checkpoints };
      },
    },
    {
      name: 'folder_checkpoint_resolve',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Accept or newest-first revert a pending SQLite review checkpoint.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          checkpoint_id: { type: 'string', description: 'Checkpoint ID to resolve.' },
          action: { type: 'string', enum: ['accept', 'revert'] },
          force: { type: 'boolean', description: 'Force revert even if files changed externally.' },
        },
        required: ['checkpoint_id', 'action'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const checkpointId = String(args.checkpoint_id || '').trim();
        const action = String(args.action || '').trim();
        if (!checkpointId) throw new Error('checkpoint_id is required.');
        if (action !== 'accept' && action !== 'revert') {
          throw new Error('action must be "accept" or "revert".');
        }
        const sec = ctx.getSecurity();
        if (sec.readOnly) {
          throw new Error(`Read-Only Mode is active. folder_checkpoint_resolve ${action} is blocked.`);
        }
        const ckpt = ctx.snapshots.getCheckpoint(checkpointId);
        if (!ckpt) throw new Error(`Checkpoint "${checkpointId}" not found.`);
        const mountObj = ctx.mounts.listMounts().find((m) => m.name === ckpt.mount);
        if (!mountObj) throw new Error(`Mount "${ckpt.mount}" is not available or no longer mounted.`);
        if (mountObj.readOnly) {
          throw new Error(`Mount "${ckpt.mount}" is read-only. folder_checkpoint_resolve ${action} is blocked.`);
        }
        if (action === 'accept') {
          const accepted = ctx.snapshots.acceptCheckpoint(checkpointId);
          return { ok: true, checkpoint_id: checkpointId, status: accepted.status, reverted: [] };
        }
        const sgEnabled = sec.secretGuardEnabled !== false;
        const shellEnabled = Boolean(sec.shellEnabled);
        for (const f of ckpt.files) {
          if (checkSecretGuard(f.path, { isWrite: true, shellEnabled, enabled: sgEnabled }).blocked) {
            throw new Error(`Secret Guard blocked checkpoint revert on sensitive path "${f.path}".`);
          }
          const rec = ctx.snapshots.get(f.snapshotId);
          if (rec && isInsideLocalMcpDataDir(rec.absPath)) {
            throw new Error('Blocked checkpoint revert inside local-mcp data directory.');
          }
        }

        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'folder_checkpoint_resolve',
          summary: `revert ${checkpointId} (${ckpt.files.length} snapshot(s) on ${ckpt.mount})`,
          opts: { scopeKey: `checkpoint_revert:${ckpt.mount}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: () => {
            const liveSec = ctx.getSecurity();
            const liveMount = ctx.mounts.listMounts().find((m) => m.name === ckpt.mount);
            if (!liveMount || liveMount.readOnly) {
              throw new Error(`Mount "${ckpt.mount}" became read-only or unmounted while awaiting approval.`);
            }
            const liveSg = liveSec.secretGuardEnabled !== false;
            const liveShell = Boolean(liveSec.shellEnabled);
            for (const f of ckpt.files) {
              if (checkSecretGuard(f.path, { isWrite: true, shellEnabled: liveShell, enabled: liveSg }).blocked) {
                throw new Error(`Secret Guard blocked checkpoint revert after approval on "${f.path}".`);
              }
            }
          },
        });

        const res = await ctx.snapshots.revertCheckpoint(checkpointId, {
          force: Boolean(args.force),
          verifyPath: async (absPath, mountName) => {
            if (isInsideLocalMcpDataDir(absPath)) {
              throw new Error('Blocked checkpoint revert inside local-mcp data directory.');
            }
            const liveMount = ctx.mounts.listMounts().find((m) => m.name === mountName);
            if (!liveMount) throw new Error(`Mount "${mountName}" is not available or no longer mounted.`);
            if (liveMount.readOnly) throw new Error(`Mount "${mountName}" is read-only.`);
            const rel = path.relative(path.resolve(liveMount.rootPath), path.resolve(absPath));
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
              throw new Error('Secret Guard blocked checkpoint revert on sensitive path.');
            }
          },
        });
        return {
          ok: true,
          checkpoint_id: res.checkpointId,
          status: res.status,
          reverted: res.reverted,
        };
      },
    },
  ];
}
