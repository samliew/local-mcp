// @ts-check
import { MountManager } from './mount-manager.js';
import { SnapshotStore } from './snapshot-store.js';
import { createFsTools } from './tools/fs-tools.js';
import { createGitTools } from './tools/git-tools.js';
import { createPresetAndShellTools } from './tools/preset-shell-tools.js';
import { createWebTools } from './tools/web-tools.js';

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
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error('JSON-RPC payload too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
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
   *   shellEnabled?: boolean,
   *   initialMounts?: import('./mount-manager.js').FolderMount[],
   *   presets?: import('./tools/preset-shell-tools.js').CommandPreset[],
   *   auditLog?: import('../shared/audit-log.js').AuditLog,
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
    this.shellEnabled = options.shellEnabled ?? false;
    /** @type {'running' | 'stopped' | 'starting' | 'error' | 'paused'} */
    this.state = 'stopped';
    /** @type {string | null} */
    this.lastError = null;

    this.mounts = new MountManager(options.initialMounts ?? []);
    this.snapshots = new SnapshotStore();
    /** @type {import('./tools/preset-shell-tools.js').CommandPreset[]} */
    this.presets = options.presets ? [...options.presets] : [];
    /** @type {Set<string>} */
    this.disabledTools = new Set();
    this._auditLog = options.auditLog ?? null;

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
    for (const t of [...createFsTools(), ...createGitTools(), ...presetShellTools, ...createWebTools()]) {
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
    this._stopAllJobs();
    this.state = 'stopped';
  }

  /**
   * @returns {Promise<void>}
   */
  async quickRestart() {
    this.state = this.enabled ? 'running' : 'stopped';
  }

  /**
   * @returns {Promise<void>}
   */
  async fullRestart() {
    await this.stop();
    await this.start();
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
        readOnly: this.readOnly,
        shellEnabled: this.shellEnabled,
        presetCount: this.presets.length,
        activeJobs: this.listJobs().filter((j) => j.status === 'running').length,
      },
    };
  }

  /**
   * Lists currently enabled MCP tools filtered by Read-Only / Shell / disabledTools state.
   *
   * @param {string[]} [grantedScopes]
   * @returns {Array<{ name: string, description: string, inputSchema: Record<string, unknown> }>}
   */
  listActiveTools(grantedScopes) {
    /** @type {Array<{ name: string, description: string, inputSchema: Record<string, unknown> }>} */
    const out = [];
    for (const t of this._tools.values()) {
      if (this.disabledTools.has(t.name)) continue;
      if (this.readOnly && (t.category === 'write' || t.category === 'shell')) continue;
      if (!this.shellEnabled && t.category === 'shell') continue;
      if (grantedScopes && !grantedScopes.includes(t.requiredScope)) continue;
      out.push({ name: t.name, description: t.description, inputSchema: t.inputSchema });
    }
    return out;
  }

  /**
   * Executes a single tool by name with scope & security checks.
   *
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {{ scopes: string[] }} authContext
   * @returns {Promise<unknown>}
   */
  async callTool(name, args, authContext) {
    const tool = this._tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool "${name}".`);
    }
    if (this.disabledTools.has(tool.name)) {
      throw new Error(`Tool "${name}" is disabled in Local Folder settings.`);
    }
    if (!authContext.scopes.includes(tool.requiredScope)) {
      throw new Error(`Insufficient scope: "${name}" requires "${tool.requiredScope}".`);
    }
    return tool.handler(args, {
      mounts: this.mounts,
      snapshots: this.snapshots,
      getSecurity: () => ({ readOnly: this.readOnly, shellEnabled: this.shellEnabled }),
    });
  }

  /**
   * Handles authenticated MCP Streamable HTTP JSON-RPC requests forwarded by `GatewayServer`.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} subPath
   * @param {{ method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string }} authContext
   */
  async handleMcpRequest(req, res, subPath, authContext) {
    if (subPath !== '/mcp' || req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Use POST /folder/mcp with JSON-RPC 2.0 payload.' }));
      return;
    }

    /** @type {Record<string, unknown>} */
    let rpc;
    try {
      const raw = await readJsonBody(req);
      rpc = JSON.parse(raw);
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

    const id = rpc.id ?? null;
    const method = String(rpc.method || '');
    const params = /** @type {Record<string, unknown>} */ (rpc.params ?? {});

    try {
      if (method === 'initialize') {
        this._sendRpcResult(res, id, {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'Local Folder', version: '0.5.0' },
        });
        return;
      }

      if (method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }

      if (method === 'tools/list') {
        this._sendRpcResult(res, id, { tools: this.listActiveTools(authContext.scopes) });
        return;
      }

      if (method === 'tools/call') {
        const toolName = String(params.name || '');
        const toolArgs = /** @type {Record<string, unknown>} */ (params.arguments ?? {});
        const result = await this.callTool(toolName, toolArgs, authContext);
        this._sendRpcResult(res, id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }));
    } catch (err) {
      this._sendRpcResult(res, id, {
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        isError: true,
      });
    }
  }

  /**
   * @param {import('node:http').ServerResponse} res
   * @param {unknown} id
   * @param {Record<string, unknown>} result
   */
  _sendRpcResult(res, id, result) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }
}
