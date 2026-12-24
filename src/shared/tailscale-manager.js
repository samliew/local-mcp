// @ts-check
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const defaultExecFile = promisify(execFile);

/**
 * @typedef {(file: string, args: string[]) => Promise<{ stdout: string, stderr: string }>} ExecFileRunner
 */

/**
 * @typedef {Object} FunnelMountInfo
 * @property {string} hostPort
 * @property {string} mountPath
 * @property {string} proxyTarget
 * @property {boolean} allowFunnel
 */

/**
 * @typedef {Object} TailscaleFunnelSnapshot
 * @property {boolean} available
 * @property {string | null} dnsName
 * @property {boolean} active - True iff our specific (httpsPort, funnelPath) points to our proxyPort with Funnel on.
 * @property {string | null} conflict - Non-null if another service already owns our exact (httpsPort, funnelPath).
 * @property {443 | 8443 | 10000} httpsPort
 * @property {string} funnelPath
 * @property {string} expectedTarget
 * @property {FunnelMountInfo[]} existingMounts
 * @property {string | null} error
 */

/**
 * @typedef {Object} TailscaleManagerOptions
 * @property {string} [tailscaleBin]
 * @property {443 | 8443 | 10000} [httpsPort] - Defaults to 443.
 * @property {string} [funnelPath] - Normalized mount path (defaults to '').
 * @property {number} proxyPort
 * @property {ExecFileRunner} [execFileFn]
 */

/**
 * Builds the exact `tailscale funnel` argv for enabling ONLY our specific mount.
 *
 * @param {443 | 8443 | 10000} httpsPort
 * @param {string} funnelPath
 * @param {string} targetUrl
 * @returns {string[]}
 */
export function buildFunnelEnableArgs(httpsPort, funnelPath, targetUrl) {
  /** @type {string[]} */
  const args = ['funnel', '--bg', '--yes', `--https=${httpsPort}`];
  if (funnelPath) {
    args.push(`--set-path=${funnelPath}`);
  }
  args.push(targetUrl);
  return args;
}

/**
 * Builds the exact `tailscale funnel` argv for disabling ONLY our specific mount.
 * Never uses `tailscale funnel reset`.
 *
 * @param {443 | 8443 | 10000} httpsPort
 * @param {string} funnelPath
 * @returns {string[]}
 */
export function buildFunnelDisableArgs(httpsPort, funnelPath) {
  /** @type {string[]} */
  const args = ['funnel', `--https=${httpsPort}`];
  if (funnelPath) {
    args.push(`--set-path=${funnelPath}`);
  }
  args.push('off');
  return args;
}

/**
 * Normalizes a local proxy target URL so `http://127.0.0.1:8932`, `http://127.0.0.1:8932/`,
 * and `http://localhost:8932` match cleanly.
 *
 * @param {string} target
 * @returns {string}
 */
function normalizeLoopbackTarget(target) {
  return target
    .trim()
    .replace(/\/+$/, '')
    .replace(/^http:\/\/(?:localhost|\[::1\]):/i, 'http://127.0.0.1:');
}

/**
 * Normalizes a Tailscale `host:port` key (lowercases hostname and strips trailing dot).
 *
 * @param {string} rawHostPort
 * @returns {{ hostPort: string, host: string }}
 */
function normalizeHostPort(rawHostPort) {
  const trimmed = rawHostPort.trim();
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx === -1) {
    const host = trimmed.toLowerCase().replace(/\.$/, '');
    return { hostPort: host, host };
  }
  const host = trimmed.slice(0, colonIdx).toLowerCase().replace(/\.$/, '');
  const port = trimmed.slice(colonIdx + 1);
  return {
    hostPort: `${host}:${port}`,
    host,
  };
}

/**
 * Normalizes a Tailscale Serve/Funnel mount path (`''` or `'/'` -> `'/'`, else trims and strips trailing slashes).
 *
 * @param {string} rawPath
 * @returns {string}
 */
