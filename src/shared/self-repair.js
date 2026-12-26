// @ts-check
import { execFile } from 'node:child_process';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { findListeningPids, forceKillPidWithStatus, killProcessTreeWithStatus } from './force-stop.js';

export const LAST_BUILD_ERROR_FILENAME = 'last-build-error.json';
export const LAST_UPDATE_ERROR_FILENAME = 'last-update-error.json';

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
 * @typedef {'ok' | 'fixed' | 'warn' | 'action_required' | 'failed'} SelfRepairCheckStatus
 */

/**
 * @typedef {Object} SelfRepairCheck
 * @property {string} id
 * @property {string} label
 * @property {SelfRepairCheckStatus} status
 * @property {string} detail
 * @property {string} [actionTaken]
 */

/**
 * @typedef {Object} PortListenerInfo
 * @property {number} pid
 * @property {string} name
 * @property {string} commandLine
 * @property {boolean} isOrphanedSidecar
 */

/**
 * @typedef {Object} PortConflictInfo
 * @property {string} serviceId
 * @property {number} port
 * @property {PortListenerInfo[]} listeners
 * @property {number | null} suggestedPort
 */

/**
 * @typedef {Object} ServiceSelfRepairResult
 * @property {string} serviceId
 * @property {string} label
 * @property {boolean} ok
 * @property {number} [statusCode]
 * @property {string} summary
 * @property {SelfRepairCheck[]} checks
 * @property {number} fixedCount
 * @property {number} remainingCount
 * @property {PortConflictInfo} [portConflict]
 * @property {string} [manualCommand]
 * @property {string[]} [steps]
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
    setTimeout(resolve, ms);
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

/**
 * Reads `last-update-error.json` on daemon startup without deleting it, returning a `warning` diagnostic if present.
 *
 * @param {string} dataDir
 * @returns {Promise<DiagnosticEntry | null>}
 */
export async function readLastUpdateErrorDiagnostic(dataDir) {
  const filePath = path.join(dataDir, LAST_UPDATE_ERROR_FILENAME);
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = /** @type {{ timestamp?: string, targetVersion?: string | null, message?: string }} */ (
      JSON.parse(raw)
    );
    const verPart =
      typeof parsed.targetVersion === 'string' && parsed.targetVersion ? ` to v${parsed.targetVersion}` : '';
    const detail = typeof parsed.message === 'string' && parsed.message.trim() ? `: ${parsed.message.trim()}` : '';
    return {
      component: 'update',
      severity: 'warning',
      message: `Last software update${verPart} failed${detail}.`,
      repairAction: 'Open Developer Hub -> System (/hub?tab=system) to inspect update.log or retry.',
      timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/** @type {import('./force-stop.js').ExecFn} */
const defaultExec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { shell: false, windowsHide: true, timeout: 10_000 }, (_err, stdout) =>
      resolve(String(stdout ?? ''))
    );
  });

