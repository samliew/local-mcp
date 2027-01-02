// @ts-check
import { constants as fsConstants, watch } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
import { z } from 'zod';
import { createTwoFilesPatch } from 'diff';
import { requireApprovalAndRevalidate } from '../shared/approval-guard.js';
import { DEFAULT_PAGE_SIZE, paginate } from '../shared/cursor.js';
import { createPanelHtmlLoader, McpServiceBase, raceAbort } from '../shared/mcp-service-base.js';
import { validateWithZod } from '../shared/schemas.js';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { buildUntrustedTrustNotice } from '../shared/untrusted-content.js';
import { MountManager } from './mount-manager.js';
import { MountWatcherManager } from './mount-watcher.js';
import { MountSemanticIndex } from './semantic-index.js';
import { getPrompt, listPrompts } from './prompts.js';
import { completeArgument, listAllResources, parseResourceUri, readResourceContents } from './resources.js';
import { SnapshotStore } from './snapshot-store.js';
import { checkSecretGuard } from './secret-guard.js';
import { createFolderTaskAgentTools } from './task-agent.js';
import { DEFAULT_FOLDER_SEMANTIC_SEARCH_SETTINGS, DEFAULT_TASK_AGENT_SETTINGS } from '../shared/settings-store.js';
import { createBatchTools } from './tools/batch-tools.js';
import { createAstTools } from './tools/code-intel.js';
import { createDataTools } from './tools/data-tools.js';
import { createDocTools } from './tools/doc-tools.js';
import { createFsTools } from './tools/fs-tools.js';
import { createGitTools } from './tools/git-tools.js';
import { createPdfTools } from './tools/pdf-tools.js';
import { TOOL_OUTPUT_SCHEMAS } from './tools/output-schemas.js';
import { createPresetAndShellTools } from './tools/preset-shell-tools.js';
import { createSemanticSearchTools } from './tools/search-tools.js';
import { createArchiveTools } from './tools/archive-tools.js';
import { createSnapshotTools, isInsideLocalMcpDataDir } from './tools/snapshot-tools.js';
import { createWebTools } from './tools/web-tools.js';
import { createWorktreeTools } from './tools/worktree-tools.js';
import { WorktreeManager } from './worktrees.js';

export const MCP_APP_FOLDER_PANEL_URI = 'ui://local-folder/panel.html';

const loadFolderPanelHtml = createPanelHtmlLoader(import.meta.url, 'mcp-app/panel.html');

/**
 * Clean-room `Local Folder` MCP service implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Exposes multi-mount workspace file tools, read-only git tools, allowlisted presets,
 * gated shell/background jobs (OFF by default), and SSRF-protected web fetch over `/folder/mcp`.
 */
export class LocalFolderService extends McpServiceBase {
  /**
   * @param {{
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   toolsetProfile?: 'full' | 'compact',
   *   secretGuardEnabled?: boolean,
   *   requireWriteApproval?: boolean,
   *   shellEnabled?: boolean,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   approvalTimeoutMs?: number,
   *   initialMounts?: import('./mount-manager.js').FolderMount[],
   *   presets?: import('./tools/preset-shell-tools.js').CommandPreset[],
   *   addPreset?: (preset: import('./tools/preset-shell-tools.js').CommandPreset) => Promise<void> | void,
   *   onJobComplete?: (job: Omit<import('./tools/preset-shell-tools.js').BackgroundJobRecord, '_child'>) => void,
   *   disabledTools?: string[],
   *   auditLog?: import('../shared/audit-log.js').AuditLog,
   *   llmRouter?: import('../shared/llm-providers.js').LlmProviderRouter | null,
   *   getTaskAgentSettings?: () => import('../shared/settings-store.js').TaskAgentSettings,
   *   getSemanticSearchSettings?: () => import('../shared/settings-store.js').FolderSemanticSearchSettings,
   *   semanticIndexCacheDir?: string,
   *   semanticEmbedder?: ((texts: string[], opts?: { model?: string, signal?: AbortSignal }) => Promise<{ vectors: number[][], dims: number, model?: string }>) | null,
   *   snapshotDbPath?: string | null,
   *   isGlobalReadOnly?: () => boolean,
   *   isEnforceRemoteTargetOptIn?: () => boolean,
   *   enableWatcher?: boolean,
   *   watcherModule?: import('./mount-watcher.js').WatcherModuleLike | null,
   * }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'folder',
      name: 'Local Folder',
      description: 'Multi-mount local workspace files, Git, presets, and gated shell.',
      routePrefix: '/folder',
      dashboardPath: '/folder',
      scopes: ['folder:read', 'folder:write', 'folder:shell'],
      enabled: options.enabled ?? true,
      trayEnabled: options.trayEnabled ?? true,
      readOnly: options.readOnly ?? false,
      toolsetProfile: options.toolsetProfile,
      isGlobalReadOnly: options.isGlobalReadOnly,
      isEnforceRemoteTargetOptIn: options.isEnforceRemoteTargetOptIn,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
      llmRouter: options.llmRouter ?? null,
    });
    this._getTaskAgentSettings = options.getTaskAgentSettings ?? (() => DEFAULT_TASK_AGENT_SETTINGS);
    this._getSemanticSearchSettings =
      options.getSemanticSearchSettings ?? (() => ({ ...DEFAULT_FOLDER_SEMANTIC_SEARCH_SETTINGS }));

    this.secretGuardEnabled = options.secretGuardEnabled ?? true;
    this.requireWriteApproval = options.requireWriteApproval ?? false;
    this.shellEnabled = options.shellEnabled ?? false;
    this._approvalTimeoutMs = options.approvalTimeoutMs ?? 120_000;
    /** @type {'stopped' | 'running' | 'starting' | 'error' | 'paused'} */
    this.state = 'stopped';