function normalizeMountPath(rawPath) {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '/') {
    return '/';
  }
  return trimmed.replace(/\/+$/, '') || '/';
}

/**
 * Parses `tailscale funnel status --json` output and checks whether our mount is active
 * or conflicts with another local service (such as an existing mount on `/`).
 *
 * @param {string} jsonText
 * @param {string | null} fallbackDnsName
 * @param {443 | 8443 | 10000} httpsPort
 * @param {string} funnelPath
 * @param {string} expectedTarget
 * @returns {TailscaleFunnelSnapshot}
 */
export function parseTailscaleFunnelJson(jsonText, fallbackDnsName, httpsPort, funnelPath, expectedTarget) {
  /** @type {Record<string, unknown>} */
  const parsed = jsonText.trim() ? JSON.parse(jsonText) : {};
  const webMap =
    /** @type {Record<string, { Handlers?: Record<string, { Proxy?: string, Path?: string, Text?: string }> }>} */ (
      parsed.Web && typeof parsed.Web === 'object' ? parsed.Web : {}
    );
  const allowFunnelMap = /** @type {Record<string, boolean>} */ (
    parsed.AllowFunnel && typeof parsed.AllowFunnel === 'object' ? parsed.AllowFunnel : {}
  );
  /** @type {Record<string, boolean>} */
  const normalizedAllowFunnel = {};
  for (const [rawKey, allowed] of Object.entries(allowFunnelMap)) {
    const { hostPort } = normalizeHostPort(rawKey);
    normalizedAllowFunnel[hostPort] = Boolean(allowed) || Boolean(normalizedAllowFunnel[hostPort]);
  }

  /** @type {string | null} */
  let dnsName = fallbackDnsName ? fallbackDnsName.trim().toLowerCase().replace(/\.$/, '') : null;
  /** @type {FunnelMountInfo[]} */
  const existingMounts = [];

  for (const [rawHostPort, config] of Object.entries(webMap)) {
    const { hostPort, host } = normalizeHostPort(rawHostPort);
    if (!dnsName && host) {
      dnsName = host;
    }
    const allowFunnel = Boolean(normalizedAllowFunnel[hostPort]);
    const handlers = config?.Handlers ?? {};
    for (const [rawMountPath, handler] of Object.entries(handlers)) {
      const target =
        typeof handler?.Proxy === 'string'
          ? handler.Proxy
          : typeof handler?.Path === 'string'
            ? `path:${handler.Path}`
            : typeof handler?.Text === 'string'
              ? `text:${handler.Text.slice(0, 40)}`
              : null;
      if (target !== null) {
        existingMounts.push({
          hostPort,
          mountPath: normalizeMountPath(rawMountPath),
          proxyTarget: target,
          allowFunnel,
        });
      }
    }
  }

  const expectedMountKey = normalizeMountPath(funnelPath);
  const expectedHostPort = dnsName ? `${dnsName}:${httpsPort}` : null;

  let active = false;
  /** @type {string | null} */
  let conflict = null;

  for (const mount of existingMounts) {
    const sameHostPort = expectedHostPort
      ? mount.hostPort === expectedHostPort
      : mount.hostPort.endsWith(`:${httpsPort}`);
    if (!sameHostPort || mount.mountPath !== expectedMountKey) {
      continue;
    }
    if (normalizeLoopbackTarget(mount.proxyTarget) === normalizeLoopbackTarget(expectedTarget)) {
      active = mount.allowFunnel;
    } else {
      conflict = `Tailscale port ${httpsPort} path "${expectedMountKey}" is already mapped to ${mount.proxyTarget}. Refusing to overwrite.`;
    }
  }

  return {
    available: true,
    dnsName,
    active,
    conflict,
    httpsPort,
    funnelPath,
    expectedTarget,
    existingMounts,
    error: null,
  };
}

/**
 * Manages Tailscale Funnel lifecycle safely without disturbing existing Funnel mounts.
 */