/**
 * Checks whether an error code indicates IPv6/address-family unavailability on the host.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isAddressFamilyUnavailable(err) {
  const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
  return code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT';
}

/**
 * Probes whether a TCP port is currently accepting connections on `host`.
 * Ignores `EADDRNOTAVAIL` / `EAFNOSUPPORT` so dual-family loopback checks work on IPv4-only hosts.
 *
 * @param {number} port
 * @param {string} [host]
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
function probePortOpen(port, host = '127.0.0.1', timeoutMs = 300) {
  return new Promise((resolve) => {
    let settled = false;
    /** @type {net.Socket} */
    let socket;
    try {
      socket = net.createConnection({ host, port });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    /**
     * @param {boolean} open
     */
    const finish = (open) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * Returns the loopback hosts to probe so `::1`-only listeners are never missed.
 *
 * @param {string} host
 * @returns {string[]}
 */
function getProbeHosts(host) {
  if (host === '127.0.0.1') return ['127.0.0.1', '::1'];
  if (host === '::1') return ['::1', '127.0.0.1'];
  return [host];
}

/**
 * Probes a port across the relevant hosts (`127.0.0.1` + `::1` for loopback).
 *
 * @param {number} port
 * @param {string} host
 * @param {(port: number, host?: string) => Promise<boolean>} isPortOpen
 * @returns {Promise<boolean>}
 */
async function probePortAnyHost(port, host, isPortOpen) {
  const hosts = getProbeHosts(host);
  const results = await Promise.all(
    hosts.map((h) =>
      Promise.resolve()
        .then(() => isPortOpen(port, h))
        .catch((err) => {
          if (isAddressFamilyUnavailable(err)) return false;
          throw err;
        })
    )
  );
  return results.some(Boolean);
}

/**
 * Parses JSON output from a batched `Get-CimInstance Win32_Process` query.
 *
 * @param {string} raw
 * @param {number[]} pids
 * @returns {Map<number, { name: string, commandLine: string }>}
 */
function parseWin32CimProcesses(raw, pids) {
  /** @type {Map<number, { name: string, commandLine: string }>} */
  const map = new Map();
  if (!raw) return map;
  const parsed = /** @type {unknown} */ (JSON.parse(raw));
  const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec =
      /** @type {{ ProcessId?: unknown, processId?: unknown, Name?: unknown, name?: unknown, CommandLine?: unknown, commandLine?: unknown }} */ (
        item
      );
    const rawPid = rec.ProcessId ?? rec.processId;
    const pid = typeof rawPid === 'number' ? rawPid : pids.length === 1 ? pids[0] : NaN;
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const name = typeof rec.Name === 'string' ? rec.Name : typeof rec.name === 'string' ? rec.name : '';
    const commandLine =
      typeof rec.CommandLine === 'string'
        ? rec.CommandLine
        : typeof rec.commandLine === 'string'
          ? rec.commandLine
          : '';
    if (name || commandLine) {
      map.set(pid, { name, commandLine });
    }
  }
  return map;
}

/**
 * Looks up process names and command lines for multiple PIDs using OS tools with `shell: false`.
 * On Windows, batches all validated integer PIDs into a single `Get-CimInstance Win32_Process`
 * query and falls back to `tasklist` for any PID missing from the CIM response.
 *
 * @param {number[]} pids
 * @param {import('./force-stop.js').ExecFn} exec
 * @param {NodeJS.Platform} platform
 * @returns {Promise<Map<number, { name: string, commandLine: string }>>}
 */
async function lookupProcessesInfo(pids, exec, platform) {
  /** @type {Map<number, { name: string, commandLine: string }>} */
  const results = new Map();
  if (pids.length === 0) return results;

  if (platform === 'win32') {
    const filter = pids.map((pid) => `ProcessId = ${pid}`).join(' OR ');
    const psScript = [
      `$procs = @(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | ForEach-Object { @{ ProcessId = [int]$_.ProcessId; Name = [string]$_.Name; CommandLine = [string]$_.CommandLine } })`,
      'if ($procs.Count -gt 0) { $procs | ConvertTo-Json -Compress }',
    ].join('; ');
    try {
      const raw = (await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript])).trim();
      const parsedMap = parseWin32CimProcesses(raw, pids);
      for (const [pid, info] of parsedMap.entries()) {
        results.set(pid, info);
      }
    } catch {
      // Fall through to tasklist fallback for missing PIDs.
    }

    for (const pid of pids) {
      if (results.has(pid)) continue;
      try {
        const csvOut = await exec('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
        const firstLine = csvOut
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.startsWith('"'));
        if (firstLine) {
          const match = /^"([^"]+)"/.exec(firstLine);
          results.set(pid, { name: match?.[1] ?? '', commandLine: '' });
          continue;
        }
      } catch {
        // Record empty details below.
      }
      results.set(pid, { name: '', commandLine: '' });
    }
    return results;
  }

  for (const pid of pids) {
    try {
      const out = await exec('ps', ['-p', String(pid), '-o', 'comm=,args=']);
      const line = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (!line) {
        results.set(pid, { name: '', commandLine: '' });
        continue;
      }
      const match = /^(\S+)(?:\s+(.*))?$/.exec(line);
      results.set(pid, {
        name: match?.[1] ?? '',
        commandLine: match?.[2] ?? '',
      });
    } catch {
      results.set(pid, { name: '', commandLine: '' });
    }
  }
  return results;
}