    this._enableWatcher = options.enableWatcher ?? true;
    this.mountWatcher = new MountWatcherManager({
      getMounts: () => this.mounts.listPersistentMounts(),
      getSecretGuardEnabled: () => this.secretGuardEnabled,
      onResourceUpdated: (uri) => {
        this._broadcastResourceUpdated(uri);
      },
      onResourcesListChanged: () => {
        this.notifyResourcesListChanged();
      },
      watcherModule: this._enableWatcher ? options.watcherModule : null,
    });

    this.mounts = new MountManager(options.initialMounts ?? []);
    this.worktrees = new WorktreeManager({ mountManager: this.mounts });
    this.semanticIndex = new MountSemanticIndex({
      getMounts: () => this.mounts.listPersistentMounts(),
      getSecretGuardEnabled: () => this.secretGuardEnabled,
      getSettings: () => this._getSemanticSearchSettings(),
      llmRouter: this._llmRouter,
      cacheDir: options.semanticIndexCacheDir,
      embedder: options.semanticEmbedder ?? null,
    });
    this.mountWatcher.addChangeListener((change) => {
      this.semanticIndex.handleWatcherChange(change);
    });
    this.mounts.onChange = () => {
      const liveNames = new Set(this.mounts.listMounts().map((m) => m.name));
      for (const [uri, sub] of this._subscriptions.entries()) {
        try {
          const parsed = parseResourceUri(uri);
          if (!liveNames.has(parsed.mount)) {
            sub.close();
            this._subscriptions.delete(uri);
          }
        } catch {
          sub.close();
          this._subscriptions.delete(uri);
        }
      }
      if (this.state === 'running' && this._enableWatcher) {
        void this.mountWatcher.syncMounts();
      }
      this.notifyResourcesListChanged();
    };
    this.snapshots = new SnapshotStore({ dbPath: options.snapshotDbPath ?? null });
    /** @type {{ totalRequests: number, filesRead: number, filesWritten: number, commandsRun: number, snapshotsCreated: number, snapshotsReverted: number }} */
    this._telemetry = {
      totalRequests: 0,
      filesRead: 0,
      filesWritten: 0,
      commandsRun: 0,
      snapshotsCreated: 0,
      snapshotsReverted: 0,
    };
    const origRecord = this.snapshots.record.bind(this.snapshots);
    this.snapshots.record = (input) => {
      const rec = origRecord(input);
      this._telemetry.snapshotsCreated += 1;
      return rec;
    };
    const origRevert = this.snapshots.revert.bind(this.snapshots);
    this.snapshots.revert = async (id, opts) => {
      const res = await origRevert(id, opts);
      this._telemetry.snapshotsReverted += 1;
      return res;
    };

    /** @type {import('./tools/preset-shell-tools.js').CommandPreset[]} */
    this.presets = options.presets ? [...options.presets] : [];
    this.disabledTools = new Set(options.disabledTools ?? []);
    /** @type {Map<string, { close: () => void, localSessions?: Set<string> }>} */
    this._subscriptions = new Map();

    const {
      tools: presetShellTools,
      stopAllJobs,
      listJobsPublic,
    } = createPresetAndShellTools({
      getPresets: () => this.presets,
      addPreset: async (preset) => {
        if (options.addPreset) {
          await options.addPreset(preset);
        } else {
          this.presets.push(preset);
        }
        this.notifyToolsListChanged();
      },
      onJobComplete: options.onJobComplete,
    });
    this._stopAllJobs = stopAllJobs;
    this.listJobs = listJobsPublic;

    for (const t of [
      ...createFsTools(),
      ...createGitTools(),
      ...presetShellTools,
      ...createWebTools(),
      ...createBatchTools(),
      ...createAstTools(),
      ...createDocTools(),
      ...createDataTools(),
      ...createPdfTools(),
      ...createSnapshotTools(),
      ...createWorktreeTools({ worktreeManager: this.worktrees }),
      ...createArchiveTools(),
      ...createSemanticSearchTools({ getSemanticIndex: () => this.semanticIndex }),
      ...createFolderTaskAgentTools({
        getLlmRouter: () => this._llmRouter,
        getTaskAgentSettings: () => this._getTaskAgentSettings(),
        getReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
        getDisabledTools: () => this.disabledTools,
        getToolsMap: () => this._tools,
        buildContext: (signal, callerCtx) =>
          this._buildToolContext({
            signal,
            ...(Array.isArray(callerCtx?.scopes) ? { scopes: callerCtx.scopes } : {}),
            ...(typeof callerCtx?.isLocalhost === 'boolean' ? { isLocalhost: callerCtx.isLocalhost } : {}),
            ...(typeof callerCtx?.isRemoteClient === 'boolean' ? { isRemoteClient: callerCtx.isRemoteClient } : {}),
            ...(typeof callerCtx?.toolProfile === 'string' ? { toolProfile: callerCtx.toolProfile } : {}),
            ...(typeof callerCtx?.clientIp === 'string' ? { clientIp: callerCtx.clientIp } : {}),
          }),
        getTelemetry: () => this._telemetryTracker,
      }),
    ]) {
      this.registerTool(t);
    }

