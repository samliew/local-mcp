// @ts-check
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireUpdateLock,
  checkForLatestRelease,
  readLastUpdateError,
  readUpdateLogTail,
  releaseUpdateLock,
  runUpdatePreflight,
} from './update-manager.js';
import { getPackageVersion } from './version.js';

/** @typedef {import('./orchestrator.js').LocalBrowserMcpOrchestrator} LocalBrowserMcpOrchestrator */

export const CLI_SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'bin',
  'local-mcp.js'
);
export const AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const AUTO_UPDATE_BUSY_RETRY_MS = 60 * 1000;
export const cachedOrchestratorPkgVersion = getPackageVersion();

/**
 * @param {LocalBrowserMcpOrchestrator} orch
 */
export function getUpdateStatus(orch) {
  const s = orch.settingsStore.get();
  const res = orch._updateCheckResult;
  return {
    currentVersion: cachedOrchestratorPkgVersion,
    latestVersion: res?.latestVersion ?? null,
    updateAvailable: Boolean(res?.updateAvailable),
    release: res?.release ?? null,
    checkedAt: res?.checkedAt ?? null,
    fromCache: Boolean(res?.fromCache),
    error: res?.error ?? null,
    installMethod: orch._installMethod,
    checking: orch._updateChecking,
    updating: orch._updating,
    updateCheckEnabled: s.updateCheckEnabled !== false,
    autoUpdateEnabled: Boolean(s.autoUpdateEnabled),
    dismissedUpdateVersion: s.dismissedUpdateVersion ?? null,
    lastError: orch._lastUpdateError,
  };
}

/**
 * Checks GitHub Releases (with npm fallback) for a newer stable release.
 *
 * @param {{ bypassCache?: boolean }} [opts]
 * @returns {Promise<Record<string, unknown>>}
 */
/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {{ bypassCache?: boolean }} [opts]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function checkForUpdates(orch, opts = {}) {
  if (orch._updateCheckInFlight) {
    return orch._updateCheckInFlight;
  }
  orch._updateChecking = true;
  orch._scheduleStateBroadcast();
  const run = (async () => {
    try {
      orch._updateCheckResult = await checkForLatestRelease({
        currentVersion: cachedOrchestratorPkgVersion,
        dataDir: orch.config.dataDir,
        bypassCache: Boolean(opts.bypassCache),
      });
      orch._lastUpdateError = await readLastUpdateError(orch.config.dataDir);
      return orch.getUpdateStatus();
    } finally {
      orch._updateChecking = false;
      orch._updateCheckInFlight = null;
      orch._scheduleStateBroadcast();
    }
  })();
  orch._updateCheckInFlight = run;
  return run;
}

/**
 * Persists a dismissed update version so the global banner stays hidden for that version.
 *
 * @param {string | null} [version]
 * @returns {Promise<Record<string, unknown>>}
 */
/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {string | null} [version]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function dismissUpdate(orch, version) {
  const target =
    typeof version === 'string' && version.trim() ? version.trim() : (orch._updateCheckResult?.latestVersion ?? null);
  await orch.settingsStore.update({ dismissedUpdateVersion: target });
  orch._scheduleStateBroadcast();
  return orch.getUpdateStatus();
}

/**
 * Reads the tail of `~/.local-mcp/logs/update.log`.
 *
 * @param {number} [maxLines]
 */
/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {number} [maxLines]
 */
export async function getUpdateLogTail(orch, maxLines = 150) {
  return readUpdateLogTail(orch.config.logsDir, maxLines);
}

/**
 * Returns true when no non-SSE gateway requests, pending approvals, or active automation runs are in flight.
 *
 * @returns {boolean}
 */
/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @returns {boolean}
 */
export function isIdleForAutoUpdate(orch) {
  if (orch.gateway.getActiveRequestCount() > 0) return false;
  if (orch.approvalQueue.getPending().length > 0) return false;
  return true;
}

/**
 * Schedules (or cancels) the 6-hour periodic idle auto-update loop.
 */
/**
 * @param {LocalBrowserMcpOrchestrator} orch
 */
export function schedulePeriodicAutoUpdate(orch) {
  if (orch._updateCheckTimer) {
    clearInterval(orch._updateCheckTimer);
    orch._updateCheckTimer = null;
  }
  if (orch._updateRetryTimer) {
    clearTimeout(orch._updateRetryTimer);
    orch._updateRetryTimer = null;
  }
  if (orch._stopping || !orch.settingsStore.get().autoUpdateEnabled) return;
  const runCheck = () => {
    if (orch._stopping || !orch.settingsStore.get().autoUpdateEnabled || orch._updating) return;
    if (!orch._isIdleForAutoUpdate()) {
      if (!orch._updateRetryTimer) {
        orch._updateRetryTimer = setTimeout(() => {
          orch._updateRetryTimer = null;
          runCheck();
        }, AUTO_UPDATE_BUSY_RETRY_MS);
        orch._updateRetryTimer.unref?.();
      }
      return;
    }
    void orch
      .checkForUpdates({ bypassCache: true })
      .then((status) => {
        if (status.updateAvailable) {
          void orch._maybeTriggerAutoUpdate(status);
        }
      })
      .catch(() => {});
  };
  orch._updateCheckTimer = setInterval(runCheck, AUTO_UPDATE_INTERVAL_MS);
  orch._updateCheckTimer.unref?.();
}