/**
 * Inspects foreign processes currently listening on a TCP port and classifies orphaned sidecars.
 *
 * @param {number} port
 * @param {{
 *   matchOrphanFn?: (info: { pid: number, name: string, commandLine: string }) => boolean,
 *   excludePids?: Iterable<number>,
 *   exec?: import('./force-stop.js').ExecFn,
 *   platform?: NodeJS.Platform,
 *   findListeningPidsFn?: (port: number) => Promise<number[]>,
 * }} [opts]
 * @returns {Promise<PortListenerInfo[]>}
 */
export async function inspectPortListeners(port, opts = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
  const exec = opts.exec ?? defaultExec;
  const platform = opts.platform ?? process.platform;
  const matchOrphanFn = opts.matchOrphanFn ?? (() => false);
  const findPids = opts.findListeningPidsFn ?? ((p) => findListeningPids(p, exec, platform));

  /** @type {Set<number>} */
  const excluded = new Set([process.pid]);
  if (opts.excludePids) {
    for (const p of opts.excludePids) {
      if (Number.isInteger(p) && p > 0) excluded.add(p);
    }
  }

  /** @type {number[]} */
  let rawPids;
  try {
    rawPids = await findPids(port);
  } catch {
    return [];
  }

  /** @type {Set<number>} */
  const seen = new Set();
  /** @type {number[]} */
  const targetPids = [];
  for (const pid of rawPids) {
    if (!Number.isInteger(pid) || pid <= 0 || excluded.has(pid) || seen.has(pid)) continue;
    seen.add(pid);
    targetPids.push(pid);
  }

  const infoMap = await lookupProcessesInfo(targetPids, exec, platform);
  /** @type {PortListenerInfo[]} */
  const listeners = [];
  for (const pid of targetPids) {
    const info = infoMap.get(pid) ?? { name: '', commandLine: '' };
    const isOrphanedSidecar = Boolean(matchOrphanFn({ pid, name: info.name, commandLine: info.commandLine }));
    listeners.push({ pid, name: info.name, commandLine: info.commandLine, isOrphanedSidecar });
  }
  return listeners;
}

/**
 * Scans `startPort + 1 .. startPort + maxOffset` (bounded `1024..65535`) for a free TCP port.
 * Probes both `127.0.0.1` and `::1` for loopback hosts (ignoring `EADDRNOTAVAIL`/`EAFNOSUPPORT`).
 *
 * @param {number} startPort
 * @param {{
 *   isPortOpenFn?: (port: number, host?: string) => Promise<boolean>,
 *   maxOffset?: number,
 *   host?: string,
 * }} [opts]
 * @returns {Promise<number | null>}
 */
export async function findNextAvailablePort(startPort, opts = {}) {
  const base = Math.floor(startPort);
  if (!Number.isFinite(base)) return null;
  const maxOffset = Math.max(1, Math.floor(opts.maxOffset ?? 20));
  const host = opts.host ?? '127.0.0.1';
  const isPortOpen = opts.isPortOpenFn ?? ((p, h) => probePortOpen(p, h ?? host));

  const lower = Math.max(1024, base + 1);
  const upper = Math.min(65535, base + maxOffset);
  for (let candidate = lower; candidate <= upper; candidate += 1) {
    const open = await probePortAnyHost(candidate, host, isPortOpen);
    if (!open) return candidate;
  }
  return null;
}