    this.registerUiResource({
      uri: MCP_APP_FOLDER_PANEL_URI,
      name: 'Local Folder & Mounts',
      title: 'Local Folder & Mounts',
      description:
        'Interactive Local Folder & Mounts panel to inspect allowed folders, browse files, and view safety status.',
      loadHtml: loadFolderPanelHtml,
    });

    const buildPanelState = (/** @type {Record<string, any>} */ ctx, /** @type {string | undefined} */ activeTab) => {
      const mounts = typeof ctx?.mounts?.listMounts === 'function' ? ctx.mounts.listMounts() : this.mounts.listMounts();
      const allowedMounts = mounts.map((/** @type {{ name: string }} */ m) => m.name);
      const rawIdx = this.semanticIndex.getStatus({ allowedMounts });
      const idxMounts = Array.isArray(rawIdx?.mounts) ? rawIdx.mounts : [];
      const indexedFiles = idxMounts.reduce((sum, m) => sum + Number(m.fileCount ?? 0), 0);
      const indexedChunks = idxMounts.reduce((sum, m) => sum + Number(m.chunkCount ?? 0), 0);
      return {
        isLocalhost: Boolean(ctx.isLocalhost),
        ...(typeof ctx.toolProfile === 'string' ? { toolProfile: ctx.toolProfile } : {}),
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        secretGuardEnabled: this.secretGuardEnabled,
        shellEnabled: this.shellEnabled,
        mounts,
        indexStatus: {
          mode: rawIdx?.embeddingsMode ?? 'keyword',
          files: indexedFiles,
          chunks: indexedChunks,
          enabled: Boolean(rawIdx?.enabled ?? true),
        },
        dashboardUrl:
          typeof ctx.dashboardUrl === 'string' && ctx.dashboardUrl
            ? `${ctx.dashboardUrl}/folder`
            : 'http://127.0.0.1:8933/folder',
        ...(activeTab ? { activeTab } : {}),
      };
    };

