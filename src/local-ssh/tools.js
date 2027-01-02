// @ts-check
import crypto from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { checkSecretGuard } from '../shared/secret-guard.js';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { runWithConcurrency } from '../shared/mcp-service-base.js';
import { getDefaultDataDir } from '../shared/runtime-info.js';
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
  timeout_ms: z.number().int().min(1_000).max(120_000).optional(),
});

const sshExecBatchSchema = z.object({
  hosts: z.array(z.string().min(1)).min(1).max(10),
  command: z.string().min(1),
  concurrency: z.number().int().min(1).max(5).optional(),
  timeout_ms: z.number().int().min(1_000).max(120_000).optional(),
});

const sshReadFileSchema = z.object({
  host: z.string().min(1),
  remote_path: z.string().min(1),
  max_bytes: z.number().int().min(256).max(262_144).optional(),
});

const sshListDirSchema = z.object({
  host: z.string().min(1),
  remote_path: z.string().min(1),
});

const sshUploadFileSchema = z.object({
  host: z.string().min(1),
  mount: z.string().min(1),
  local_path: z.string().min(1),
  remote_path: z.string().min(1),
});

const sshDownloadFileSchema = z.object({
  host: z.string().min(1),
  remote_path: z.string().min(1),
  mount: z.string().min(1),
  local_path: z.string().min(1),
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
  const blockedDirs = [...new Set([path.resolve(path.join(os.homedir(), '.local-mcp')), getDefaultDataDir()])];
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
 * POSIX single-quote shell escaping for remote SSH arguments.
 *
 * @param {string} val
 * @returns {string}
 */
function shQuote(val) {
  return `'${String(val).replace(/'/g, `'\\''`)}'`;
}

/**
 * Validates a remote POSIX path, rejecting NUL/control characters and empty strings.
 *
 * @param {string} raw
 * @param {{ forbidRoot?: boolean }} [opts]
 * @returns {string}
 */
function validateRemotePath(raw, opts = {}) {
  const p = String(raw || '').trim();
  if (!p) throw new Error('remotePath is required.');
  if (/[\r\n\0]/.test(p)) throw new Error('remotePath contains forbidden control characters.');
  if (opts.forbidRoot) {
    const normalized = path.posix.normalize(p);
    if (normalized === '/' || normalized === '/*' || /^\/+$/.test(normalized) || p === '.' || p === '..') {
      throw new Error('Refusing destructive operation on remote root "/".');
    }
    const segments = p.split('/');
    if (segments.includes('..')) {
      throw new Error('Refusing destructive operation on remote path containing "..".');
    }
  }
  return p;
}

/**
 * Creates the 7 MCP tools for `LocalSshService`.
 *
 * @param {{
 *   getHostStore: () => import('./host-store.js').SshHostStore,
 *   getClient: () => import('./ssh-client.js').ManagedSshClient,
 *   getTunnelManager?: () => import('./tunnel-manager.js').SshTunnelManager,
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
          timeoutMs: args.timeout_ms !== undefined ? Number(args.timeout_ms) : freshCfg.defaultTimeoutMs,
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
                timeoutMs: args.timeout_ms !== undefined ? Number(args.timeout_ms) : cfg.defaultTimeoutMs,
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
        const result = await options.getClient().sftpReadFile(host, String(args.remote_path || ''), {
          maxBytes: args.max_bytes !== undefined ? Number(args.max_bytes) : cfg.maxOutputBytes,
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
        const result = await options.getClient().sftpListDir(host, String(args.remote_path || ''), {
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
          path: String(args.local_path || ''),
        });
        await assertNotInsideLocalMcpDataDir(absPath);
        await ctx.requireApproval('ssh_upload_file', {
          host: host.name,
          mount: mount.name,
          localPath: args.local_path,
          remotePath: args.remote_path,
        });
        const { host: freshHost } = resolveAuthorisedHost(String(args.host || ''), ctx, 'files');
        const freshMounts = options.getFolderMounts?.();
        if (!freshMounts) {
          throw new Error('Local Folder mounts are required for ssh_upload_file.');
        }
        const { absPath: freshAbsPath } = await freshMounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.local_path || ''),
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
        const res = await options.getClient().sftpWriteFile(freshHost, String(args.remote_path || ''), data, {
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
          path: String(args.local_path || ''),
        });
        if (mount.readOnly) {
          throw new Error(`Mount "${mount.name}" is read-only.`);
        }
        await assertNotInsideLocalMcpDataDir(absPath);
        await ctx.requireApproval('ssh_download_file', {
          host: host.name,
          remotePath: args.remote_path,
          mount: mount.name,
          localPath: args.local_path,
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
          path: String(args.local_path || ''),
        });
        if (freshMount.readOnly) {
          throw new Error(`Mount "${freshMount.name}" is read-only.`);
        }
        await assertNotInsideLocalMcpDataDir(freshAbsPath);
        const client = options.getClient();
        const fetched =
          typeof client.sftpReadBytes === 'function'
            ? await client.sftpReadBytes(freshHost, String(args.remote_path || ''), {
                maxBytes: MAX_TRANSFER_BYTES,
                signal: ctx.signal,
              })
            : await client
                .sftpReadFile(freshHost, String(args.remote_path || ''), {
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
          path: String(args.local_path || ''),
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
          localPath: args.local_path,
          bytesWritten: fetched.bytesRead,
          truncated: false,
        };
      },
    },
    {
      name: 'ssh_tunnel_open',
      category: 'write',
      requiredScope: 'ssh:write',
      description: 'Open a strictly loopback-only (127.0.0.1) local port-forwarding tunnel to an SSH host.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string' },
          remote_host: { type: 'string', description: 'Target host on the remote side (default: 127.0.0.1).' },
          remote_port: { type: 'number', description: 'Target port on the remote side (1-65535).' },
          local_port: { type: 'number', description: 'Local loopback port (0 = ephemeral, default: 0).' },
          idle_timeout_ms: { type: 'number', description: 'Idle timeout in ms before auto-closing.' },
        },
        required: ['host', 'remote_port'],
      },
      handler: async (args, ctx) => {
        if (options.getReadOnly()) throw new Error('Read-Only Mode is active. ssh_tunnel_open is blocked.');
        const { host } = resolveAuthorisedHost(String(args.host || ''), ctx, 'commands');
        const tm = options.getTunnelManager?.();
        if (!tm) throw new Error('SSH tunnel manager is not configured.');
        const remoteHost =
          typeof args.remote_host === 'string' && args.remote_host.trim() ? args.remote_host.trim() : '127.0.0.1';
        const remotePort = Number(args.remote_port);
        if (typeof ctx?.requireApproval !== 'function') {
          throw new Error('Operation "ssh_tunnel_open" requires operator approval, but approval queue is unavailable.');
        }
        await ctx.requireApproval('ssh_tunnel_open', {
          host: host.name,
          remoteHost,
          remotePort,
          localPort: args.local_port !== undefined ? Number(args.local_port) : 0,
        });
        if (options.getReadOnly()) {
          throw new Error('Read-Only Mode became active while awaiting approval. ssh_tunnel_open aborted.');
        }
        const { host: latestHost } = resolveAuthorisedHost(String(args.host || ''), ctx, 'commands');
        return tm.openTunnel({
          hostId: latestHost.id,
          hostName: latestHost.name,
          remoteHost,
          remotePort,
          localPort: args.local_port !== undefined ? Number(args.local_port) : 0,
          idleTimeoutMs: args.idle_timeout_ms !== undefined ? Number(args.idle_timeout_ms) : undefined,
        });
      },
    },
    {
      name: 'ssh_tunnel_list',
      category: 'read',
      requiredScope: 'ssh:read',
      readOnlyAllowed: true,
      description: 'List active loopback SSH port-forwarding tunnels with byte counters and age.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const tm = options.getTunnelManager?.();
        const tunnels = tm ? tm.listTunnels() : [];
        return { count: tunnels.length, tunnels };
      },
    },
    {
      name: 'ssh_tunnel_close',
      category: 'write',
      requiredScope: 'ssh:write',
      description: 'Close an active SSH port-forwarding tunnel by tunnelId.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { tunnel_id: { type: 'string' } },
        required: ['tunnel_id'],
      },
      handler: async (args) => {
        const tm = options.getTunnelManager?.();
        const tunnelId = String(args.tunnel_id || '').trim();
        if (!tunnelId) throw new Error('tunnelId is required.');
        const closed = tm ? await tm.closeTunnel(tunnelId) : false;
        return { ok: true, tunnelId, closed };
      },
    },
    {
      name: 'ssh_remote_fs',
      category: 'write',
      requiredScope: 'ssh:write',
      description: 'Perform remote filesystem operations (stat, tail, mkdir, rm, rename) with safety and size bounds.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string' },
          action: { type: 'string', enum: ['stat', 'tail', 'mkdir', 'rm', 'rename'] },
          remote_path: { type: 'string' },
          dest_path: { type: 'string', description: 'Destination path (required for rename).' },
          lines: { type: 'number', description: 'Tail line count (1-500, default: 50).' },
        },
        required: ['host', 'action', 'remote_path'],
      },
      handler: async (args, ctx) => {
        const action = String(args.action || '').trim();
        if (!['stat', 'tail', 'mkdir', 'rm', 'rename'].includes(action)) {
          throw new Error('action must be stat, tail, mkdir, rm, or rename.');
        }
        const isWrite = action === 'mkdir' || action === 'rm' || action === 'rename';
        if (isWrite && options.getReadOnly()) {
          throw new Error(`Read-Only Mode is active. ssh_remote_fs ${action} is blocked.`);
        }
        let { host } = resolveAuthorisedHost(String(args.host || ''), ctx, isWrite ? 'files' : 'read');
        const remotePath = validateRemotePath(String(args.remote_path || ''), { forbidRoot: action === 'rm' });
        let cmd;
        if (action === 'stat') {
          cmd = `stat -- ${shQuote(remotePath)}`;
        } else if (action === 'tail') {
          const lines = Math.min(500, Math.max(1, Math.floor(Number(args.lines) || 50)));
          cmd = `tail -n ${lines} -- ${shQuote(remotePath)}`;
        } else if (action === 'mkdir') {
          cmd = `mkdir -p -- ${shQuote(remotePath)}`;
        } else if (action === 'rm') {
          cmd = `rm -rf -- ${shQuote(remotePath)}`;
        } else {
          const destPath = validateRemotePath(String(args.dest_path || ''));
          cmd = `mv -- ${shQuote(remotePath)} ${shQuote(destPath)}`;
        }
        if (isWrite) {
          if (typeof ctx?.requireApproval !== 'function') {
            throw new Error('Operation "ssh_remote_fs" requires operator approval, but approval queue is unavailable.');
          }
          await ctx.requireApproval('ssh_remote_fs', {
            host: host.name,
            action,
            remotePath,
            ...(action === 'rename' ? { destPath: String(args.dest_path || '') } : {}),
          });
          if (options.getReadOnly()) {
            throw new Error(`Read-Only Mode became active while awaiting approval. ssh_remote_fs ${action} aborted.`);
          }
          ({ host } = resolveAuthorisedHost(String(args.host || ''), ctx, 'files'));
        }
        const res = await options.getClient().execCommand(host, cmd, {
          timeoutMs: 15_000,
          maxBytes: 256 * 1024,
          signal: ctx?.signal,
        });
        onMetric(isWrite ? 'sftpWrite' : 'sftpRead');
        return {
          ok: res.exitCode === 0,
          hostId: host.id,
          action,
          remotePath,
          exitCode: res.exitCode,
          output: String(res.stdout || '').slice(0, 256 * 1024),
          stderr: String(res.stderr || '').slice(0, 8 * 1024),
        };
      },
    },
    {
      name: 'ssh_read_batch',
      category: 'read',
      requiredScope: 'ssh:read',
      readOnlyAllowed: true,
      description: 'Read up to 20 remote files concurrently over SFTP with a shared total byte budget (max 512 KiB).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          max_total_bytes: {
            type: 'number',
            description: 'Total byte cap across all files (default: 262144, max: 524288).',
          },
        },
        required: ['host', 'paths'],
      },
      handler: async (args, ctx) => {
        const { host } = resolveAuthorisedHost(String(args.host || ''), ctx, 'read');
        const paths = Array.isArray(args.paths)
          ? args.paths.map((p) => validateRemotePath(String(p || ''))).slice(0, 20)
          : [];
        if (paths.length === 0) throw new Error('paths must be a non-empty array.');
        const maxTotalBytes = Math.min(
          512 * 1024,
          Math.max(1024, Math.floor(Number(args.max_total_bytes) || 256 * 1024))
        );
        let remaining = maxTotalBytes;
        /** @type {Array<{ path: string, ok: boolean, bytes?: number, content?: string, error?: string }>} */
        const files = [];
        await runWithConcurrency(
          paths,
          4,
          async (remotePath) => {
            if (remaining <= 0) {
              files.push({ path: remotePath, ok: false, error: 'Total byte budget exhausted.' });
              return;
            }
            const reserved = Math.min(remaining, 64 * 1024);
            remaining -= reserved;
            let used = 0;
            try {
              const fetched = await options.getClient().sftpReadFile(host, remotePath, { maxBytes: reserved });
              const text = String(fetched.content ?? '');
              used = Math.min(reserved, Number(fetched.bytesRead ?? Buffer.byteLength(text, 'utf8')));
              onMetric('sftpRead');
              files.push({ path: remotePath, ok: true, bytes: used, content: text });
            } catch (err) {
              files.push({ path: remotePath, ok: false, error: err instanceof Error ? err.message : String(err) });
            } finally {
              remaining += reserved - used;
            }
          },
          { signal: ctx?.signal }
        );
        return {
          ok: true,
          hostId: host.id,
          count: files.length,
          totalBytes: maxTotalBytes - remaining,
          files,
        };
      },
    },
    {
      name: 'ssh_sync_dir',
      category: 'write',
      requiredScope: 'ssh:write',
      description:
        'Bounded directory sync (upload or download) between a mounted folder and remote SSH host with dryRun & Secret Guard.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string' },
          mount: { type: 'string' },
          local_dir: { type: 'string' },
          remote_dir: { type: 'string' },
          direction: { type: 'string', enum: ['upload', 'download'] },
          dry_run: { type: 'boolean' },
          max_files: { type: 'number', description: 'Max files to sync (1-200, default: 100).' },
          max_total_bytes: { type: 'number', description: 'Max total bytes (default: 50 MiB).' },
        },
        required: ['host', 'mount', 'local_dir', 'remote_dir', 'direction'],
      },
      handler: async (args, ctx) => {
        const dryRun = Boolean(args.dry_run);
        if (!dryRun && options.getReadOnly()) {
          throw new Error('Read-Only Mode is active. ssh_sync_dir is blocked.');
        }
        const direction = args.direction === 'download' ? 'download' : 'upload';
        let { host } = resolveAuthorisedHost(String(args.host || ''), ctx, 'files');
        const remoteDir = validateRemotePath(String(args.remote_dir || ''));
        const mounts = options.getFolderMounts?.();
        if (!mounts) throw new Error('Local Folder mounts are required for ssh_sync_dir.');
        const { absPath: localAbs, mount } = await mounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.local_dir || ''),
        });
        await assertNotInsideLocalMcpDataDir(localAbs);
        if (direction === 'download' && (mount.readOnly || options.getFolderReadOnly?.())) {
          throw new Error('Local Folder mount is read-only; cannot sync download.');
        }
        const maxFiles = Math.min(200, Math.max(1, Math.floor(Number(args.max_files) || 100)));
        const maxTotalBytes = Math.min(
          50 * 1024 * 1024,
          Math.max(1024, Math.floor(Number(args.max_total_bytes) || 50 * 1024 * 1024))
        );

        /** @type {Array<{ relPath: string, absPath: string, size: number }>} */
        const planned = [];
        /** @type {string[]} */
        const skippedSecrets = [];
        let totalBytes = 0;

        if (direction === 'upload') {
          const walk = async (/** @type {string} */ cur) => {
            const entries = await readdir(cur, { withFileTypes: true });
            for (const entry of entries) {
              if (entry.name === '.git' || entry.name === 'node_modules') continue;
              const full = path.join(cur, entry.name);
              const lst = await lstat(full);
              if (lst.isSymbolicLink()) continue;
              const rel = path.relative(localAbs, full).replace(/\\/g, '/');
              if (checkSecretGuard(rel).blocked) {
                skippedSecrets.push(rel);
                continue;
              }
              if (lst.isDirectory()) {
                await walk(full);
              } else if (lst.isFile()) {
                if (planned.length >= maxFiles || totalBytes + lst.size > maxTotalBytes) continue;
                totalBytes += lst.size;
                planned.push({ relPath: rel, absPath: full, size: lst.size });
              }
            }
          };
          await walk(localAbs);
        } else {
          const client = options.getClient();
          const walkRemote = async (/** @type {string} */ curRemote, /** @type {number} */ depth) => {
            if (depth > 6 || planned.length >= maxFiles || totalBytes >= maxTotalBytes) return;
            const listed = await client.sftpListDir(host, curRemote);
            const entries = Array.isArray(listed?.entries) ? listed.entries : [];
            for (const entry of entries) {
              const name = String(entry?.filename || '');
              if (!name || name === '.' || name === '..' || name === '.git' || name === 'node_modules') continue;
              const fullRemote = `${curRemote.replace(/\/+$/, '')}/${name}`;
              const rel = path.posix.relative(remoteDir.replace(/\/+$/, '') || '/', fullRemote);
              if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
              if (checkSecretGuard(rel).blocked) {
                skippedSecrets.push(rel);
                continue;
              }
              if (entry.isSymlink || entry.type === 'symlink') continue;
              if (entry.isDirectory || entry.type === 'dir') {
                await walkRemote(fullRemote, depth + 1);
              } else {
                const size = Math.max(0, Number(entry.size) || 0);
                if (planned.length >= maxFiles || totalBytes + size > maxTotalBytes) continue;
                totalBytes += size;
                planned.push({ relPath: rel, absPath: fullRemote, size });
              }
            }
          };
          await walkRemote(remoteDir, 0);
        }

        if (dryRun) {
          return {
            ok: true,
            dryRun: true,
            hostId: host.id,
            direction,
            fileCount: planned.length,
            totalBytes,
            files: planned.map((p) => p.relPath),
            skippedSecrets,
          };
        }

        if (typeof ctx?.requireApproval !== 'function') {
          throw new Error('Operation "ssh_sync_dir" requires operator approval, but approval queue is unavailable.');
        }
        await ctx.requireApproval('ssh_sync_dir', {
          host: host.name,
          direction,
          mount: String(args.mount || ''),
          localPath: String(args.local_dir || ''),
          remotePath: remoteDir,
          fileCount: planned.length,
          totalBytes,
        });
        if (options.getReadOnly()) {
          throw new Error('Read-Only Mode became active while awaiting approval. ssh_sync_dir aborted.');
        }
        ({ host } = resolveAuthorisedHost(String(args.host || ''), ctx, 'files'));
        await assertNotInsideLocalMcpDataDir(localAbs);
        if (direction === 'download' && (mount.readOnly || options.getFolderReadOnly?.())) {
          throw new Error('Local Folder mount became read-only while awaiting approval.');
        }

        let transferred = 0;
        let bytesTransferred = 0;
        if (direction === 'upload') {
          const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
          const createdDirs = new Set();
          /** @type {Promise<void>} */
          let mkdirChain = Promise.resolve();
          const ensureRemoteParent = async (/** @type {string} */ remoteParent) => {
            if (!remoteParent || remoteParent === '/' || remoteParent === '.' || createdDirs.has(remoteParent)) return;
            const prev = mkdirChain;
            /** @type {(value?: void) => void} */
            let release = () => {};
            mkdirChain = new Promise((r) => {
              release = r;
            });
            await prev;
            try {
              if (!createdDirs.has(remoteParent)) {
                await options.getClient().execCommand(host, `mkdir -p -- ${shQuote(remoteParent)}`, {
                  timeoutMs: 10_000,
                  signal: ctx?.signal,
                });
                createdDirs.add(remoteParent);
              }
            } finally {
              release?.();
            }
          };
          let reservedBytes = 0;
          await runWithConcurrency(
            planned,
            4,
            async (item) => {
              if (ctx?.signal?.aborted) return;
              if (checkSecretGuard(item.relPath).blocked) return;
              if (reservedBytes >= maxTotalBytes) return;
              const fh = await open(item.absPath, openFlags);
              /** @type {Buffer} */
              let data;
              let reserved = 0;
              try {
                const st = await fh.stat();
                if (!st.isFile()) return;
                const remainingBudget = maxTotalBytes - reservedBytes;
                if (remainingBudget <= 0) return;
                reserved = Math.min(remainingBudget, MAX_TRANSFER_BYTES, st.size);
                reservedBytes += reserved;
                const chunks = [];
                let offset = 0;
                while (offset < reserved) {
                  const buf = Buffer.allocUnsafe(Math.min(64 * 1024, reserved - offset));
                  const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
                  if (bytesRead <= 0) break;
                  chunks.push(buf.subarray(0, bytesRead));
                  offset += bytesRead;
                }
                data = Buffer.concat(chunks);
                reservedBytes -= reserved - data.length;
                reserved = data.length;
              } catch (err) {
                reservedBytes -= reserved;
                throw err;
              } finally {
                await fh.close();
              }
              const targetRemote = `${remoteDir.replace(/\/+$/, '')}/${item.relPath}`;
              await ensureRemoteParent(path.posix.dirname(targetRemote));
              await options.getClient().sftpWriteFile(host, targetRemote, data, { signal: ctx?.signal });
              bytesTransferred += data.length;
              transferred += 1;
              onMetric('sftpWrite');
            },
            { signal: ctx?.signal }
          );
        } else {
          const client = options.getClient();
          const writeFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
          let reservedBytes = 0;
          await runWithConcurrency(
            planned,
            4,
            async (item) => {
              if (ctx?.signal?.aborted) return;
              if (checkSecretGuard(item.relPath).blocked) return;
              const remainingBudget = maxTotalBytes - reservedBytes;
              if (remainingBudget <= 0) return;
              const readLimit = Math.min(
                remainingBudget,
                MAX_TRANSFER_BYTES,
                Math.max(1, item.size || remainingBudget)
              );
              reservedBytes += readLimit;
              let actualBytes = 0;
              try {
                const res = await client.sftpReadBytes(host, item.absPath, {
                  maxBytes: readLimit,
                  signal: ctx?.signal,
                });
                const data = Buffer.isBuffer(res) ? res : res.data;
                actualBytes = data.length;
                const targetLocal = path.resolve(localAbs, item.relPath);
                if (targetLocal !== localAbs && !targetLocal.startsWith(`${localAbs}${path.sep}`)) return;
                const targetDir = path.dirname(targetLocal);
                await mounts.verifyWithinMount(targetDir, mount.name);
                await mkdir(targetDir, { recursive: true });
                await mounts.verifyWithinMount(targetLocal, mount.name);
                const tmpPath = `${targetLocal}.${crypto.randomBytes(6).toString('hex')}.tmp`;
                /** @type {import('node:fs/promises').FileHandle | null} */
                let outFh = null;
                try {
                  outFh = await open(tmpPath, writeFlags, 0o600);
                  await outFh.writeFile(data);
                  await outFh.close();
                  outFh = null;
                  await mounts.verifyWithinMount(targetLocal, mount.name);
                  await rename(tmpPath, targetLocal);
                } catch (err) {
                  if (outFh) await outFh.close().catch(() => {});
                  await rm(tmpPath, { force: true }).catch(() => {});
                  throw err;
                }
                bytesTransferred += data.length;
                transferred += 1;
                onMetric('sftpRead');
              } finally {
                reservedBytes -= readLimit - actualBytes;
              }
            },
            { signal: ctx?.signal }
          );
        }
        return {
          ok: true,
          dryRun: false,
          hostId: host.id,
          direction,
          fileCount: transferred,
          totalBytes: bytesTransferred,
          skippedSecrets,
        };
      },
    },
  ];
}