/**
 * Formats a concise human-readable description of port listeners.
 *
 * @param {PortListenerInfo[]} listeners
 * @returns {string}
 */
function formatListenersSummary(listeners) {
  return listeners.map((l) => `PID ${l.pid} (${l.name || 'unknown'})`).join(', ');
}

/**
 * Checks whether two inspected listener records represent the same process identity.
 *
 * @param {PortListenerInfo} expected
 * @param {PortListenerInfo} current
 * @returns {boolean}
 */
function isSameListenerIdentity(expected, current) {
  return (
    expected.pid === current.pid &&
    expected.name.trim().toLowerCase() === current.name.trim().toLowerCase() &&
    expected.commandLine.trim() === current.commandLine.trim()
  );
}

/**
 * Verifies that every live listener matches an entry in `expectedListeners` (preventing TOCTOU PID reuse kills).
 *
 * @param {PortListenerInfo[]} expectedListeners
 * @param {PortListenerInfo[]} currentListeners
 * @param {{ requireOrphan?: boolean }} [options]
 * @returns {{ ok: true, matched: PortListenerInfo[] } | { ok: false, reason: string }}
 */
function verifyListenerIdentities(expectedListeners, currentListeners, options = {}) {
  /** @type {Map<number, PortListenerInfo>} */
  const expectedByPid = new Map();
  for (const listener of expectedListeners) {
    expectedByPid.set(listener.pid, listener);
  }
  /** @type {PortListenerInfo[]} */
  const matched = [];
  for (const current of currentListeners) {
    const expected = expectedByPid.get(current.pid);
    if (!expected) {
      return {
        ok: false,
        reason: `new listener PID ${current.pid} (${current.name || 'unknown'}) appeared`,
      };
    }
    if (!isSameListenerIdentity(expected, current)) {
      return {
        ok: false,
        reason: `PID ${current.pid} changed from ${expected.name || 'unknown'} to ${current.name || 'unknown'}`,
      };
    }
    if (options.requireOrphan && current.isOrphanedSidecar !== true) {
      return {
        ok: false,
        reason: `PID ${current.pid} (${current.name || 'unknown'}) is no longer classified as an orphaned sidecar`,
      };
    }
    matched.push(current);
  }
  return { ok: true, matched };
}

/**
 * Checks whether an error indicates insufficient privileges (`EPERM` / `Access is denied`).
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isAccessDeniedError(err) {
  if (!err) return false;
  const rec =
    typeof err === 'object' ? /** @type {{ code?: unknown, stderr?: unknown, message?: unknown }} */ (err) : null;
  const code = typeof rec?.code === 'string' ? rec.code.toUpperCase() : '';
  if (code === 'EPERM' || code === 'EACCES') return true;
  const text = `${err instanceof Error ? err.message : String(err)}\n${typeof rec?.stderr === 'string' ? rec.stderr : ''}`;
  return /\b(?:access\s+is\s+denied|operation\s+not\s+permitted|permission\s+denied|eperm|eacces)\b/i.test(text);
}

/**
 * Builds manual elevated kill command + steps when stopping a listener hits `EPERM` / `Access is denied`.
 *
 * @param {PortListenerInfo[]} listeners
 * @param {NodeJS.Platform} platform
 * @returns {{ manualCommand: string, steps: string[] }}
 */
function buildManualKillGuidance(listeners, platform) {
  if (platform === 'win32') {
    return {
      manualCommand: listeners.map((l) => `taskkill /PID ${l.pid} /T /F`).join('; '),
      steps: [
        'Open Command Prompt or PowerShell as Administrator.',
        'Run the command above to stop the elevated process(es).',
        'Retry Self-Repair once the port is released.',
      ],
    };
  }
  return {
    manualCommand: listeners.map((l) => `sudo kill -9 ${l.pid}`).join(' && '),
    steps: [
      'Open a terminal.',
      'Run the command above and enter your administrator password.',
      'Retry Self-Repair once the port is released.',
    ],
  };
}