    this.registerTool({
      name: 'folder_open_panel',
      title: 'Local Folder & Mounts',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description:
        'Open the interactive Local Folder & Mounts panel to inspect mounted workspaces, browse files, and view safety status.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: MCP_APP_FOLDER_PANEL_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Local Folder & Mounts' },
            { type: 'global', title: 'Local Folder & Mounts' },
          ],
        },
      },
      zodSchema: z.object({
        tab: z.enum(['mounts', 'browse', 'checkpoints', 'safety']).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['mounts', 'browse', 'checkpoints', 'safety'],
            description: 'Optional initial tab to open inside the Local Folder & Mounts panel.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => buildPanelState(ctx, typeof args?.tab === 'string' ? args.tab : undefined),
    });

    this.registerTool({
      name: 'folder_app_get_state',
      title: 'Get Local Folder Panel State',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'Internal read-only state query for the Local Folder & Mounts panel.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
      zodSchema: z.object({}),
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      handler: async (_args, ctx) => buildPanelState(ctx, undefined),
    });

    this.registerTool({
      name: 'folder_app_list_dir',
      title: 'List Directory for Folder Panel',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'Internal read-only directory listing with size and mtime for the Local Folder & Mounts panel.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const listTool = this._tools.get('list_directory');
        if (!listTool) throw new Error('list_directory tool unavailable.');
        const res = /** @type {Record<string, any>} */ (await listTool.handler(args, ctx));
        const items = Array.isArray(res?.items) ? res.items : [];
        const baseRel = typeof res?.path === 'string' ? res.path : typeof args?.path === 'string' ? args.path : '';
        const resolvedBase = await ctx.mounts.resolvePath({
          mount: typeof args?.mount === 'string' ? args.mount : undefined,
          path: baseRel,
          mustExist: true,
        });
        const enriched = await Promise.all(
          items.map(async (/** @type {Record<string, any>} */ item) => {
            const name = String(item.name || '');
            const isDir = item.type === 'dir' || item.type === 'directory';
            if (!name) return item;
            try {
              const info = await stat(path.join(resolvedBase.absPath, name));
              return {
                ...item,
                size: isDir ? undefined : info.size,
                mtime: info.mtime.toISOString(),
              };
            } catch {
              return item;
            }
          })
        );
        return {
          ...res,
          items: enriched,
        };
      },
    });

    this.registerTool({
      name: 'folder_app_preview_file',
      title: 'Preview File for Folder Panel',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'Internal read-only bounded file preview for small text and Markdown files in the Folder panel.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1),
        max_bytes: z.number().int().min(256).max(65536).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          max_bytes: { type: 'integer', minimum: 256, maximum: 65536 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args?.mount === 'string' ? args.mount : undefined,
          path: String(args?.path || ''),
          mustExist: true,
        });
        const sec = ctx.getSecurity();
        const guard = checkSecretGuard(relPath, { enabled: sec.secretGuardEnabled !== false });
        if (guard.blocked) {
          throw new Error(`Access blocked by Secret Guard: ${guard.reason || relPath}`);
        }
        const info = await stat(absPath);
        if (!info.isFile()) {
          throw new Error(`Path is not a file: ${relPath}`);
        }
        const maxBytes = Math.min(65536, Math.max(256, Number(args?.max_bytes ?? 16384)));
        const toRead = Math.min(info.size, maxBytes);
        const fh = await open(absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
        try {
          const fInfo = await fh.stat();
          if (!fInfo.isFile()) {
            throw new Error(`Path is not a file: ${relPath}`);
          }
          const buf = Buffer.allocUnsafe(toRead);
          let totalRead = 0;
          while (totalRead < toRead) {
            const { bytesRead } = await fh.read(buf, totalRead, toRead - totalRead, totalRead);
            if (bytesRead === 0) break;
            totalRead += bytesRead;
          }
          const slice = buf.subarray(0, totalRead);
          if (slice.includes(0)) {
            throw new Error(`Binary file cannot be previewed: ${relPath}`);
          }
          return {
            mount: mount.name,
            path: relPath,
            size: info.size,
            mtime: info.mtime.toISOString(),
            truncated: totalRead < info.size,
            content: slice.toString('utf8'),
          };
        } finally {
          await fh.close();
        }
      },
    });

    this.registerTool({
      name: 'folder_app_search',
      title: 'Quick Search for Folder Panel',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'Internal read-only semantic/keyword search for the Local Folder & Mounts panel.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
      zodSchema: z.object({
        query: z.string().min(1).max(500),
        mount: z.string().optional(),
        limit: z.number().int().min(1).max(15).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          mount: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 15 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const allowedMounts = ctx.mounts.listMounts().map((/** @type {{ name: string }} */ m) => m.name);
        return await this.semanticIndex.search({
          query: String(args.query || ''),
          mount: typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined,
          allowedMounts,
          limit: typeof args.limit === 'number' ? args.limit : 8,
          signal: ctx?.signal,
        });
      },
    });

    this.registerTool({
      name: 'folder_app_list_checkpoints',
      title: 'List Review Checkpoints for Folder Panel',
      category: 'read',
      requiredScope: 'folder:read',
      readOnlyAllowed: true,
      description: 'Internal read-only review checkpoints list with bounded diffs for the Folder panel.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        status: z.enum(['pending', 'accepted', 'reverted']).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'accepted', 'reverted'] },
        },
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const allowedMounts = new Set(ctx.mounts.listMounts().map((/** @type {{ name: string }} */ m) => m.name));
        const mount = typeof args?.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined;
        if (mount && !allowedMounts.has(mount)) {
          throw new Error(`Mount "${mount}" is not available.`);
        }
        const status =
          args?.status === 'pending' || args?.status === 'accepted' || args?.status === 'reverted'
            ? args.status
            : undefined;
        const rawList = this.snapshots
          .listCheckpoints({ mount, status, limit: 50 })
          .filter((ckpt) => allowedMounts.has(ckpt.mount));
        const checkpoints = rawList.map((ckpt) => {
          const files = ckpt.files
            .filter((f) => !sgEnabled || !checkSecretGuard(f.path).blocked)
            .map((f) => {
              const snap = this.snapshots.get(f.snapshotId);
              const diff =
                snap && (snap.beforeContent !== null || snap.afterContent !== null)
                  ? createTwoFilesPatch(
                      f.path,
                      f.path,
                      snap.beforeContent ?? '',
                      snap.afterContent ?? '',
                      'before',
                      'after',
                      { context: 3 }
                    ).slice(0, 8192)
                  : '(no text content captured)';
              return { ...f, diff };
            });
          return { ...ckpt, files };
        });
        return { count: checkpoints.length, checkpoints, isLocalhost: Boolean(ctx.isLocalhost) };
      },
    });

    this.registerTool({
      name: 'folder_app_accept_checkpoint',
      title: 'Accept Review Checkpoint',
      category: 'write',
      requiredScope: 'folder:write',
      readOnlyAllowed: true,
      description: 'Internal Folder panel action to accept a pending review checkpoint without modifying files.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
      zodSchema: z.object({
        checkpoint_id: z.string().min(1),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          checkpoint_id: { type: 'string' },
        },
        required: ['checkpoint_id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const checkpointId = String(args.checkpoint_id || '').trim();
        const ckpt = this.snapshots.getCheckpoint(checkpointId);
        if (!ckpt) throw new Error(`Checkpoint "${checkpointId}" not found.`);
        if (!ctx.mounts.getMount(ckpt.mount)) {
          throw new Error(`Mount "${ckpt.mount}" is not available.`);
        }
        const accepted = this.snapshots.acceptCheckpoint(checkpointId);
        return { ok: true, checkpoint: accepted };
      },
    });

    this.registerTool({
      name: 'folder_app_revert_checkpoint',
      title: 'Revert Review Checkpoint',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Localhost-only Folder panel action to newest-first revert a pending review checkpoint.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
      zodSchema: z.object({
        checkpoint_id: z.string().min(1),
        force: z.boolean().optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          checkpoint_id: { type: 'string' },
          force: { type: 'boolean' },
        },
        required: ['checkpoint_id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        if (!ctx?.isLocalhost) {
          throw new Error('folder_app_revert_checkpoint is restricted to localhost callers.');
        }
        const sec = ctx.getSecurity();
        if (sec.readOnly) {
          throw new Error('Read-Only Mode is active. folder_app_revert_checkpoint is blocked.');
        }
        const checkpointId = String(args.checkpoint_id || '').trim();
        const ckpt = this.snapshots.getCheckpoint(checkpointId);
        if (!ckpt) throw new Error(`Checkpoint "${checkpointId}" not found.`);
        const mountObj = ctx.mounts.listMounts().find((/** @type {any} */ m) => m.name === ckpt.mount);
        if (!mountObj || mountObj.readOnly) {
          throw new Error(`Mount "${ckpt.mount}" is read-only or no longer mounted.`);
        }
        const sgEnabled = sec.secretGuardEnabled !== false;
        const shellEnabled = Boolean(sec.shellEnabled);
        for (const f of ckpt.files) {
          if (checkSecretGuard(f.path, { isWrite: true, shellEnabled, enabled: sgEnabled }).blocked) {
            throw new Error(`Secret Guard blocked checkpoint revert on sensitive path "${f.path}".`);
          }
          const rec = this.snapshots.get(f.snapshotId);
          if (rec && isInsideLocalMcpDataDir(rec.absPath)) {
            throw new Error('Blocked checkpoint revert inside local-mcp data directory.');
          }
        }
        await requireApprovalAndRevalidate({
          ctx,
          toolName: 'folder_app_revert_checkpoint',
          summary: `revert ${checkpointId} (${ckpt.files.length} snapshot(s) on ${ckpt.mount})`,
          opts: { scopeKey: `checkpoint_revert:${ckpt.mount}` },
          getReadOnly: () => Boolean(ctx.getSecurity().readOnly),
          revalidate: () => {
            const liveSec = ctx.getSecurity();
            const liveMount = ctx.mounts.listMounts().find((/** @type {any} */ m) => m.name === ckpt.mount);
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
        const res = await this.snapshots.revertCheckpoint(checkpointId, {
          force: Boolean(args.force),
          verifyPath: async (absPath, mountName) => {
            if (isInsideLocalMcpDataDir(absPath)) {
              throw new Error('Blocked checkpoint revert inside local-mcp data directory.');
            }
            const liveMount = ctx.mounts.listMounts().find((/** @type {any} */ m) => m.name === mountName);
            if (!liveMount || liveMount.readOnly) {
              throw new Error(`Mount "${mountName}" is read-only or no longer mounted.`);
            }
            await ctx.mounts.verifyWithinMount(absPath, mountName);
            const rel = path.relative(path.resolve(liveMount.rootPath), path.resolve(absPath)).replace(/\\/g, '/');
            const liveSec = ctx.getSecurity();
            if (
              checkSecretGuard(rel, {
                isWrite: true,
                shellEnabled: Boolean(liveSec.shellEnabled),
                enabled: liveSec.secretGuardEnabled !== false,
              }).blocked
            ) {
              throw new Error('Secret Guard blocked checkpoint revert on sensitive path.');
            }
          },
        });
        return res;
      },
    });
  }

  /** @returns {Promise<void>} */
  async start() {
    this.snapshots.open();
    this.semanticIndex.start();
    await super.start();
    await this.worktrees.pruneOrphanedWorktrees().catch(() => {});
    if (this._enableWatcher && this.enabled) {
      await this.mountWatcher.syncMounts({ restart: true }).catch(() => {});
    }
  }

  /** @returns {Promise<void>} */
  async stop() {
    for (const sub of this._subscriptions.values()) sub.close();
    this._subscriptions.clear();
    await this.semanticIndex.stop();
    await this.mountWatcher.stopAll();
    await this._stopAllJobs();
    await super.stop();
    this.snapshots.close();
    this.state = 'stopped';
  }

  /** @returns {Promise<void>} */
  async quickRestart() {
    this.snapshots.clear({ preservePinned: true });
    await super.quickRestart();
  }

  /** @returns {Promise<void>} */
  async fullRestart() {
    this.snapshots.clear({ preservePinned: true });
    await this.stop();
    await this.start();
    this.notifyToolsListChanged();
  }

  /** @returns {import('../shared/service-plugin.js').ServiceHealthStatus} */
  getStatus() {
    const watcherStatus = this.mountWatcher.getStatus();
    return {
      ...super.getStatus(),
      details: {
        mountCount: this.mounts.listMounts().length,
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        secretGuardEnabled: this.secretGuardEnabled,
        shellEnabled: this.shellEnabled,
        presetCount: this.presets.length,
        activeJobs: this.listJobs().filter((j) => j.status === 'running').length,
        watcherBackend: watcherStatus.backend,
        indexedFiles: watcherStatus.indexedFiles,
        semanticIndex: this.semanticIndex.getStatus(),
      },
    };
  }

  /**
   * Returns lightweight telemetry counters for Local Folder operations.
   *
   * @returns {{
   *   totalRequests: number,
   *   filesRead: number,
   *   filesWritten: number,
   *   commandsRun: number,
   *   snapshotsCreated: number,
   *   snapshotsReverted: number,
   *   sampleCount: number,
   *   p50Ms: number,
   *   p95Ms: number,
   *   topTools: Array<{ tool: string, count: number }>,
   * }}
   */
  getTelemetry() {
    const snap = this._telemetryTracker.getSnapshot();
    return {
      ...snap,
      ...this._telemetry,
    };
  }

  /**
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} t
   * @param {string[] | undefined} grantedScopes
   * @returns {boolean}
   */
  _isToolVisible(t, grantedScopes) {
    if (this.disabledTools.has(t.name)) return false;
    if (t.isTaskAgentTool && !this._taskAgentAvailable) return false;
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    if (effectiveReadOnly && (t.category === 'write' || t.category === 'preset' || t.category === 'shell'))
      return false;
    if (!this.shellEnabled && t.category === 'shell') return false;
    if (t.name === 'folder_run_preset' && this.presets.length === 0) return false;
    if (t.name === 'folder_run_checks' && this.presets.length === 0 && !this.shellEnabled) return false;
    if (
      grantedScopes &&
      !grantedScopes.includes(t.requiredScope) &&
      !(
        (t.name === 'folder_run_preset' || t.name === 'folder_run_checks' || t.name === 'folder_create_preset') &&
        grantedScopes.includes('folder:shell')
      )
    ) {
      return false;
    }
    return true;
  }

  /**
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} tool
   * @returns {Record<string, unknown> | undefined}
   */
  _getToolOutputSchema(tool) {
    return TOOL_OUTPUT_SCHEMAS[tool.name];
  }

  /**
   * Returns a caller-scoped MountManager view enforcing `enforceRemoteTargetOptIn` for remote clients.
   *
   * @param {{ isRemoteClient?: boolean, isLocalhost?: boolean } | undefined} caller
   * @returns {MountManager}
   */
  _getScopedMounts(caller) {
    const enforceRemote = this._isEnforceRemoteTargetOptIn();
    if (caller?.isRemoteClient && enforceRemote) {
      return /** @type {MountManager} */ (
        /** @type {unknown} */ (
          this.mounts.createScopedView(
            (m) => isTargetAllowedForCaller(m, caller, { enforceRemoteTargetOptIn: true, defaultAllow: false }),
            { deniedMessage: 'Mount is not available to remote AI clients.' }
          )
        )
      );
    }
    return this.mounts;
  }

  /**
   * @override
   * @param {string | undefined} sessionKey
   * @returns {string}
   */
  _getServerInstructions(sessionKey) {
    return buildUntrustedTrustNotice(this._getOrCreateSessionNonce(sessionKey));
  }

  /**
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, scopes?: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string, clientIp?: string, sessionKey?: string }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    const scopedMounts = this._getScopedMounts(runtime);
    return {
      mounts: scopedMounts,
      snapshots: this.snapshots,
      sessionNonce: this._getOrCreateSessionNonce(runtime.sessionKey),
      getSecurity: () => ({
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        shellEnabled: this.shellEnabled,
        secretGuardEnabled: this.secretGuardEnabled,
        requireWriteApproval: this.requireWriteApproval,
      }),
      /**
       * Requests interactive operator approval (with optional diff/structured preview) via ApprovalQueue.
       */
      requestApproval: this._createApprovalRequester(runtime, { timeoutMs: this._approvalTimeoutMs }),
      /**
       * @param {string} mountName
       * @param {{ reportProgress?: (progress: number, total?: number, message?: string) => void, signal?: AbortSignal }} [opts]
       */
      getIndexedFiles: (mountName, opts) => this.mountWatcher.getIndexedFiles(mountName, opts),
      isLocalhost: Boolean(runtime.isLocalhost),
      isRemoteClient: Boolean(runtime.isRemoteClient),
      ...(runtime.toolProfile ? { toolProfile: runtime.toolProfile } : {}),
      ...(Array.isArray(/** @type {{ scopes?: string[] }} */ (runtime).scopes)
        ? { scopes: /** @type {{ scopes?: string[] }} */ (runtime).scopes }
        : {}),
      ...(typeof runtime.clientIp === 'string' && runtime.clientIp ? { clientIp: runtime.clientIp } : {}),
      ...(runtime.signal ? { signal: runtime.signal } : {}),
      ...(runtime.progress ? { reportProgress: runtime.progress } : {}),
    };
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {{ scopes: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string }} authContext
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void, clientIp?: string, sessionKey?: string }} [runtime]
   * @returns {Promise<unknown>}
   */
  async callTool(name, args, authContext, runtime = {}) {
    const tool = this._tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool "${name}".`);
    }
    if (this.disabledTools.has(tool.name)) {
      throw new Error(`Tool "${name}" is disabled in Local Folder settings.`);
    }
    if (tool.isTaskAgentTool && this._llmRouter) {
      const ready = await this._llmRouter.hasAvailableProvider(this.id).catch(() => false);
      if (!ready) {
        throw new Error(`Task Agent is disabled or no LLM provider is available for ${this.name}.`);
      }
    }
    if (!authContext.scopes.includes(tool.requiredScope)) {
      if (!(
        (tool.name === 'folder_run_preset' ||
          tool.name === 'folder_run_checks' ||
          tool.name === 'folder_create_preset') &&
        authContext.scopes.includes('folder:shell')
      )) {
        throw new Error(`Insufficient scope: "${name}" requires "${tool.requiredScope}".`);
      }
    }
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    if (effectiveReadOnly && (tool.category === 'write' || tool.category === 'preset' || tool.category === 'shell')) {
      throw new Error(`Tool "${name}" is blocked in Read-Only mode.`);
    }
    if (!this.shellEnabled && tool.category === 'shell') {
      throw new Error(`Shell execution is disabled in Local Folder settings (tool "${name}").`);
    }
    let validatedArgs = args;
    if (tool.zodSchema) {
      const check = validateWithZod(tool.zodSchema, args);
      if (!check.ok) {
        throw new Error(`Invalid arguments for "${name}": ${check.error}`);
      }
      validatedArgs = /** @type {Record<string, unknown>} */ (check.data);
    }
    this._telemetry.totalRequests += 1;
    const authMeta =
      /** @type {{ scopes: string[], isLocalhost?: boolean, isRemoteClient?: boolean, toolProfile?: string }} */ (
        authContext
      );
    const running = this._toolLimiter.run(
      () =>
        tool.handler(
          validatedArgs,
          this._buildToolContext({
            ...runtime,
            scopes: authMeta.scopes,
            isLocalhost: Boolean(authMeta.isLocalhost),
            isRemoteClient: Boolean(authMeta.isRemoteClient ?? authMeta.isLocalhost === false),
            toolProfile: authMeta.toolProfile,
          })
        ),
      runtime.signal
    );
    const result = runtime.signal ? await raceAbort(running, runtime.signal) : await running;
    if (name === 'read_file' || name === 'read_files' || name === 'file_outline' || name === 'read_symbol') {
      this._telemetry.filesRead += 1;
    } else if (tool.category === 'write') {
      this._telemetry.filesWritten += 1;
    } else if (tool.category === 'preset' || name === 'execute_command' || name === 'start_job') {
      this._telemetry.commandsRun += 1;
    }
    return result;
  }

  /** @returns {Record<string, unknown>} */
  _getServerCapabilities() {
    return {
      tools: { listChanged: true },
      resources: { subscribe: true, listChanged: true },
      prompts: { listChanged: false },
      completions: {},
      logging: {},
    };
  }

  /**
   * @param {unknown} id
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes: string[], isRemoteClient?: boolean, isLocalhost?: boolean }} authContext
   * @param {{ sessionKey?: string }} [rpcCtx]
   * @returns {Promise<Record<string, unknown> | undefined>}
   */
  async _handleExtendedRpc(id, method, params, authContext, rpcCtx) {
    if (method === 'prompts/list') {
      if (!authContext.scopes.includes('folder:read')) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Insufficient scope: prompts require "folder:read".' },
        };
      }
      return { jsonrpc: '2.0', id, result: { prompts: listPrompts() } };
    }

    if (method === 'prompts/get') {
      if (!authContext.scopes.includes('folder:read')) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Insufficient scope: prompts require "folder:read".' },
        };
      }
      try {
        const rawArgs = /** @type {Record<string, unknown>} */ (params.arguments ?? {});
        return { jsonrpc: '2.0', id, result: getPrompt(String(params.name ?? ''), rawArgs) };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    if (method === 'resources/list' || method === 'resources/templates/list' || method === 'resources/read') {
      return this._dispatchResourceRpc(id, method, params, authContext);
    }

    if (method === 'resources/subscribe' || method === 'resources/unsubscribe') {
      return this._dispatchResourceSubscription(id, method, params, authContext, rpcCtx);
    }

    if (method === 'completion/complete') {
      return this._dispatchCompletion(id, params, authContext);
    }

    return undefined;
  }

  /**
   * @param {unknown} id
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes: string[], isRemoteClient?: boolean, isLocalhost?: boolean }} authContext
   * @returns {Promise<Record<string, unknown>>}
   */
  async _dispatchResourceRpc(id, method, params, authContext) {
    if (!authContext.scopes.includes('folder:read')) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Insufficient scope: resources require "folder:read".' },
      };
    }
    const opts = { secretGuardEnabled: this.secretGuardEnabled };
    try {
      if (method === 'resources/templates/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resourceTemplates: [
              {
                uriTemplate: 'lmcp-folder:///{mount}/{+path}',
                name: 'Mounted file or directory',
                description: 'Any non-secret file or directory inside a mounted folder.',
              },
            ],
          },
        };
      }
      const scopedMounts = this._getScopedMounts(authContext);
      if (method === 'resources/list') {
        const fileResources = await listAllResources(scopedMounts, opts);
        const all = [...fileResources, ...this._listUiResources()];
        const { page, nextCursor } = paginate(
          all,
          typeof params.cursor === 'string' ? params.cursor : undefined,
          DEFAULT_PAGE_SIZE
        );
        return { jsonrpc: '2.0', id, result: { resources: page, ...(nextCursor ? { nextCursor } : {}) } };
      }
      const uri = String(params.uri ?? '');
      const uiRes = this._readUiResource(uri);
      if (uiRes) {
        if (!uiRes.ok) {
          return { jsonrpc: '2.0', id, error: { code: uiRes.code, message: uiRes.message } };
        }
        return { jsonrpc: '2.0', id, result: { contents: uiRes.contents } };
      }
      const contents = await readResourceContents(scopedMounts, uri, opts);
      return { jsonrpc: '2.0', id, result: { contents: [contents] } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = /not found|ENOENT|does not exist/i.test(message) ? -32002 : -32602;
      return { jsonrpc: '2.0', id, error: { code, message } };
    }
  }

  /**
   * Broadcasts `notifications/resources/updated` safely: when `enforceRemoteTargetOptIn`
   * is active and the target mount is not opted into remote MCP, delivers only to
   * tracked local subscriber sessions instead of broadcasting to remote clients.
   *
   * @param {string} uri
   */
  _broadcastResourceUpdated(uri) {
    /** @type {import('./mount-manager.js').FolderMount | null} */
    let mount;
    try {
      const parsed = parseResourceUri(uri);
      mount = this.mounts.getMount(parsed.mount);
    } catch {
      return;
    }
    if (!mount) return;
    const msg = { jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } };
    if (this._isEnforceRemoteTargetOptIn() && !mount.allowRemoteMcp) {
      const localSessions = this._subscriptions.get(uri)?.localSessions;
      if (!localSessions || localSessions.size === 0) return;
      const payload = `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
      for (const sessionKey of localSessions) {
        if (this._sseManager.has(sessionKey)) {
          this._sseManager.sendFrame(sessionKey, payload);
          continue;
        }
        for (const [id] of this._sseManager.entries()) {
          const owner = this._sseManager.getOwner(id);
          if (!owner || (owner !== sessionKey && !sessionKey.startsWith(`${owner}:`))) continue;
          this._sseManager.sendFrame(id, payload);
        }
      }
      return;
    }
    this._broadcast(msg);
  }

  /**
   * @param {unknown} id
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes: string[], isRemoteClient?: boolean, isLocalhost?: boolean }} authContext
   * @param {{ sessionKey?: string }} [rpcCtx]
   * @returns {Promise<Record<string, unknown>>}
   */
  async _dispatchResourceSubscription(id, method, params, authContext, rpcCtx) {
    if (!authContext.scopes.includes('folder:read')) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Insufficient scope: resources require "folder:read".' },
      };
    }
    const uri = String(params.uri ?? '');
    if (method === 'resources/unsubscribe') {
      try {
        const parsed = parseResourceUri(uri);
        const scopedMounts = this._getScopedMounts(authContext);
        if (!scopedMounts.getMount(parsed.mount)) {
          return { jsonrpc: '2.0', id, result: {} };
        }
      } catch {
        return { jsonrpc: '2.0', id, result: {} };
      }
      this._subscriptions.get(uri)?.close();
      this._subscriptions.delete(uri);
      this.mountWatcher.unsubscribeUri(uri);
      return { jsonrpc: '2.0', id, result: {} };
    }
    try {
      const parsed = parseResourceUri(uri);
      const scopedMounts = this._getScopedMounts(authContext);
      const { absPath, relPath } = await scopedMounts.resolvePath({
        mount: parsed.mount,
        path: parsed.path,
        mustExist: true,
      });
      const sg = checkSecretGuard(relPath, { enabled: this.secretGuardEnabled });
      if (sg.blocked) {
        throw new Error(sg.reason || 'Access denied by Secret Guard.');
      }
      const isRemote = Boolean(authContext.isRemoteClient ?? authContext.isLocalhost === false);
      const localSessionKey = !isRemote && rpcCtx?.sessionKey ? rpcCtx.sessionKey : null;
      const existingSub = this._subscriptions.get(uri);
      if (existingSub) {
        if (localSessionKey) {
          existingSub.localSessions ??= new Set();
          existingSub.localSessions.add(localSessionKey);
        }
        return { jsonrpc: '2.0', id, result: {} };
      }
      const localSessions = localSessionKey ? new Set([localSessionKey]) : undefined;
      if (this.mountWatcher.isWatchingMount(parsed.mount)) {
        this.mountWatcher.subscribeUri(uri, parsed.mount, relPath);
        this._subscriptions.set(uri, {
          localSessions,
          close: () => {
            this.mountWatcher.unsubscribeUri(uri);
          },
        });
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (this._subscriptions.size >= 100) throw new Error('Too many resource subscriptions (max 100).');
      /** @type {NodeJS.Timeout | null} */
      let timer = null;
      const watcher = watch(absPath, { persistent: false }, () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          this._broadcastResourceUpdated(uri);
        }, 100);
        timer.unref?.();
      });
      /** @type {{ close: () => void, localSessions?: Set<string> }} */
      const entry = {
        localSessions,
        close: () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          watcher.close();
        },
      };
      watcher.on('error', () => {
        entry.close();
        if (this._subscriptions.get(uri) === entry) {
          this._subscriptions.delete(uri);
        }
      });
      this._subscriptions.set(uri, entry);
      return { jsonrpc: '2.0', id, result: {} };
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: err instanceof Error ? err.message : String(err) } };
    }
  }

  /**
   * @param {unknown} id
   * @param {Record<string, unknown>} params
   * @param {{ scopes: string[], isRemoteClient?: boolean, isLocalhost?: boolean }} authContext
   * @returns {Promise<Record<string, unknown>>}
   */
  async _dispatchCompletion(id, params, authContext) {
    if (!authContext.scopes.includes('folder:read')) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Insufficient scope: completion requires "folder:read".' },
      };
    }
    const arg = /** @type {{ name?: string, value?: string }} */ (params.argument ?? {});
    const context = /** @type {{ arguments?: Record<string, string> }} */ (params.context ?? {}).arguments ?? {};
    const scopedMounts = this._getScopedMounts(authContext);
    const all = await completeArgument(scopedMounts, String(arg.name ?? ''), String(arg.value ?? ''), context, {
      secretGuardEnabled: this.secretGuardEnabled,
    });
    const values = all.slice(0, 100);
    return {
      jsonrpc: '2.0',
      id,
      result: { completion: { values, total: all.length, hasMore: all.length > values.length } },
    };
  }
}
