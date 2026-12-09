// @ts-check
import crypto from 'node:crypto';
import { watch } from 'node:fs';
import zlib from 'node:zlib';
import { extractClientIp } from '../shared/rate-limiter.js';
import { TelemetryTracker } from '../shared/telemetry.js';
import { MountManager } from './mount-manager.js';
import { getPrompt, listPrompts } from './prompts.js';
import { completeArgument, listAllResources, parseResourceUri, readResourceContents } from './resources.js';
import { DEFAULT_PAGE_SIZE, paginate } from './cursor.js';
import { Semaphore } from './perf.js';
import { createBatchTools } from './tools/batch-tools.js';
import { SnapshotStore } from './snapshot-store.js';
import { createFsTools } from './tools/fs-tools.js';
import { createGitTools } from './tools/git-tools.js';
import { createPresetAndShellTools } from './tools/preset-shell-tools.js';
import { TOOL_OUTPUT_SCHEMAS } from './tools/output-schemas.js';
import { createWebTools } from './tools/web-tools.js';

/**
 * Per-request transport hooks threaded into JSON-RPC dispatch.
 *
 * @typedef {Object} RpcContext
 * @property {string} [sessionKey] Stable per-client key used to match `notifications/cancelled` to in-flight calls.
 * @property {AbortSignal} [signal] Aborted when the HTTP connection closes before a reply is sent.
 * @property {(message: Record<string, unknown>) => void} [notify] Pushes a server notification to the requesting client.
 */

/**
 * Rejects as soon as `signal` aborts, otherwise settles with `promise`.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
function raceAbort(promise, signal) {
  promise.catch(() => {});
  if (signal.aborted) return Promise.reject(new Error('Request cancelled.'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('Request cancelled.'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

/** MCP logging levels (RFC 5424), least to most severe. */
const LOG_LEVELS = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'];

/** MCP protocol revisions this server can speak, newest first. */
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/**
 * Reads an HTTP request body up to `maxBytes`.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (/** @type {Error | null} */ err, /** @type {string} */ value = '') => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        finish(new Error('JSON-RPC payload too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    req.on('close', () => {
      if (!settled) finish(new Error('Client disconnected before completing JSON-RPC body'));
    });
  });
}

/**
 * Clean-room `Local Folder` MCP service implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Exposes multi-mount workspace file tools, read-only git tools, allowlisted presets,
 * gated shell/background jobs (OFF by default), and SSRF-protected web fetch over `/folder/mcp`.
 */
export class LocalFolderService {
  /**
   * @param {{
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   secretGuardEnabled?: boolean,
   *   shellEnabled?: boolean,
   *   initialMounts?: import('./mount-manager.js').FolderMount[],
   *   presets?: import('./tools/preset-shell-tools.js').CommandPreset[],
   *   disabledTools?: string[],
   *   auditLog?: import('../shared/audit-log.js').AuditLog,
   *   snapshotDbPath?: string | null,
   *   isGlobalReadOnly?: () => boolean,
   * }} [options]
   */
  constructor(options = {}) {
    this.id = 'folder';
    this.name = 'Local Folder';
    this.description = 'Multi-mount local workspace files, Git, presets, and gated shell.';
    this.routePrefix = '/folder';
    this.dashboardPath = '/folder';
    this.scopes = ['folder:read', 'folder:write', 'folder:shell'];

    this.enabled = options.enabled ?? true;
    this.trayEnabled = options.trayEnabled ?? true;
    this.readOnly = options.readOnly ?? false;
    this.secretGuardEnabled = options.secretGuardEnabled ?? true;
    this.shellEnabled = options.shellEnabled ?? false;
    this._isGlobalReadOnly = options.isGlobalReadOnly ?? (() => false);
    /** @type {'running' | 'stopped' | 'starting' | 'error' | 'paused'} */
    this.state = 'stopped';
    /** @type {string | null} */
    this.lastError = null;

    this.mounts = new MountManager(options.initialMounts ?? []);
    this.mounts.onChange = () => this.notifyResourcesListChanged();
    this.snapshots = new SnapshotStore({ dbPath: options.snapshotDbPath ?? null });
    this._telemetryTracker = new TelemetryTracker();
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
    /** @type {Set<string>} */
    this.disabledTools = new Set(options.disabledTools ?? []);
    this._auditLog = options.auditLog ?? null;
    /** @type {Map<string, import('node:http').ServerResponse>} */
    this._sseClients = new Map();
    /** @type {Map<string, AbortController>} */
    this._inflight = new Map();
    /** Page size for `tools/list`. */
    this.toolsPageSize = DEFAULT_PAGE_SIZE;
    /** Bounds concurrent tool executions so a client burst cannot starve the event loop. */
    this._toolLimiter = new Semaphore(8);
    /** Minimum severity pushed via `notifications/message` (set by `logging/setLevel`). */
    this._logLevel = 'info';
    /** @type {Map<string, string>} Per-session minimum log level keyed by `sessionKey`. */
    this._sessionLogLevels = new Map();
    /** @type {Map<string, { close: () => void }>} */
    this._subscriptions = new Map();

    const {
      tools: presetShellTools,
      stopAllJobs,
      listJobsPublic,
    } = createPresetAndShellTools({
      getPresets: () => this.presets,
    });
    this._stopAllJobs = stopAllJobs;
    this.listJobs = listJobsPublic;

    /** @type {Map<string, import('./tools/fs-tools.js').FolderToolDefinition>} */
    this._tools = new Map();
    for (const t of [
      ...createFsTools(),
      ...createGitTools(),
      ...presetShellTools,
      ...createWebTools(),
      ...createBatchTools(),
    ]) {
      this._tools.set(t.name, t);
    }
  }