/**
 * Returns a hint when Windows listeners have empty command lines (typical for elevated/other-user processes).
 *
 * @param {PortListenerInfo[]} listeners
 * @param {NodeJS.Platform} platform
 * @returns {string}
 */
function getElevatedCommandLineHint(listeners, platform) {
  if (platform !== 'win32') return '';
  if (!listeners.some((l) => !l.commandLine.trim())) return '';
  return ' (Command line unavailable; may be an elevated or other-user process.)';
}

/**
 * Shared port-conflict resolver used by Local Browser (Playwright) and Local Desktop (MeshCentral).
 * Auto-kills only when every foreign listener matches `matchOrphanFn`, unless
 * `forceKillPortConflict: true` or `switchPort: true` is explicitly requested.
 * Re-verifies process identity immediately before killing to prevent TOCTOU PID reuse kills.
 *
 * @param {{
 *   serviceId: string,
 *   port: number,
 *   label?: string,
 *   matchOrphanFn?: (info: { pid: number, name: string, commandLine: string }) => boolean,
 *   excludePids?: Iterable<number>,
 *   expectedListeners?: PortListenerInfo[],
 *   switchPort?: boolean,
 *   forceKillPortConflict?: boolean,
 *   onSwitchPort?: (nextPort: number) => Promise<void> | void,
 *   isPortOpenFn?: (port: number, host?: string) => Promise<boolean>,
 *   findListeningPidsFn?: (port: number) => Promise<number[]>,
 *   inspectListenersFn?: (port: number, opts?: Parameters<typeof inspectPortListeners>[1]) => Promise<PortListenerInfo[]>,
 *   killTreeFn?: (pid: number) => Promise<void>,
 *   forceKillPortFn?: (port: number) => Promise<number[] | void>,
 *   waitPortFreeFn?: (port: number) => Promise<boolean>,
 *   findNextPortFn?: (startPort: number) => Promise<number | null>,
 *   exec?: import('./force-stop.js').ExecFn,
 *   platform?: NodeJS.Platform,
 *   host?: string,
 * }} opts
 * @returns {Promise<{ check: SelfRepairCheck, portConflict?: PortConflictInfo, switchedPort?: number, manualCommand?: string, steps?: string[], resolved: boolean }>}
 */
