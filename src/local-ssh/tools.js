// @ts-check
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { runWithConcurrency } from '../shared/mcp-service-base.js';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { zodToToolInputSchema } from '../shared/schemas.js';

const MAX_TRANSFER_BYTES = 10 * 1024 * 1024;

const sshListHostsSchema = z.object({
  group: z.string().optional(),
  tag: z.string().optional(),
});

const sshExecSchema = z.object({
  host: z.string().min(1),
  command: z.string().min(1),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

const sshExecBatchSchema = z.object({
  hosts: z.array(z.string().min(1)).min(1).max(10),
  command: z.string().min(1),
  concurrency: z.number().int().min(1).max(5).optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

const sshReadFileSchema = z.object({
  host: z.string().min(1),
  remotePath: z.string().min(1),
  maxBytes: z.number().int().min(256).max(262_144).optional(),
});

const sshListDirSchema = z.object({
  host: z.string().min(1),
  remotePath: z.string().min(1),
});

const sshUploadFileSchema = z.object({
  host: z.string().min(1),
  mount: z.string().min(1),
  localPath: z.string().min(1),
  remotePath: z.string().min(1),
});

const sshDownloadFileSchema = z.object({
  host: z.string().min(1),
  remotePath: z.string().min(1),
  mount: z.string().min(1),
  localPath: z.string().min(1),
});

/**
 * Ensures a resolved local path is strictly outside `~/.local-mcp/`.
 *
 * @param {string} absPath
 */
async function assertNotInsideLocalMcpDataDir(absPath) {
  let candidate = path.resolve(absPath);
  try {
    candidate = await realpath(candidate);
  } catch {
    try {
      const parentReal = await realpath(path.dirname(candidate));
      candidate = path.join(parentReal, path.basename(candidate));
    } catch {
      // Keep resolved path when neither file nor parent exists yet.
    }
  }
  const blockedDirs = [path.resolve(path.join(os.homedir(), '.local-mcp'))];
  if (process.env.LOCAL_MCP_DATA_DIR && process.env.LOCAL_MCP_DATA_DIR.trim()) {
    blockedDirs.push(path.resolve(process.env.LOCAL_MCP_DATA_DIR.trim()));
  }
  for (const dir of blockedDirs) {
    let resolvedDir = dir;
    try {
      resolvedDir = await realpath(dir);
    } catch {
      // Use path.resolve if directory does not exist.
    }
    const rel = path.relative(resolvedDir, candidate);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new Error('Transfers involving the local-mcp data directory are strictly forbidden.');
    }
  }
}

/**
 * Creates the 7 MCP tools for `LocalSshService`.
 *
 * @param {{
 *   getHostStore: () => import('./host-store.js').SshHostStore,
 *   getClient: () => import('./ssh-client.js').ManagedSshClient,
 *   getReadOnly: () => boolean,
 *   isEnforceRemoteTargetOptIn: () => boolean,
 *   getFolderMounts?: () => import('../local-folder/mount-manager.js').MountManager | null,
 *   getFolderReadOnly?: () => boolean,
 *   onMetric?: (kind: 'exec' | 'sftpRead' | 'sftpWrite' | 'blocked') => void,
 * }} options
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createSshTools(options) {
  const onMetric = options.onMetric ?? (() => {});

  /**
   * Resolves and authorises a host for AI tool access.
   *
   * @param {string} hostRef
   * @param {{ isRemoteClient?: boolean }} ctx
   * @param {'commands' | 'files' | 'read'} mode
   */
  const resolveAuthorisedHost = (hostRef, ctx, mode) => {
    const store = options.getHostStore();
    const cfg = store.getSettings();
    const host = store.resolveHost(hostRef);
    if (!host || !host.enabled) {
      onMetric('blocked');
      throw new Error(`SSH host "${hostRef}" not found or disabled.`);
    }
    if (
      !isTargetAllowedForCaller(
        host,
        { isRemoteClient: Boolean(ctx.isRemoteClient) },
        { enforceRemoteTargetOptIn: options.isEnforceRemoteTargetOptIn() }
      )
    ) {
      onMetric('blocked');
      throw new Error(`SSH host "${host.name}" is not enabled for Remote MCP access.`);
    }
    if (mode === 'commands') {
      if (options.getReadOnly()) {
        onMetric('blocked');
        throw new Error('SSH command execution is blocked in Read-Only mode.');
      }
      if (!cfg.allowAiCommands || !host.allowAiCommands) {
        onMetric('blocked');
        throw new Error(
          `SSH command execution is disabled for "${host.name}". Enable both global AI Commands and per-host allowAiCommands in /ssh.`
        );
      }
    } else if (mode === 'files') {
      if (options.getReadOnly()) {
        onMetric('blocked');
        throw new Error('SSH file transfers are blocked in Read-Only mode.');
      }
      if (!cfg.allowAiFiles || !host.allowAiFiles) {
        onMetric('blocked');
        throw new Error(
          `SSH file transfer is disabled for "${host.name}". Enable both global AI Files and per-host allowAiFiles in /ssh.`
        );
      }
    } else if (mode === 'read') {
      const canCmd = cfg.allowAiCommands && host.allowAiCommands;
      const canFiles = cfg.allowAiFiles && host.allowAiFiles;
      if (!canCmd && !canFiles) {
        onMetric('blocked');
        throw new Error(
          `SSH read access is disabled for "${host.name}". Enable allowAiCommands or allowAiFiles in /ssh.`
        );
      }
    }
    return { host, cfg };
  };

  return [
    {
      name: 'ssh_list_hosts',
      category: 'read',
      readOnlyAllowed: true,
      requiredScope: 'ssh:read',
      description:
        'List enabled SSH hosts configured in Local SSH (excludes passwords, private keys, and operator notes).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: sshListHostsSchema,
      inputSchema: zodToToolInputSchema(sshListHostsSchema),
      handler: async (args, ctx) => {
        const store = options.getHostStore();
        const hosts = store.listHosts({
          forAi: true,
          isRemoteClient: Boolean(ctx.isRemoteClient),
          enforceRemoteTargetOptIn: options.isEnforceRemoteTargetOptIn(),
          group: typeof args.group === 'string' ? args.group : undefined,
          tag: typeof args.tag === 'string' ? args.tag : undefined,
        });
        return { hosts };
      },
    },
    {
      name: 'ssh_exec',
      category: 'exec',
      requiredScope: 'ssh:exec',
      description:
        'Run a single command on an approved SSH host with pinned host-key verification and 64 KiB output cap.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: sshExecSchema,
      inputSchema: zodToToolInputSchema(sshExecSchema),
      handler: async (args, ctx) => {
        const { host } = resolveAuthorisedHost(String(args.host || ''), ctx, 'commands');
        await ctx.requireApproval('ssh_exec', { host: host.name, command: args.command });
        const { host: freshHost, cfg: freshCfg } = resolveAuthorisedHost(String(args.host || ''), ctx, 'commands');
        const result = await options.getClient().execCommand(freshHost, String(args.command || ''), {
          timeoutMs: args.timeoutMs !== undefined ? Number(args.timeoutMs) : freshCfg.defaultTimeoutMs,
          maxBytes: freshCfg.maxOutputBytes,
          signal: ctx.signal,
        });
        onMetric('exec');
        return { hostId: freshHost.id, host: freshHost.name, ...result };
      },
    },
    {
      name: 'ssh_exec_batch',
      category: 'exec',
      requiredScope: 'ssh:exec',
      description: 'Run a command across up to 10 approved SSH hosts with bounded concurrency and per-host results.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: sshExecBatchSchema,
      inputSchema: zodToToolInputSchema(sshExecBatchSchema),
      handler: async (args, ctx) => {
        const hostRefs = Array.isArray(args.hosts) ? args.hosts.map((h) => String(h)) : [];
        const command = String(args.command || '');
        const concurrency = Math.min(5, Math.max(1, Number(args.concurrency) || 3));
        const resolved = hostRefs.map((ref) => resolveAuthorisedHost(ref, ctx, 'commands'));
        await ctx.requireApproval('ssh_exec_batch', {
          hosts: resolved.map((r) => r.host.name),
          command,
        });
        const freshResolved = hostRefs.map((ref) => resolveAuthorisedHost(ref, ctx, 'commands'));

        const results = await runWithConcurrency(
          freshResolved,
          concurrency,
          async ({ host, cfg }, _i, signal) => {
            try {
              const r = await options.getClient().execCommand(host, command, {
                timeoutMs: args.timeoutMs !== undefined ? Number(args.timeoutMs) : cfg.defaultTimeoutMs,
                maxBytes: cfg.maxOutputBytes,
                signal: signal ?? ctx.signal,
              });
              onMetric('exec');
              return { ok: r.exitCode === 0, hostId: host.id, host: host.name, ...r };
            } catch (err) {
              return {
                ok: false,
                hostId: host.id,
                host: host.name,
                exitCode: -1,
                stdout: '',
                stderr: err instanceof Error ? err.message : String(err),
                truncated: false,
                durationMs: 0,
              };
            }
          },
          { signal: ctx.signal }
        );
        const failedHostIds = results.filter((r) => !r.ok).map((r) => String(r.hostId));
        return {
          ok: failedHostIds.length === 0,
          total: results.length,
          succeeded: results.length - failedHostIds.length,
          failed: failedHostIds.length,
          failedHostIds,
          results,
        };
      },
    },
    {
      name: 'ssh_read_file',
      category: 'read',
      readOnlyAllowed: true,
      requiredScope: 'ssh:read',
      description: 'Read up to 64 KiB from a remote file over SFTP on an approved SSH host.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: sshReadFileSchema,
      inputSchema: zodToToolInputSchema(sshReadFileSchema),
      handler: async (args, ctx) => {
        const { host, cfg } = resolveAuthorisedHost(String(args.host || ''), ctx, 'read');
        const result = await options.getClient().sftpReadFile(host, String(args.remotePath || ''), {
          maxBytes: args.maxBytes !== undefined ? Number(args.maxBytes) : cfg.maxOutputBytes,
          signal: ctx.signal,
        });
        onMetric('sftpRead');
        return { hostId: host.id, host: host.name, ...result };
      },
    },
    {
      name: 'ssh_list_dir',
      category: 'read',
      readOnlyAllowed: true,
      requiredScope: 'ssh:read',
      description: 'List entries in a remote directory over SFTP on an approved SSH host.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: sshListDirSchema,
      inputSchema: zodToToolInputSchema(sshListDirSchema),
      handler: async (args, ctx) => {
        const { host } = resolveAuthorisedHost(String(args.host || ''), ctx, 'read');
        const result = await options.getClient().sftpListDir(host, String(args.remotePath || ''), {
          signal: ctx.signal,
        });
        onMetric('sftpRead');
        return { hostId: host.id, host: host.name, ...result };
      },
    },
    {
      name: 'ssh_upload_file',
      category: 'write',
      requiredScope: 'ssh:write',
      description:
        'Upload a file from an approved Local Folder mount to a remote SSH host over SFTP (requires approval).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: sshUploadFileSchema,
      inputSchema: zodToToolInputSchema(sshUploadFileSchema),
      handler: async (args, ctx) => {
        const { host } = resolveAuthorisedHost(String(args.host || ''), ctx, 'files');
        const mounts = options.getFolderMounts?.();
        if (!mounts) {
          throw new Error('Local Folder mounts are required for ssh_upload_file.');
        }
        const { absPath, mount } = await mounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.localPath || ''),
        });
        await assertNotInsideLocalMcpDataDir(absPath);
        await ctx.requireApproval('ssh_upload_file', {
          host: host.name,
          mount: mount.name,
          localPath: args.localPath,
          remotePath: args.remotePath,
        });
        const { host: freshHost } = resolveAuthorisedHost(String(args.host || ''), ctx, 'files');
        const freshMounts = options.getFolderMounts?.();
        if (!freshMounts) {
          throw new Error('Local Folder mounts are required for ssh_upload_file.');
        }
        const { absPath: freshAbsPath } = await freshMounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.localPath || ''),
        });
        await assertNotInsideLocalMcpDataDir(freshAbsPath);
        const fh = await open(freshAbsPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        /** @type {Buffer} */
        let data;
        try {
          const fileStat = await fh.stat();
          if (!fileStat.isFile()) {
            throw new Error('ssh_upload_file target must be a regular file.');
          }
          if (fileStat.size > MAX_TRANSFER_BYTES) {
            throw new Error(`File exceeds maximum SFTP transfer size (${MAX_TRANSFER_BYTES} bytes).`);
          }
          const maxRead = MAX_TRANSFER_BYTES + 1;
          /** @type {Buffer[]} */
          const chunks = [];
          let total = 0;
          while (total < maxRead) {
            const toRead = Math.min(64 * 1024, maxRead - total);
            const buf = Buffer.allocUnsafe(toRead);
            const { bytesRead } = await fh.read(buf, 0, toRead, null);
            if (bytesRead === 0) break;
            chunks.push(buf.subarray(0, bytesRead));
            total += bytesRead;
          }
          if (total > MAX_TRANSFER_BYTES) {
            throw new Error(`File exceeds maximum SFTP transfer size (${MAX_TRANSFER_BYTES} bytes).`);
          }
          data = Buffer.concat(chunks, total);
        } finally {
          await fh.close().catch(() => {});
        }
        const res = await options.getClient().sftpWriteFile(freshHost, String(args.remotePath || ''), data, {
          signal: ctx.signal,
        });
        onMetric('sftpWrite');
        return { ok: true, hostId: freshHost.id, host: freshHost.name, ...res };
      },
    },
    {
      name: 'ssh_download_file',
      category: 'write',
      requiredScope: 'ssh:write',
      description: 'Download a remote file over SFTP into a writable Local Folder mount (requires approval).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: sshDownloadFileSchema,
      inputSchema: zodToToolInputSchema(sshDownloadFileSchema),
      handler: async (args, ctx) => {
        const { host } = resolveAuthorisedHost(String(args.host || ''), ctx, 'files');
        if (options.getFolderReadOnly?.()) {
          throw new Error('Local Folder is in Read-Only mode; cannot write downloaded file.');
        }
        const mounts = options.getFolderMounts?.();
        if (!mounts) {
          throw new Error('Local Folder mounts are required for ssh_download_file.');
        }
        const { absPath, mount } = await mounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.localPath || ''),
        });
        if (mount.readOnly) {
          throw new Error(`Mount "${mount.name}" is read-only.`);
        }
        await assertNotInsideLocalMcpDataDir(absPath);
        await ctx.requireApproval('ssh_download_file', {
          host: host.name,
          remotePath: args.remotePath,
          mount: mount.name,
          localPath: args.localPath,
        });
        const { host: freshHost } = resolveAuthorisedHost(String(args.host || ''), ctx, 'files');
        if (options.getFolderReadOnly?.()) {
          throw new Error('Local Folder is in Read-Only mode; cannot write downloaded file.');
        }
        const freshMounts = options.getFolderMounts?.();
        if (!freshMounts) {
          throw new Error('Local Folder mounts are required for ssh_download_file.');
        }
        const { absPath: freshAbsPath, mount: freshMount } = await freshMounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.localPath || ''),
        });
        if (freshMount.readOnly) {
          throw new Error(`Mount "${freshMount.name}" is read-only.`);
        }
        await assertNotInsideLocalMcpDataDir(freshAbsPath);
        const client = options.getClient();
        const fetched =
          typeof client.sftpReadBytes === 'function'
            ? await client.sftpReadBytes(freshHost, String(args.remotePath || ''), {
                maxBytes: MAX_TRANSFER_BYTES,
                signal: ctx.signal,
              })
            : await client
                .sftpReadFile(freshHost, String(args.remotePath || ''), {
                  maxBytes: 262_144,
                  signal: ctx.signal,
                })
                .then((r) => ({
                  path: r.path,
                  data: Buffer.from(r.content, 'utf8'),
                  bytesRead: r.bytesRead,
                  truncated: r.truncated,
                }));
        if (fetched.truncated) {
          throw new Error(`Remote file exceeds maximum SFTP download size (${MAX_TRANSFER_BYTES} bytes).`);
        }
        // Re-validate mount, read-only state, and data-dir boundary immediately before writing.
        const { host: writeHost } = resolveAuthorisedHost(String(args.host || ''), ctx, 'files');
        if (options.getFolderReadOnly?.()) {
          throw new Error('Local Folder is in Read-Only mode; cannot write downloaded file.');
        }
        const writeMounts = options.getFolderMounts?.();
        if (!writeMounts) {
          throw new Error('Local Folder mounts are required for ssh_download_file.');
        }
        const { absPath: writeAbsPath, mount: writeMount } = await writeMounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.localPath || ''),
        });
        if (writeMount.readOnly) {
          throw new Error(`Mount "${writeMount.name}" is read-only.`);
        }
        await assertNotInsideLocalMcpDataDir(writeAbsPath);
        const writeFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
        const fh = await open(writeAbsPath, writeFlags, 0o600);
        try {
          await fh.writeFile(fetched.data);
        } finally {
          await fh.close();
        }
        onMetric('sftpWrite');
        return {
          ok: true,
          hostId: writeHost.id,
          host: writeHost.name,
          remotePath: fetched.path,
          mount: writeMount.name,
          localPath: args.localPath,
          bytesWritten: fetched.bytesRead,
          truncated: false,
        };
      },
    },
  ];
}