  /**
   * @returns {Promise<void>}
   */
  async start() {
    this.state = this.enabled ? 'running' : 'stopped';
    this.lastError = null;
  }

  /**
   * @returns {Promise<void>}
   */
  async stop() {
    for (const sub of this._subscriptions.values()) sub.close();
    this._subscriptions.clear();
    this._stopAllJobs();
    for (const res of this._sseClients.values()) {
      if (!res.writableEnded) res.end();
    }
    this._sseClients.clear();
    this.snapshots.close();
    this.state = 'stopped';
  }

  /**
   * @returns {Promise<void>}
   */
  async quickRestart() {
    this.snapshots.clear();
    this.state = this.enabled ? 'running' : 'stopped';
    this.notifyToolsListChanged();
  }

  /**
   * @returns {Promise<void>}
   */
  async fullRestart() {
    await this.stop();
    this.snapshots.clear();
    await this.start();
    this.notifyToolsListChanged();
  }

  /**
   * Notifies connected legacy SSE MCP clients that the active tool list changed.
   */
  notifyToolsListChanged() {
    this._broadcast({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  }

  /**
   * Notifies connected MCP clients that the mounted-resource list changed.
   */
  notifyResourcesListChanged() {
    this._broadcast({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
  }

  /**
   * Emits an MCP `notifications/message` log entry when `level` meets the session (or default) threshold.
   *
   * @param {string} level
   * @param {unknown} data
   * @param {string} [sessionKey]
   */
  _log(level, data, sessionKey) {
    const threshold = (sessionKey && this._sessionLogLevels.get(sessionKey)) || this._logLevel;
    if (LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(threshold)) return;
    this._broadcast({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level, logger: 'local-folder', data },
    });
  }

  /**
   * Pushes a JSON-RPC notification to every connected SSE / Streamable HTTP GET stream.
   *
   * @param {Record<string, unknown>} message
   */
  _broadcast(message) {
    const payload = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
    for (const [id, res] of this._sseClients.entries()) {
      if (res.writableEnded || res.destroyed) {
        this._sseClients.delete(id);
        continue;
      }
      try {
        res.write(payload);
      } catch {
        this._sseClients.delete(id);
      }
    }
  }

  /**
   * @returns {import('../shared/service-plugin.js').ServiceHealthStatus}
   */
  getStatus() {
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      state: this.state,
      port: null,
      routePrefix: this.routePrefix,
      dashboardPath: this.dashboardPath,
      trayEnabled: this.trayEnabled,
      lastError: this.lastError,
      details: {
        mountCount: this.mounts.listMounts().length,
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        secretGuardEnabled: this.secretGuardEnabled,
        shellEnabled: this.shellEnabled,
        presetCount: this.presets.length,
        activeJobs: this.listJobs().filter((j) => j.status === 'running').length,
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
      ...this._telemetry,
      sampleCount: snap.sampleCount,
      p50Ms: snap.p50Ms,
      p95Ms: snap.p95Ms,
      topTools: snap.topTools,
    };
  }

  /**
   * Lists all registered tools with their categories.
   *
   * @returns {Array<{ name: string, category: 'read' | 'write' | 'git' | 'preset' | 'shell' | 'web' }>}
   */
  listRegisteredTools() {
    return Array.from(this._tools.values()).map((t) => ({ name: t.name, category: t.category }));
  }

  /**
   * Lists currently enabled MCP tools filtered by Read-Only / Shell / disabledTools state.
   *
   * @param {string[]} [grantedScopes]
   * @returns {Array<{ name: string, description: string, inputSchema: Record<string, unknown>, outputSchema?: Record<string, unknown> }>}
   */
  listActiveTools(grantedScopes) {
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    /** @type {Array<{ name: string, description: string, inputSchema: Record<string, unknown>, outputSchema?: Record<string, unknown> }>} */
    const out = [];
    for (const t of this._tools.values()) {
      if (this.disabledTools.has(t.name)) continue;
      if (effectiveReadOnly && (t.category === 'write' || t.category === 'preset' || t.category === 'shell')) continue;
      if (!this.shellEnabled && t.category === 'shell') continue;
      if (t.name === 'run_preset' && this.presets.length === 0) continue;
      if (
        grantedScopes &&
        !grantedScopes.includes(t.requiredScope) &&
        !(t.name === 'run_preset' && grantedScopes.includes('folder:shell'))
      ) {
        continue;
      }
      const outputSchema = TOOL_OUTPUT_SCHEMAS[t.name];
      out.push({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
      });
    }
    return out;
  }

  /**
   * Executes a single tool by name with scope & security checks.
   *
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {{ scopes: string[] }} authContext
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void }} [runtime]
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
    if (!authContext.scopes.includes(tool.requiredScope)) {
      if (!(tool.name === 'run_preset' && authContext.scopes.includes('folder:shell'))) {
        throw new Error(`Insufficient scope: "${name}" requires "${tool.requiredScope}".`);
      }
    }
    const effectiveReadOnly = this.readOnly || this._isGlobalReadOnly();
    this._telemetry.totalRequests += 1;
    if (effectiveReadOnly && (tool.category === 'write' || tool.category === 'preset' || tool.category === 'shell')) {
      throw new Error(`Tool "${name}" is blocked in Read-Only mode.`);
    }
    if (!this.shellEnabled && tool.category === 'shell') {
      throw new Error(`Shell execution is disabled in Local Folder settings (tool "${name}").`);
    }
    const running = this._toolLimiter.run(
      () =>
        tool.handler(args, {
          mounts: this.mounts,
          snapshots: this.snapshots,
          getSecurity: () => ({
            readOnly: effectiveReadOnly,
            shellEnabled: this.shellEnabled,
            secretGuardEnabled: this.secretGuardEnabled,
          }),
          ...(runtime.signal ? { signal: runtime.signal } : {}),
          ...(runtime.progress ? { reportProgress: runtime.progress } : {}),
        }),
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

  /**
   * Handles `resources/list`, `resources/templates/list` and `resources/read`.
   *
   * @param {unknown} id
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes: string[] }} authContext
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
      if (method === 'resources/list') {
        const all = await listAllResources(this.mounts, opts);
        const { page, nextCursor } = paginate(
          all,
          typeof params.cursor === 'string' ? params.cursor : undefined,
          DEFAULT_PAGE_SIZE
        );
        return { jsonrpc: '2.0', id, result: { resources: page, ...(nextCursor ? { nextCursor } : {}) } };
      }
      const contents = await readResourceContents(this.mounts, String(params.uri ?? ''), opts);
      return { jsonrpc: '2.0', id, result: { contents: [contents] } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = /not found|ENOENT|does not exist/i.test(message) ? -32002 : -32602;
      return { jsonrpc: '2.0', id, error: { code, message } };
    }
  }

  /**
   * Handles `resources/subscribe` and `resources/unsubscribe` using native `fs.watch`.
   *
   * @param {unknown} id
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes: string[] }} authContext
   * @returns {Promise<Record<string, unknown>>}
   */
  async _dispatchResourceSubscription(id, method, params, authContext) {
    if (!authContext.scopes.includes('folder:read')) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Insufficient scope: resources require "folder:read".' },
      };
    }
    const uri = String(params.uri ?? '');
    if (method === 'resources/unsubscribe') {
      this._subscriptions.get(uri)?.close();
      this._subscriptions.delete(uri);
      return { jsonrpc: '2.0', id, result: {} };
    }
    try {
      if (this._subscriptions.has(uri)) return { jsonrpc: '2.0', id, result: {} };
      if (this._subscriptions.size >= 100) throw new Error('Too many resource subscriptions (max 100).');
      const parsed = parseResourceUri(uri);
      const { absPath } = await this.mounts.resolvePath({ mount: parsed.mount, path: parsed.path, mustExist: true });
      /** @type {NodeJS.Timeout | null} */
      let timer = null;
      const watcher = watch(absPath, { persistent: false }, () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          this._broadcast({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } });
        }, 100);
        timer.unref?.();
      });
      watcher.on('error', () => {
        this._subscriptions.delete(uri);
      });
      this._subscriptions.set(uri, {
        close: () => {
          if (timer) clearTimeout(timer);
          watcher.close();
        },
      });
      return { jsonrpc: '2.0', id, result: {} };
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: err instanceof Error ? err.message : String(err) } };
    }
  }

  /**
   * Handles `completion/complete` for prompt and resource-template arguments.
   *
   * @param {unknown} id
   * @param {Record<string, unknown>} params
   * @param {{ scopes: string[] }} authContext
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
    const all = await completeArgument(this.mounts, String(arg.name ?? ''), String(arg.value ?? ''), context, {
      secretGuardEnabled: this.secretGuardEnabled,
    });
    const values = all.slice(0, 100);
    return {
      jsonrpc: '2.0',
      id,
      result: { completion: { values, total: all.length, hasMore: all.length > values.length } },
    };
  }

  /**
   * Evaluates a single JSON-RPC message and returns `{ statusCode, body }`, or `null` for 202 notifications.
   *
   * @param {Record<string, unknown>} rpc
   * @param {{ method: 'oauth' | 'token', scopes: string[] }} authContext
   * @param {string} clientIp
   * @param {string} httpMethod
   * @param {string} rawPath
   * @param {RpcContext} [rpcCtx]
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async _dispatchRpc(rpc, authContext, clientIp, httpMethod, rawPath, rpcCtx = {}) {
    const id = rpc.id ?? null;
    const method = String(rpc.method || '');
    const params = /** @type {Record<string, unknown>} */ (rpc.params ?? {});
    const isNotification = rpc.id === undefined;

    if (method === 'notifications/cancelled') {
      const key = `${rpcCtx.sessionKey ?? ''}:${String(params.requestId)}`;
      this._inflight.get(key)?.abort();
      return null;
    }

    if (isNotification || method === 'notifications/initialized') {
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(String(params.protocolVersion))
            ? String(params.protocolVersion)
            : SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: {
            tools: { listChanged: true },
            resources: { subscribe: true, listChanged: true },
            prompts: { listChanged: false },
            logging: {},
            completions: {},
          },
          serverInfo: { name: 'Local Folder', version: '0.5.0' },
        },
      };
    }

    if (method === 'resources/list' || method === 'resources/templates/list' || method === 'resources/read') {
      return this._dispatchResourceRpc(id, method, params, authContext);
    }

    if (method === 'resources/subscribe' || method === 'resources/unsubscribe') {
      return this._dispatchResourceSubscription(id, method, params, authContext);
    }

    if (method === 'logging/setLevel') {
      const level = String(params.level ?? '');
      if (!LOG_LEVELS.includes(level)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid log level "${level}".` } };
      }
      if (rpcCtx.sessionKey) {
        this._sessionLogLevels.set(rpcCtx.sessionKey, level);
      } else {
        this._logLevel = level;
      }
      return { jsonrpc: '2.0', id, result: {} };
    }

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

    if (method === 'completion/complete') {
      return this._dispatchCompletion(id, params, authContext);
    }

    if (method === 'tools/list') {
      let toolsPage;
      try {
        toolsPage = paginate(
          this.listActiveTools(authContext.scopes),
          typeof params.cursor === 'string' ? params.cursor : undefined,
          this.toolsPageSize
        );
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: toolsPage.page, ...(toolsPage.nextCursor ? { nextCursor: toolsPage.nextCursor } : {}) },
      };
    }

    if (method === 'tools/call') {
      const startedAt = Date.now();
      const toolName = String(params.name || '');
      const toolArgs = /** @type {Record<string, unknown>} */ (params.arguments ?? {});
      const abort = new AbortController();
      const inflightKey = id === null ? null : `${rpcCtx.sessionKey ?? ''}:${String(id)}`;
      if (inflightKey) this._inflight.set(inflightKey, abort);
      rpcCtx.signal?.addEventListener('abort', () => abort.abort(), { once: true });
      if (rpcCtx.signal?.aborted) abort.abort();
      const progressToken = /** @type {{ progressToken?: string | number } | undefined} */ (params._meta)
        ?.progressToken;
      /** @type {((progress: number, total?: number, message?: string) => void) | undefined} */
      const progress =
        progressToken === undefined || !rpcCtx.notify
          ? undefined
          : (value, total, message) =>
              rpcCtx.notify?.({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress: value,
                  ...(total === undefined ? {} : { total }),
                  ...(message ? { message } : {}),
                },
              });
      try {
        const result = await this.callTool(toolName, toolArgs, authContext, { signal: abort.signal, progress });
        const durationMs = Date.now() - startedAt;
        this._telemetryTracker.recordRequest(durationMs, toolName);
        this._auditLog?.record({
          clientIp,
          httpMethod,
          transport: 'folder',
          path: rawPath,
          rpcMethod: 'tools/call',
          toolName,
          argsSummary: JSON.stringify(toolArgs).slice(0, 200),
          statusCode: 200,
          durationMs,
          outcome: 'allowed',
          note: null,
        });
        this._log('debug', `tools/call ${toolName} ok in ${durationMs}ms`, rpcCtx.sessionKey);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            ...(result && typeof result === 'object' && !Array.isArray(result)
              ? { structuredContent: /** @type {Record<string, unknown>} */ (result) }
              : {}),
            isError: false,
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const durationMs = Date.now() - startedAt;
        this._telemetryTracker.recordRequest(durationMs, toolName);
        this._auditLog?.record({
          clientIp,
          httpMethod,
          transport: 'folder',
          path: rawPath,
          rpcMethod: 'tools/call',
          toolName,
          argsSummary: JSON.stringify(toolArgs).slice(0, 200),
          statusCode: 200,
          durationMs,
          outcome:
            msg.includes('Secret Guard') || msg.includes('Read-Only') || msg.includes('Insufficient scope')
              ? 'policy_blocked'
              : 'error',
          note: msg,
        });
        this._log(
          msg.includes('Secret Guard') || msg.includes('Read-Only') || msg.includes('Insufficient scope')
            ? 'warning'
            : 'error',
          `tools/call ${toolName} failed: ${msg}`,
          rpcCtx.sessionKey
        );
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: msg }],
            isError: true,
          },
        };
      } finally {
        if (inflightKey) this._inflight.delete(inflightKey);
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  /**
   * Sends a JSON response with optional Brotli/Gzip compression for payloads >= 512 bytes.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {number} statusCode
   * @param {unknown} payload
   */
  _sendJson(req, res, statusCode, payload) {
    const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
    /** @type {Record<string, string>} */
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      vary: 'Accept-Encoding',
    };
    if (rawBuf.length >= 512) {
      if (accept.includes('br')) {
        const compressed = zlib.brotliCompressSync(rawBuf, {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
        });
        headers['content-encoding'] = 'br';
        res.writeHead(statusCode, headers);
        res.end(compressed);
        return;
      }
      if (accept.includes('gzip')) {
        const compressed = zlib.gzipSync(rawBuf, { level: 6 });
        headers['content-encoding'] = 'gzip';
        res.writeHead(statusCode, headers);
        res.end(compressed);
        return;
      }
    }
    res.writeHead(statusCode, headers);
    res.end(rawBuf);
  }

  /**
   * Handles authenticated MCP Streamable HTTP (`/mcp`) and Legacy SSE (`/sse`, `/messages`) requests.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} subPath
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string, pathToken?: string }} authContext
   */
  async handleMcpRequest(req, res, subPath, authContext) {
    const httpMethod = (req.method || 'GET').toUpperCase();
    const clientIp = extractClientIp(req);

    // SSE streams: legacy (GET /folder/sse) and Streamable HTTP server-to-client (GET /folder/mcp)
    const isStreamableGet =
      subPath === '/mcp' && httpMethod === 'GET' && String(req.headers.accept ?? '').includes('text/event-stream');
    if ((subPath === '/sse' && httpMethod === 'GET') || isStreamableGet) {
      const sessionId = crypto.randomBytes(12).toString('hex');
      const tokenSeg = authContext.pathToken ? `/${encodeURIComponent(authContext.pathToken)}` : '';
      res.setTimeout(0);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-content-type-options': 'nosniff',
      });
      if (!isStreamableGet) {
        res.write(`event: endpoint\ndata: /folder/messages${tokenSeg}?sessionId=${sessionId}\n\n`);
      } else {
        res.write(': connected\n\n');
      }
      this._sseClients.set(sessionId, res);
      const keepalive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(keepalive);
          this._sseClients.delete(sessionId);
          return;
        }
        try {
          res.write(': keepalive\n\n');
        } catch {
          clearInterval(keepalive);
          this._sseClients.delete(sessionId);
        }
      }, 25_000);
      keepalive.unref?.();
      const cleanupSse = () => {
        clearInterval(keepalive);
        this._sseClients.delete(sessionId);
      };
      res.on('error', cleanupSse);
      res.on('close', cleanupSse);
      req.on('close', cleanupSse);
      return;
    }

    // Streamable HTTP GET/DELETE /folder/mcp
    if (subPath === '/mcp' && httpMethod === 'DELETE') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if ((subPath !== '/mcp' && subPath !== '/messages') || httpMethod !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Use POST /folder/mcp (or GET /folder/sse + POST /folder/messages).' }));
      return;
    }

    /** @type {unknown} */
    let parsed;
    try {
      const raw = await readJsonBody(req);
      parsed = JSON.parse(raw);
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
        })
      );
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const sseSessionId = subPath === '/messages' ? reqUrl.searchParams.get('sessionId') : null;
    const sseRes = sseSessionId ? (this._sseClients.get(sseSessionId) ?? null) : null;
    if (subPath === '/messages' && (!sseRes || sseRes.writableEnded || sseRes.destroyed)) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Unknown or expired SSE session' }));
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }));
        return;
      }
      if (parsed.length > 50) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Batch size exceeds limit (50).' },
          })
        );
        return;
      }
      const replies = [];
      for (const item of parsed) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const reply = await this._dispatchRpc(
            /** @type {Record<string, unknown>} */ (item),
            authContext,
            clientIp,
            httpMethod,
            `/folder${subPath}`
          );
          if (reply) replies.push(reply);
        } else {
          replies.push({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
        }
      }
      if (replies.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
        try {
          for (const r of replies) {
            sseRes.write(`event: message\ndata: ${JSON.stringify(r)}\n\n`);
          }
          res.writeHead(202);
          res.end();
          return;
        } catch {
          if (sseSessionId) this._sseClients.delete(sseSessionId);
          res.writeHead(410, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'SSE session closed' }));
          return;
        }
      }
      this._sendJson(req, res, 200, replies);
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      this._sendJson(req, res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    const rawMcpSession = req.headers['mcp-session-id'];
    const mcpSessionId = Array.isArray(rawMcpSession) ? rawMcpSession[0] : (rawMcpSession ?? null);
    const sessionKey = sseSessionId ?? mcpSessionId ?? authContext.keyId ?? clientIp;
    const wantsStream =
      !sseRes &&
      String(req.headers.accept ?? '').includes('text/event-stream') &&
      /** @type {{ params?: { _meta?: { progressToken?: unknown } } }} */ (parsed).params?._meta?.progressToken !==
        undefined;
    let streaming = false;
    const connectionAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) connectionAbort.abort();
    });
    /** @param {Record<string, unknown>} msg */
    const notify = (msg) => {
      try {
        if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
          sseRes.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
          return;
        }
        if (!wantsStream || res.writableEnded || res.destroyed) return;
        if (!streaming) {
          streaming = true;
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
        }
        res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
      } catch {
        // Client went away; the abort signal handles cleanup.
      }
    };
    const reply = await this._dispatchRpc(
      /** @type {Record<string, unknown>} */ (parsed),
      authContext,
      clientIp,
      httpMethod,
      `/folder${subPath}`,
      { sessionKey, signal: connectionAbort.signal, notify }
    );
    if (!reply) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (streaming && !res.writableEnded) {
      res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
      res.end();
      return;
    }
    if (sseRes && !sseRes.writableEnded && !sseRes.destroyed) {
      try {
        sseRes.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        res.writeHead(202);
        res.end();
        return;
      } catch {
        if (sseSessionId) this._sseClients.delete(sseSessionId);
        this._sendJson(req, res, 410, { error: 'SSE session closed' });
        return;
      }
    }
    this._sendJson(req, res, 200, reply);
  }
}