export async function resolvePortConflict(opts) {
  const { serviceId, port } = opts;
  const label = opts.label ?? `Port ${port}`;
  const checkId = 'port_conflict';
  const host = opts.host ?? '127.0.0.1';
  const exec = opts.exec ?? defaultExec;
  const platform = opts.platform ?? process.platform;
  const isPortOpen = opts.isPortOpenFn ?? ((p, h) => probePortOpen(p, h ?? host));
  const findNextPort = opts.findNextPortFn ?? ((p) => findNextAvailablePort(p, { isPortOpenFn: isPortOpen, host }));
  const inspectListeners = opts.inspectListenersFn ?? inspectPortListeners;

  /** @type {Set<number>} */
  const excluded = new Set([process.pid]);
  if (opts.excludePids) {
    for (const p of opts.excludePids) {
      if (Number.isInteger(p) && p > 0) excluded.add(p);
    }
  }

  /**
   * @param {number} targetPort
   * @returns {Promise<boolean>}
   */
  const isPortStillBound = async (targetPort) => {
    if (opts.findListeningPidsFn) {
      try {
        const pids = (await opts.findListeningPidsFn(targetPort)).filter((p) => !excluded.has(p));
        if (pids.length > 0) return true;
      } catch {
        // Fall through to TCP probe.
      }
    }
    if (await probePortAnyHost(targetPort, host, isPortOpen)) return true;
    if (!opts.findListeningPidsFn && !opts.isPortOpenFn) {
      try {
        const pids = (await findListeningPids(targetPort, exec, platform)).filter((p) => !excluded.has(p));
        if (pids.length > 0) return true;
      } catch {
        // Ignore if OS listener probe is unavailable.
      }
    }
    return false;
  };

  const waitPortFree =
    opts.waitPortFreeFn ??
    (async (targetPort) => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (!(await isPortStillBound(targetPort))) return true;
        await delay(100);
      }
      return !(await isPortStillBound(targetPort));
    });

  /**
   * @param {PortListenerInfo} listener
   * @returns {Promise<{ accessDenied: boolean }>}
   */
  const killVerifiedListener = async (listener) => {
    if (opts.killTreeFn) {
      try {
        await opts.killTreeFn(listener.pid);
        return { accessDenied: false };
      } catch (err) {
        if (isAccessDeniedError(err)) return { accessDenied: true };
        throw err;
      }
    }
    if (listener.name.trim()) {
      const res = await forceKillPidWithStatus(listener.pid, listener.name, exec, platform);
      return { accessDenied: res.reason === 'access_denied' };
    }
    const res = await killProcessTreeWithStatus(listener.pid, { exec, platform });
    return { accessDenied: res.reason === 'access_denied' };
  };

  /**
   * @param {PortListenerInfo[]} listenersToKill
   * @returns {Promise<{ accessDenied: boolean }>}
   */
  const forceKillVerifiedListeners = async (listenersToKill) => {
    let accessDenied = false;
    let needsPortFallback = false;
    for (const listener of listenersToKill) {
      if (opts.killTreeFn) {
        try {
          await opts.killTreeFn(listener.pid);
          continue;
        } catch (err) {
          if (isAccessDeniedError(err)) {
            accessDenied = true;
            continue;
          }
          needsPortFallback = true;
          continue;
        }
      }
      const res = listener.name.trim()
        ? await forceKillPidWithStatus(listener.pid, listener.name, exec, platform)
        : await killProcessTreeWithStatus(listener.pid, { exec, platform });
      if (res.reason === 'access_denied') {
        accessDenied = true;
      } else if (res.reason === 'not_found' || res.reason === 'failed') {
        needsPortFallback = true;
      }
    }
    if (!accessDenied && needsPortFallback && opts.forceKillPortFn) {
      try {
        await opts.forceKillPortFn(port);
        return { accessDenied: false };
      } catch (err) {
        if (isAccessDeniedError(err)) return { accessDenied: true };
        throw err;
      }
    }
    return { accessDenied };
  };

  if (opts.switchPort === true) {
    const nextPort = await findNextPort(port);
    if (nextPort === null) {
      return {
        resolved: false,
        check: {
          id: checkId,
          label,
          status: 'failed',
          detail: `No available replacement port found near ${port}.`,
        },
      };
    }
    try {
      if (typeof opts.onSwitchPort === 'function') {
        await opts.onSwitchPort(nextPort);
      }
      return {
        resolved: true,
        switchedPort: nextPort,
        check: {
          id: checkId,
          label,
          status: 'fixed',
          detail: `Switched ${serviceId} port from ${port} to ${nextPort}.`,
          actionTaken: `Updated port to ${nextPort}.`,
        },
      };
    } catch (err) {
      return {
        resolved: false,
        check: {
          id: checkId,
          label,
          status: 'failed',
          detail: `Failed to switch port from ${port} to ${nextPort}: ${toError(err).message}`,
        },
      };
    }
  }

  const inspectOpts = {
    matchOrphanFn: opts.matchOrphanFn,
    excludePids: opts.excludePids,
    exec,
    platform,
    ...(opts.findListeningPidsFn ? { findListeningPidsFn: opts.findListeningPidsFn } : {}),
  };
  const listeners = await inspectListeners(port, inspectOpts);

  if (listeners.length === 0) {
    return {
      resolved: true,
      check: {
        id: checkId,
        label,
        status: 'ok',
        detail: `Port ${port} has no conflicting listeners.`,
      },
    };
  }

  if (opts.expectedListeners && opts.expectedListeners.length > 0) {
    const expectedCheck = verifyListenerIdentities(opts.expectedListeners, listeners);
    if (!expectedCheck.ok) {
      return {
        resolved: false,
        check: {
          id: checkId,
          label,
          status: 'failed',
          detail: `Aborted stopping listener on port ${port} because process identity changed (${expectedCheck.reason}). Re-run self-repair to re-inspect.`,
          actionTaken: 'Aborted kill due to listener identity mismatch.',
        },
      };
    }
  }

  const desc = formatListenersSummary(listeners);
  const pidList = listeners.map((l) => l.pid).join(', ');
  const allOrphans = listeners.every((l) => l.isOrphanedSidecar === true);

  if (allOrphans) {
    const rechecked = await inspectListeners(port, inspectOpts);
    if (rechecked.length === 0) {
      return {
        resolved: true,
        check: {
          id: checkId,
          label,
          status: 'ok',
          detail: `Port ${port} has no conflicting listeners.`,
        },
      };
    }
    const verified = verifyListenerIdentities(listeners, rechecked, { requireOrphan: true });
    if (!verified.ok) {
      return {
        resolved: false,
        check: {
          id: checkId,
          label,
          status: 'failed',
          detail: `Aborted stopping orphaned listener(s) on port ${port} because process identity changed (${verified.reason}). Re-run self-repair to re-inspect.`,
          actionTaken: 'Aborted kill due to listener identity mismatch.',
        },
      };
    }
    let accessDenied = false;
    for (const listener of verified.matched) {
      const res = await killVerifiedListener(listener);
      if (res.accessDenied) accessDenied = true;
    }
    if (accessDenied) {
      const { manualCommand, steps } = buildManualKillGuidance(verified.matched, platform);
      return {
        resolved: false,
        manualCommand,
        steps,
        check: {
          id: checkId,
          label,
          status: 'action_required',
          detail: `Administrator privileges are required to stop orphaned listener(s) on port ${port}: ${desc}.${getElevatedCommandLineHint(verified.matched, platform)}`,
          actionTaken: 'Kill denied due to insufficient privileges.',
        },
      };
    }
    const isFree = await waitPortFree(port);
    if (isFree) {
      return {
        resolved: true,
        check: {
          id: checkId,
          label,
          status: 'fixed',
          detail: `Terminated orphaned sidecar listener(s) on port ${port}: ${desc}.`,
          actionTaken: `Killed orphaned PID(s) ${pidList} and confirmed port ${port} is free.`,
        },
      };
    }
    return {
      resolved: false,
      check: {
        id: checkId,
        label,
        status: 'failed',
        detail: `Attempted to stop orphaned listener(s) on port ${port} (${desc}), but the port is still in use.${getElevatedCommandLineHint(verified.matched, platform)}`,
        actionTaken: `Attempted kill of PID(s) ${pidList}.`,
      },
    };
  }

  if (opts.forceKillPortConflict === true) {
    const rechecked = await inspectListeners(port, inspectOpts);
    if (rechecked.length === 0) {
      return {
        resolved: true,
        check: {
          id: checkId,
          label,
          status: 'ok',
          detail: `Port ${port} has no conflicting listeners.`,
        },
      };
    }
    const verified = verifyListenerIdentities(opts.expectedListeners ?? listeners, rechecked);
    if (!verified.ok) {
      return {
        resolved: false,
        check: {
          id: checkId,
          label,
          status: 'failed',
          detail: `Aborted force-kill on port ${port} because process identity changed (${verified.reason}). Re-run self-repair to re-inspect.`,
          actionTaken: 'Aborted force-kill due to listener identity mismatch.',
        },
      };
    }
    const killRes = await forceKillVerifiedListeners(verified.matched);
    if (killRes.accessDenied) {
      const { manualCommand, steps } = buildManualKillGuidance(verified.matched, platform);
      return {
        resolved: false,
        manualCommand,
        steps,
        check: {
          id: checkId,
          label,
          status: 'action_required',
          detail: `Administrator privileges are required to stop conflicting listener(s) on port ${port}: ${desc}.${getElevatedCommandLineHint(verified.matched, platform)}`,
          actionTaken: 'Force-kill denied due to insufficient privileges.',
        },
      };
    }
    const isFree = await waitPortFree(port);
    if (isFree) {
      return {
        resolved: true,
        check: {
          id: checkId,
          label,
          status: 'fixed',
          detail: `Force-killed conflicting listener(s) on port ${port}: ${desc}.`,
          actionTaken: `Force-killed PID(s) ${pidList} and confirmed port ${port} is free.`,
        },
      };
    }
    return {
      resolved: false,
      check: {
        id: checkId,
        label,
        status: 'failed',
        detail: `Force-killed listener(s) on port ${port} (${desc}), but the port is still in use.${getElevatedCommandLineHint(verified.matched, platform)}`,
        actionTaken: `Attempted force-kill of PID(s) ${pidList}.`,
      },
    };
  }

  const suggestedPort = await findNextPort(port);
  /** @type {PortConflictInfo} */
  const portConflict = {
    serviceId,
    port,
    listeners,
    suggestedPort,
  };
  const suggestionNote =
    suggestedPort !== null
      ? ` Switch to port ${suggestedPort} or confirm force-kill.`
      : ' Confirm force-kill or stop the process manually.';
  return {
    resolved: false,
    portConflict,
    check: {
      id: checkId,
      label,
      status: 'action_required',
      detail: `Port ${port} is in use by ${desc}.${getElevatedCommandLineHint(listeners, platform)}${suggestionNote}`,
    },
  };
}