/**
 * Automatically applies a newer stable release unless the exact same version already failed once.
 *
 * @param {Record<string, unknown>} status
 */
/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {Record<string, unknown>} status
 */
export async function maybeTriggerAutoUpdate(orch, status) {
  if (orch._stopping || orch._updating || !orch.settingsStore.get().autoUpdateEnabled) return;
  const latestVersion = typeof status.latestVersion === 'string' ? status.latestVersion : null;
  if (!latestVersion) return;
  if (orch._lastUpdateError?.targetVersion === latestVersion) {
    orch._log(`[update] Skipping auto-update to v${latestVersion} because a previous attempt failed.`);
    return;
  }
  if (!orch._isIdleForAutoUpdate()) return;
  const res = await orch.requestUpdate({ auto: true });
  if (!res.ok) {
    orch._log(`[update] Auto-update pre-flight deferred: ${res.error || res.reason || 'unknown'}`);
  }
}

/**
 * Runs pre-flight checks while live and launches the detached hidden updater worker.
 *
 * @param {{ auto?: boolean }} [opts]
 * @returns {Promise<{ ok: boolean, statusCode?: number, reason?: string, error?: string, targetVersion?: string, installMethod?: string }>}
 */
/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {{ auto?: boolean }} [opts]
 * @returns {Promise<{ ok: boolean, statusCode?: number, reason?: string, error?: string, targetVersion?: string, installMethod?: string }>}
 */