export class TailscaleManager {
  /**
   * @param {TailscaleManagerOptions} options
   */
  constructor(options) {
    this.tailscaleBin = options.tailscaleBin || 'tailscale';
    this.httpsPort = options.httpsPort ?? 443;
    this.funnelPath = options.funnelPath ?? '';
    this.proxyPort = options.proxyPort;
    this.expectedTarget = `http://127.0.0.1:${this.proxyPort}`;
    this._execFile =
      options.execFileFn ??
      (async (file, args) => {
        const res = await defaultExecFile(file, args, { windowsHide: true, timeout: 15_000 });
        return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
      });
    /** @type {string | null} */
    this._cachedDnsName = null;
    /** @type {TailscaleFunnelSnapshot | null} */
    this._lastSnapshot = null;
    /** @type {Promise<void>} */
    this._opLock = Promise.resolve();
  }

  /**
   * Serializes Funnel mutations (`enable` / `disable`) to prevent concurrent CLI races.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  _withLock(fn) {
    const next = this._opLock.then(fn, fn);
    this._opLock = next.then(
      () => {},
      () => {}
    );
    return next;
  }

  /**
   * Queries `tailscale status --json` to discover the node's persistent `*.ts.net` hostname.
   *
   * @returns {Promise<string | null>}
   */
  async _discoverDnsName() {
    const now = Date.now();
    if (this._cachedDnsName && this._cachedDnsNameAt && now - this._cachedDnsNameAt < 300_000) {
      return this._cachedDnsName;
    }
    try {
      const { stdout } = await this._execFile(this.tailscaleBin, ['status', '--json']);
      const parsed = JSON.parse(stdout);
      const raw = parsed?.Self?.DNSName;
      if (typeof raw === 'string' && raw.trim().length > 0) {
        this._cachedDnsName = raw.trim().toLowerCase().replace(/\.$/, '');
        this._cachedDnsNameAt = now;
        return this._cachedDnsName;
      }
    } catch {
      // Fallback handled by funnel status JSON.
    }
    return this._cachedDnsName || null;
  }

  /**
   * Inspects live Tailscale Funnel status without modifying any configuration.
   *
   * @returns {Promise<TailscaleFunnelSnapshot>}
   */
  async getStatus() {
    try {
      const { stdout } = await this._execFile(this.tailscaleBin, ['funnel', 'status', '--json']);
      const fallbackDns = await this._discoverDnsName();
      const snapshot = parseTailscaleFunnelJson(
        stdout,
        fallbackDns,
        this.httpsPort,
        this.funnelPath,
        this.expectedTarget
      );
      if (snapshot.dnsName) {
        this._cachedDnsName = snapshot.dnsName;
        this._cachedDnsNameAt = Date.now();
      }
      this._lastSnapshot = snapshot;
      return snapshot;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      /** @type {TailscaleFunnelSnapshot} */
      const failed = {
        available: false,
        dnsName: this._cachedDnsName,
        active: false,
        conflict: null,
        httpsPort: this.httpsPort,
        funnelPath: this.funnelPath,
        expectedTarget: this.expectedTarget,
        existingMounts: [],
        error: message,
      };
      this._lastSnapshot = failed;
      return failed;
    }
  }