/**
 * Builds a normalized {@link ServiceSelfRepairResult} with computed counts, `ok`, and summary.
 *
 * @param {string} serviceId
 * @param {string} label
 * @param {SelfRepairCheck[]} checks
 * @param {{
 *   statusCode?: number,
 *   summary?: string,
 *   portConflict?: PortConflictInfo,
 *   manualCommand?: string,
 *   steps?: string[],
 * }} [extra]
 * @returns {ServiceSelfRepairResult}
 */
export function buildServiceSelfRepairResult(serviceId, label, checks, extra = {}) {
  const fixedCount = checks.filter((c) => c.status === 'fixed').length;
  const remainingCount = checks.filter((c) => c.status === 'action_required' || c.status === 'failed').length;
  const ok = remainingCount === 0;
  let summary = extra.summary;
  if (!summary) {
    if (remainingCount > 0) {
      summary =
        fixedCount > 0
          ? `${label}: fixed ${fixedCount} issue${fixedCount === 1 ? '' : 's'}, ${remainingCount} remaining.`
          : `${label}: ${remainingCount} issue${remainingCount === 1 ? '' : 's'} need${remainingCount === 1 ? 's' : ''} attention.`;
    } else if (fixedCount > 0) {
      summary = `${label}: repaired ${fixedCount} issue${fixedCount === 1 ? '' : 's'}.`;
    } else if (checks.some((c) => c.status === 'warn')) {
      summary = `${label}: healthy with warnings.`;
    } else {
      summary = `${label}: all ${checks.length} check${checks.length === 1 ? '' : 's'} passed.`;
    }
  }
  /** @type {ServiceSelfRepairResult} */
  const result = {
    serviceId,
    label,
    ok,
    summary,
    checks,
    fixedCount,
    remainingCount,
  };
  if (extra.statusCode !== undefined) result.statusCode = extra.statusCode;
  if (extra.portConflict !== undefined) result.portConflict = extra.portConflict;
  if (extra.manualCommand !== undefined) result.manualCommand = extra.manualCommand;
  if (extra.steps !== undefined) result.steps = extra.steps;
  return result;
}
