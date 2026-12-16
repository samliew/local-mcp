// @ts-check
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const LAST_BUILD_ERROR_FILENAME = 'last-build-error.json';

/**
 * @typedef {'repaired' | 'degraded' | 'warning'} DiagnosticSeverity
 */

/**
 * @typedef {Object} DiagnosticEntry
 * @property {string} component
 * @property {DiagnosticSeverity} severity
 * @property {string} message
 * @property {string} [repairAction]
 * @property {string} timestamp
 */

/**
 * @typedef {Object} BoundedStepResult
 * @property {boolean} ok
 * @property {boolean} repaired
 * @property {unknown} value
 * @property {DiagnosticEntry | null} diagnostic
 * @property {Error | null} error
 */

/**
 * @typedef {Object} TunnelRenewalResult
 * @property {boolean} ok
 * @property {boolean} repaired
 * @property {import('./tunnel-manager.js').TunnelStatusSnapshot | null} snapshot
 * @property {DiagnosticEntry | null} diagnostic
 */

/**
 * Sleeps for `ms` milliseconds (no-op when `ms <= 0`).
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delay(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Normalizes an unknown error into an `Error` instance.
 *
 * @param {unknown} err
 * @returns {Error}
 */
function toError(err) {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Executes a service/component start step with isolated, bounded self-repair retries.
 * Never throws; returns a structured result and optional {@link DiagnosticEntry}.
 *
 * @param {{
 *   component: string,
 *   startFn: () => Promise<unknown>,
 *   repairFn?: (err: Error, attempt: number) => Promise<string | void> | string | void,
 *   maxRetries?: number,
 *   retryDelayMs?: number,
 *   log?: (line: string) => void,
 * }} opts
 * @returns {Promise<BoundedStepResult>}
 */
export async function runBoundedStep(opts) {
  const { component, startFn, repairFn, log } = opts;
  const maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? 1));
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? 250);

  /** @type {Error | null} */
  let lastError = null;
  /** @type {string | undefined} */
  let lastRepairAction;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const value = await startFn();
      if (attempt === 0) {
        return { ok: true, repaired: false, value, diagnostic: null, error: null };
      }
      const diagnostic = /** @type {DiagnosticEntry} */ ({
        component,
        severity: 'repaired',
        message: `${component} recovered after retry (initial error: ${lastError?.message ?? 'unknown error'}).`,
        repairAction: lastRepairAction ?? `Retried ${component} startup (attempt ${attempt + 1}).`,
        timestamp: new Date().toISOString(),
      });
      return { ok: true, repaired: true, value, diagnostic, error: null };
    } catch (err) {
      lastError = toError(err);
      if (attempt >= maxRetries) {
        break;
      }
      log?.(
        `[self-repair] ${component} failed (${lastError.message}); running bounded repair attempt ${attempt + 1}/${maxRetries}...`
      );
      if (typeof repairFn === 'function') {
        try {
          const action = await repairFn(lastError, attempt + 1);
          if (typeof action === 'string' && action.trim()) {
            lastRepairAction = action.trim();
          }
        } catch (repairErr) {
          const rErr = toError(repairErr);
          log?.(`[self-repair] ${component} repair step warning: ${rErr.message}`);
        }
      }
      await delay(retryDelayMs * (attempt + 1));
    }
  }

  const finalMessage = lastError?.message ?? 'Unknown startup failure';
  const diagnostic = /** @type {DiagnosticEntry} */ ({
    component,
    severity: 'degraded',
    message: `${component} failed to start: ${finalMessage}`,
    repairAction:
      lastRepairAction ??
      (maxRetries > 0
        ? `Attempted ${maxRetries} automatic repair ${maxRetries === 1 ? 'retry' : 'retries'}.`
        : undefined),
    timestamp: new Date().toISOString(),
  });
  return { ok: false, repaired: false, value: undefined, diagnostic, error: lastError };
}

/**
 * Restores the configured public tunnel with provider-specific renewal on conflict or failure:
 * - **Tailscale**: attempts `tunnelManager.enable('tailscale', ...)`; on failure, runs `tailscale.disable()`
 *   to clear stale Funnel mounts and retries once with backoff.
 * - **Cloudflare** (`cloudflare-quick` / `cloudflare-named`): attempts `tunnelManager.enable(...)`;
 *   on failure, stops any stale `cloudflared` process and calls `tunnelManager.regenerateTunnel()`
 *   (for active quick tunnels) or retries `tunnelManager.enable(...)` once with backoff.
 *
 * Never throws; returns `{ ok, repaired, snapshot, diagnostic }`.
 *
 * @param {{
 *   provider: import('./tunnel-manager.js').TunnelProvider | 'cloudflare',
 *   tunnelManager: import('./tunnel-manager.js').TunnelManager,
 *   tailscale: import('./tailscale-manager.js').TailscaleManager,
 *   cloudflare: import('./cloudflare-manager.js').CloudflareManager,
 *   options?: { cloudflareToken?: string, cloudflareHostname?: string | null },
 *   retryDelayMs?: number,
 *   log?: (line: string) => void,
 * }} params
 * @returns {Promise<TunnelRenewalResult>}
 */