export async function requestUpdate(orch, opts = {}) {
  if (orch._updating || orch._restarting) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'update_in_progress',
      error: 'An update or restart is already in progress.',
    };
  }
  if (!orch._updateCheckResult?.release) {
    await orch.checkForUpdates({ bypassCache: true });
  }
  const release = orch._updateCheckResult?.release ?? null;
  if (!orch._updateCheckResult?.updateAvailable || !release) {
    return { ok: false, statusCode: 409, reason: 'up_to_date', error: 'Local MCP is already up to date.' };
  }
  const preflight = await runUpdatePreflight({
    packageRoot: orch._packageRoot,
    installMethod: orch._installMethod,
    release,
  });
  if (!preflight.ok) {
    return {
      ok: false,
      statusCode: 409,
      reason: preflight.reason ?? 'preflight_failed',
      error: preflight.message ?? 'Update pre-flight check failed.',
    };
  }
  const lock = await acquireUpdateLock(orch.config.dataDir);
  if (!lock.acquired) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'update_locked',
      error: `Another update is already running (PID ${lock.existingPid ?? 'unknown'}).`,
    };
  }
  orch._updating = true;
  orch._scheduleStateBroadcast();
  orch._log(`[update] Launching detached updater for v${release.version} (auto=${Boolean(opts.auto)})...`);
  setTimeout(() => {
    void (async () => {
      try {
        await orch.stop();
        await orch._spawnUpdateDaemon({
          targetVersion: release.version,
          forceCleanGit: Boolean(preflight.forceCleanGit),
        });
      } catch (err) {
        orch._log(`[update] Failed to launch detached updater: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        // Release only after spawn succeeds or fails (since update-manager.js checks PID liveness
        // with no handoff token yet, the parent releases right before exiting).
        await releaseUpdateLock(orch.config.dataDir).catch(() => {});
        orch._onShutdown();
      }
    })();
  }, 150);
  return {
    ok: true,
    targetVersion: release.version,
    installMethod: orch._installMethod,
  };
}

/**
 * Launches the detached updater worker to pull the latest commit on the current git branch
 * and rebuild project assets (nightly/alpha update).
 *
 * @returns {Promise<{ ok: boolean, statusCode?: number, reason?: string, error?: string, installMethod?: string }>}
 */
/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @returns {Promise<{ ok: boolean, statusCode?: number, reason?: string, error?: string, installMethod?: string }>}
 */
export async function requestNightlyUpdate(orch) {
  if (orch._installMethod !== 'git') {
    return {
      ok: false,
      statusCode: 409,
      reason: 'not_git_install',
      error: 'Nightly commit updates are only supported for git checkout installs.',
    };
  }
  if (orch._updating || orch._restarting) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'update_in_progress',
      error: 'An update or restart is already in progress.',
    };
  }
  const lock = await acquireUpdateLock(orch.config.dataDir);
  if (!lock.acquired) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'update_locked',
      error: `Another update is already running (PID ${lock.existingPid ?? 'unknown'}).`,
    };
  }
  orch._updating = true;
  orch._scheduleStateBroadcast();
  orch._log('[update] Launching detached nightly updater (git pull --ff-only & rebuild)...');
  setTimeout(() => {
    void (async () => {
      try {
        await orch.stop();
        await orch._spawnUpdateDaemon({ nightly: true });
      } catch (err) {
        orch._log(
          `[update] Failed to launch detached nightly updater: ${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        await releaseUpdateLock(orch.config.dataDir).catch(() => {});
        orch._onShutdown();
      }
    })();
  }, 150);
  return {
    ok: true,
    installMethod: orch._installMethod,
  };
}

/**
 * Spawns a single detached, hidden Node.js updater worker (`bin/local-mcp.js update ... --daemon-child`).
 *
 * @param {{ targetVersion?: string, forceCleanGit?: boolean, nightly?: boolean }} [opts]
 * @param {typeof spawn} [spawnFn]
 * @returns {Promise<void>}
 */
/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {{ targetVersion?: string, forceCleanGit?: boolean, nightly?: boolean }} [opts]
 * @param {typeof spawn} [spawnFn]
 * @returns {Promise<void>}
 */
export async function spawnUpdateDaemon(orch, opts = {}, spawnFn = spawn) {
  await mkdir(orch.config.logsDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(orch.config.logsDir, 'update.log');
  const childArgs = buildUpdateDaemonArgs(process.argv.slice(2), CLI_SCRIPT_PATH, opts);
  const outFd = openSync(logFile, 'a', 0o600);
  try {
    const child = spawnFn(process.execPath, childArgs, {
      cwd: orch._packageRoot,
      detached: true,
      shell: false,
      stdio: ['ignore', outFd, outFd],
      windowsHide: true,
    });
    child.unref();
  } finally {
    closeSync(outFd);
  }
}

/**
 * @param {LocalBrowserMcpOrchestrator} orch
 * @param {typeof spawn} [spawnFn]
 * @returns {Promise<void>}
 */
export async function spawnRestartDaemon(orch, spawnFn = spawn) {
  await mkdir(orch.config.logsDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(orch.config.logsDir, 'daemon.log');
  const projectRoot = path.dirname(path.dirname(CLI_SCRIPT_PATH));
  const childArgs = buildRestartDaemonArgs(process.argv.slice(2), CLI_SCRIPT_PATH);
  const outFd = openSync(logFile, 'a', 0o600);
  try {
    const child = spawnFn(process.execPath, childArgs, {
      cwd: projectRoot,
      detached: true,
      shell: false,
      stdio: ['ignore', outFd, outFd],
      windowsHide: true,
    });
    child.unref();
  } finally {
    closeSync(outFd);
  }
}

/**
 * Builds the `node` argv array for the hidden background restart worker (`bin/local-mcp.js restart ... --daemon-child`).
 * Preserves user CLI flags and `--` Playwright passthrough arguments while stripping any prior subcommand or daemon flags.
 *
 * @param {string[]} rawArgv - Typically `process.argv.slice(2)`.
 * @param {string} [cliScriptPath]
 * @returns {string[]}
 */
export function buildRestartDaemonArgs(rawArgv, cliScriptPath = CLI_SCRIPT_PATH) {
  const passthroughIdx = rawArgv.indexOf('--');
  const rawMainArgs = (passthroughIdx === -1 ? rawArgv : rawArgv.slice(0, passthroughIdx)).filter(
    (a) => a !== '--daemon' && a !== '--daemon-child'
  );
  const mainArgs = rawMainArgs.length > 0 && !rawMainArgs[0].startsWith('-') ? rawMainArgs.slice(1) : rawMainArgs;
  const extraArgs = passthroughIdx === -1 ? [] : rawArgv.slice(passthroughIdx);
  return [cliScriptPath, 'restart', ...mainArgs, '--daemon-child', ...extraArgs];
}

/**
 * Builds the `node` argv array for the hidden background updater worker (`bin/local-mcp.js update ... --daemon-child`).
 *
 * @param {string[]} rawArgv
 * @param {string} [cliScriptPath]
 * @param {{ targetVersion?: string, forceCleanGit?: boolean, nightly?: boolean }} [opts]
 * @returns {string[]}
 */
export function buildUpdateDaemonArgs(rawArgv, cliScriptPath = CLI_SCRIPT_PATH, opts = {}) {
  const passthroughIdx = rawArgv.indexOf('--');
  const rawMainArgs = (passthroughIdx === -1 ? rawArgv : rawArgv.slice(0, passthroughIdx)).filter(
    (a) => a !== '--daemon' && a !== '--daemon-child' && a !== '--force-clean' && a !== '--nightly'
  );
  const mainArgs = rawMainArgs.length > 0 && !rawMainArgs[0].startsWith('-') ? rawMainArgs.slice(1) : rawMainArgs;
  const extraArgs = passthroughIdx === -1 ? [] : rawArgv.slice(passthroughIdx);
  const updateFlags = [];
  if (opts.targetVersion) updateFlags.push('--target-version', opts.targetVersion);
  if (opts.forceCleanGit) updateFlags.push('--force-clean');
  if (opts.nightly) updateFlags.push('--nightly');
  return [cliScriptPath, 'update', ...mainArgs, ...updateFlags, '--daemon-child', ...extraArgs];
}
