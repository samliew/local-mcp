// @ts-check
/**
 * Service plugin contract and registry for multi-service `local-mcp`.
 *
 * Every MCP service (`local-browser`, `local-folder`, and future services)
 * registers an {@link McpServicePlugin} with the {@link ServiceRegistry}.
 */

/**
 * @typedef {Object} ServiceHealthStatus
 * @property {string} id - Stable service ID (e.g. 'browser', 'folder').
 * @property {string} name - Human-readable display name (e.g. 'Local Browser', 'Local Folder').
 * @property {boolean} enabled - Whether the service is enabled in shared settings.
 * @property {'running' | 'stopped' | 'starting' | 'error' | 'paused' | 'not_installed'} state - Current runtime state.
 * @property {number | null} port - Local loopback port if listening on its own HTTP server, or null if in-process.
 * @property {string} routePrefix - Public gateway prefix (e.g. '/browser', '/folder').
 * @property {string} dashboardPath - Unified dashboard route (e.g. '/browser', '/folder').
 * @property {boolean} trayEnabled - Whether this service's desktop tray icon is enabled.
 * @property {string | null} [lastError] - Optional last error message.
 * @property {number} [totalRequests] - Total MCP requests handled by this service.
 * @property {number} [activeSessions] - Current active MCP/SSE sessions for this service.
 * @property {Record<string, unknown>} [details] - Service-specific telemetry/details.
 */

/**
 * @typedef {Object} McpServicePlugin
 * @property {string} id - Unique service slug (e.g. 'browser', 'folder').
 * @property {string} name - Display name (e.g. 'Local Browser', 'Local Folder').
 * @property {string} description - Short one-line description for the shared dashboard.
 * @property {string} routePrefix - Gateway path prefix (e.g. '/browser', '/folder').
 * @property {string} dashboardPath - Dashboard UI path (e.g. '/browser', '/folder').
 * @property {string[]} scopes - OAuth 2.1 scopes owned by this service (e.g. ['browser:read', 'browser:write']).
 * @property {() => Promise<void>} start - Starts the service.
 * @property {() => Promise<void>} stop - Stops the service cleanly.
 * @property {() => Promise<void>} quickRestart - Lightweight restart (reload config/sessions without killing child processes when possible).
 * @property {() => Promise<void>} fullRestart - Full cold restart of the service.
 * @property {() => ServiceHealthStatus} getStatus - Returns current service health snapshot.
 * @property {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, subPath: string, authContext: { method: 'oauth' | 'token', scopes: string[], keyId?: string, clientId?: string }) => Promise<void> | void} handleMcpRequest - Handles authenticated MCP/SSE/messages traffic forwarded by the gateway.
 */

/**
 * Registry of all installed {@link McpServicePlugin} instances.
 */
export class ServiceRegistry {
  constructor() {
    /** @type {Map<string, McpServicePlugin>} */
    this._services = new Map();
  }

  /**
   * Registers a service plugin. Throws if an ID or routePrefix collides.
   *
   * @param {McpServicePlugin} plugin
   */
  register(plugin) {
    if (!plugin || !/^[a-z0-9-]+$/.test(plugin.id)) {
      throw new Error(`Invalid service plugin id: ${String(plugin?.id)}`);
    }
    if (this._services.has(plugin.id)) {
      throw new Error(`Service plugin "${plugin.id}" is already registered.`);
    }
    for (const existing of this._services.values()) {
      if (existing.routePrefix === plugin.routePrefix) {
        throw new Error(`Route prefix "${plugin.routePrefix}" is already registered by "${existing.id}".`);
      }
    }
    this._services.set(plugin.id, plugin);
  }

  /**
   * Unregisters a service plugin by ID.
   *
   * @param {string} id
   * @returns {boolean}
   */
  unregister(id) {
    return this._services.delete(id);
  }

  /**
   * Returns a service plugin by ID.
   *
   * @param {string} id
   * @returns {McpServicePlugin | undefined}
   */
  get(id) {
    return this._services.get(id);
  }

  /**
   * Resolves a service plugin matching a gateway request path (e.g. `/browser/mcp` -> `browser`).
   *
   * @param {string} pathname
   * @returns {{ plugin: McpServicePlugin, subPath: string } | null}
   */
  resolveByPath(pathname) {
    for (const plugin of this._services.values()) {
      const prefix = plugin.routePrefix.endsWith('/') ? plugin.routePrefix.slice(0, -1) : plugin.routePrefix;
      if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
        const subPath = pathname.slice(prefix.length) || '/';
        return { plugin, subPath };
      }
    }
    return null;
  }

  /**
   * Lists all registered service plugins in registration order.
   *
   * @returns {McpServicePlugin[]}
   */
  list() {
    return Array.from(this._services.values());
  }

  /**
   * Returns all OAuth scopes declared across all registered services.
   *
   * @returns {string[]}
   */
  getAllScopes() {
    /** @type {Set<string>} */
    const scopes = new Set();
    for (const plugin of this._services.values()) {
      for (const s of plugin.scopes) {
        scopes.add(s);
      }
    }
    return Array.from(scopes);
  }

  /**
   * Returns health snapshots for all registered services.
   *
   * @returns {ServiceHealthStatus[]}
   */
  getStatusSnapshot() {
    return this.list().map((p) => p.getStatus());
  }
}