export async function restoreTunnelWithRenewal(params) {
  const { tunnelManager, tailscale, cloudflare, log } = params;
  const options = params.options ?? {};
  const retryDelayMs = Math.max(0, params.retryDelayMs ?? 400);
  /** @type {import('./tunnel-manager.js').TunnelProvider} */
  const provider = params.provider === 'cloudflare' ? 'cloudflare-quick' : params.provider;

  if (provider === 'none') {
    return { ok: true, repaired: false, snapshot: tunnelManager.getStatus(), diagnostic: null };
  }

  const component = `tunnel:${provider}`;
  /** @type {Error} */
  let firstError;

  try {
    const snap = await tunnelManager.enable(provider, options);
    if (snap && snap.active) {
      return { ok: true, repaired: false, snapshot: snap, diagnostic: null };
    }
    firstError = new Error(snap?.lastError || `${provider} tunnel did not report active.`);
  } catch (err) {
    firstError = toError(err);
  }

  log?.(`[self-repair] ${component} initial enable failed (${firstError.message}); renewing tunnel...`);

  /** @type {string} */
  let repairAction = 'Retried tunnel startup.';

  try {
    if (provider === 'tailscale') {
      repairAction = 'Cleared stale Tailscale Funnel mount and retried.';
      await tailscale.disable().catch(() => {});
      await delay(retryDelayMs);
      const snap = await tunnelManager.enable('tailscale', options);
      if (snap && snap.active) {
        return {
          ok: true,
          repaired: true,
          snapshot: snap,
          diagnostic: {
            component,
            severity: 'repaired',
            message: `Tailscale Funnel recovered after clearing stale mount (initial error: ${firstError.message}).`,
            repairAction,
            timestamp: new Date().toISOString(),
          },
        };
      }
      throw new Error(snap?.lastError || 'Tailscale Funnel still inactive after mount reset.');
    }

    // Cloudflare quick or named tunnel
    repairAction =
      provider === 'cloudflare-quick'
        ? 'Stopped stale cloudflared process and regenerated Quick Tunnel.'
        : 'Stopped stale cloudflared process and retried Named Tunnel.';

    await cloudflare.stop().catch(() => {});
    await delay(retryDelayMs);

    const snap =
      provider === 'cloudflare-quick' && tunnelManager.provider === 'cloudflare-quick'
        ? await tunnelManager.regenerateTunnel()
        : await tunnelManager.enable(provider, options);

    if (snap && snap.active) {
      return {
        ok: true,
        repaired: true,
        snapshot: snap,
        diagnostic: {
          component,
          severity: 'repaired',
          message: `Cloudflare tunnel (${provider}) recovered after renewal (initial error: ${firstError.message}).`,
          repairAction,
          timestamp: new Date().toISOString(),
        },
      };
    }
    throw new Error(snap?.lastError || `Cloudflare tunnel (${provider}) still inactive after renewal.`);
  } catch (retryErr) {
    const finalErr = toError(retryErr);
    return {
      ok: false,
      repaired: false,
      snapshot: tunnelManager.getStatus(),
      diagnostic: {
        component,
        severity: 'degraded',
        message: `Public tunnel (${provider}) unavailable: ${finalErr.message}`,
        repairAction,
        timestamp: new Date().toISOString(),
      },
    };
  }
}

/**
 * Persists a non-fatal build failure marker so the restarted daemon can surface a warning banner.
 *
 * @param {string} dataDir
 * @param {{ exitCode?: number | null, message: string, timestamp?: string }} info
 * @returns {Promise<void>}
 */
export async function writeLastBuildError(dataDir, info) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dataDir, LAST_BUILD_ERROR_FILENAME);
  const payload = {
    timestamp: info.timestamp ?? new Date().toISOString(),
    exitCode: typeof info.exitCode === 'number' ? info.exitCode : 1,
    message: String(info.message || 'npm run build failed').slice(0, 1000),
  };
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/**
 * Removes any stale `last-build-error.json` marker after a clean build.
 *
 * @param {string} dataDir
 * @returns {Promise<void>}
 */
export async function clearLastBuildError(dataDir) {
  const filePath = path.join(dataDir, LAST_BUILD_ERROR_FILENAME);
  await unlink(filePath).catch(() => {});
}

/**
 * Reads and consumes `last-build-error.json` on daemon startup, returning a `warning` diagnostic if present.
 *
 * @param {string} dataDir
 * @returns {Promise<DiagnosticEntry | null>}
 */
export async function consumeLastBuildError(dataDir) {
  const filePath = path.join(dataDir, LAST_BUILD_ERROR_FILENAME);
  try {
    const raw = await readFile(filePath, 'utf8');
    await unlink(filePath).catch(() => {});
    const parsed = /** @type {{ timestamp?: string, exitCode?: number, message?: string }} */ (JSON.parse(raw));
    const exitPart = typeof parsed.exitCode === 'number' ? ` (exit code ${parsed.exitCode})` : '';
    const detail = typeof parsed.message === 'string' && parsed.message.trim() ? `: ${parsed.message.trim()}` : '';
    return {
      component: 'build',
      severity: 'warning',
      message: `Last asset build failed${exitPart}${detail}. Running with previously built assets.`,
      repairAction: 'Fix the build error and click Restart Local MCP to rebuild assets.',
      timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