  /**
   * Inspects live Tailscale Funnel status for a candidate `(httpsPort, funnelPath)` without mutating
   * `this.httpsPort`, `this.funnelPath`, or `this._lastSnapshot`. Throws if Tailscale CLI is unavailable.
   *
   * @param {443 | 8443 | 10000} httpsPort
   * @param {string} funnelPath
   * @returns {Promise<TailscaleFunnelSnapshot>}
   */
  async checkConflictFor(httpsPort, funnelPath) {
    /** @type {string} */
    let stdout;
    try {
      const res = await this._execFile(this.tailscaleBin, ['funnel', 'status', '--json']);
      stdout = res.stdout;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Tailscale CLI is unavailable: ${message}`);
    }

    /** @type {string | null} */
    let fallbackDns = this._cachedDnsName;
    try {
      const statusRes = await this._execFile(this.tailscaleBin, ['status', '--json']);
      const parsed = JSON.parse(statusRes.stdout);
      const raw = parsed?.Self?.DNSName;
      if (typeof raw === 'string' && raw.trim().length > 0) {
        fallbackDns = raw.trim().toLowerCase().replace(/\.$/, '');
      }
    } catch {
      // Fallback handled by cached DNS name or funnel status JSON.
    }

    return parseTailscaleFunnelJson(stdout, fallbackDns, httpsPort, funnelPath, this.expectedTarget);
  }

  /**
   * Enables Tailscale Funnel strictly for our configured `(httpsPort, funnelPath)` after checking for conflicts.
   *
   * @returns {Promise<TailscaleFunnelSnapshot>}
   */
  enable() {
    return this._withLock(async () => {
      const before = await this.getStatus();
      if (!before.available) {
        throw new Error(`Tailscale CLI is unavailable: ${before.error ?? 'unknown error'}`);
      }
      if (before.conflict) {
        throw new Error(before.conflict);
      }

      const args = buildFunnelEnableArgs(this.httpsPort, this.funnelPath, this.expectedTarget);
      const { stdout, stderr } = await this._execFile(this.tailscaleBin, args);
      const after = await this.getStatus();
      if (!after.active) {
        const detail = [stderr, stdout]
          .map((s) => s.trim())
          .filter(Boolean)
          .join(' | ');
        throw new Error(
          `Tailscale Funnel did not activate on :${this.httpsPort}${this.funnelPath || '/'}.${detail ? ` (${detail})` : ''}`
        );
      }
      return after;
    });
  }

  /**
   * Disables ONLY our configured `(httpsPort, funnelPath)` Funnel mount.
   * Refuses to remove a mount owned by a different target, and never executes `reset`.
   *
   * @returns {Promise<TailscaleFunnelSnapshot>}
   */
  disable() {
    return this._withLock(async () => {
      const before = await this.getStatus();
      if (!before.available) {
        throw new Error(
          `Cannot disable Tailscale Funnel safely while Tailscale CLI is unavailable: ${before.error ?? 'unknown error'}`
        );
      }
      if (before.conflict) {
        throw new Error(`Refusing to disable foreign mount: ${before.conflict}`);
      }
      if (!before.active) {
        return before;
      }

      const args = buildFunnelDisableArgs(this.httpsPort, this.funnelPath);
      try {
        await this._execFile(this.tailscaleBin, args);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Treat already-disabled handler gracefully.
        if (!/not found|no serve config|not configured/i.test(msg)) {
          throw err;
        }
      }
      return this.getStatus();
    });
  }

  /**
   * Returns the most recent cached Funnel snapshot without shelling out.
   *
   * @returns {TailscaleFunnelSnapshot | null}
   */
  getLastSnapshot() {
    return this._lastSnapshot;
  }

  /**
   * Constructs public Tailscale Funnel connector URLs for Streamable HTTP and legacy SSE.
   *
   * @param {string} token
   * @param {string} [servicePrefix]
   * @returns {{ baseUrl: string | null, mcpUrl: string | null, sseUrl: string | null }}
   */
  buildPublicUrls(token, servicePrefix = '') {
    const dnsName = this._lastSnapshot?.dnsName ?? this._cachedDnsName;
    if (!dnsName) {
      return { baseUrl: null, mcpUrl: null, sseUrl: null };
    }
    const portPart = this.httpsPort === 443 ? '' : `:${this.httpsPort}`;
    const baseUrl = `https://${dnsName}${portPart}${this.funnelPath}`;
    const prefix = servicePrefix ? `/${servicePrefix.replace(/^\/+|\/+$/g, '')}` : '';
    const tokenPart = token ? `/${token}` : '';
    return {
      baseUrl,
      mcpUrl: `${baseUrl}${prefix}/mcp${tokenPart}`,
      sseUrl: `${baseUrl}${prefix}/sse${tokenPart}`,
    };
  }
}
