// @ts-check
import { constants as fsConstants } from 'node:fs';
import { access, chmod, mkdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { getChrome136CdpLaunchHint, validateCdpEndpoint } from '../local-browser/playwright-manager.js';
import { validateBaseUrl } from '../local-connector/connection-store.js';
import { resetDbPool } from '../local-db/drivers/driver-manager.js';
import { diagnoseAndFixRemoteDesktop } from '../local-desktop/remote-desktop-doctor.js';
import { defaultShell } from '../local-terminal/pty-manager.js';
import { getDefaultDataDir } from './runtime-info.js';
import { buildServiceSelfRepairResult, resolvePortConflict } from './self-repair.js';
import { SELF_REPAIR_SERVICE_IDS } from './service-catalog.js';
import { pinnedFetch } from './ssrf-guard.js';

export { SELF_REPAIR_SERVICE_IDS };

/**
 * Human-readable display labels for every self-repairable service.
 * @type {Readonly<Record<string, string>>}
 */
export const SERVICE_LABELS = Object.freeze({
  browser: 'Local Browser',
  folder: 'Local Folder',
  terminal: 'Local Terminal',
  desktop: 'Local Desktop',
  download: 'Local Download',
  connector: 'Local Connector',
  db: 'Local DB',
  automation: 'Local Automation',
  ssh: 'Local SSH',
  agents: 'Local Agents',
});

/** @type {Set<string>} */
const SELF_REPAIR_SERVICE_ID_SET = new Set(SELF_REPAIR_SERVICE_IDS);

/**
 * @typedef {import('./self-repair.js').SelfRepairCheck} SelfRepairCheck
 * @typedef {import('./self-repair.js').PortConflictInfo} PortConflictInfo
 * @typedef {import('./self-repair.js').ServiceSelfRepairResult} ServiceSelfRepairResult
 */

/**
 * @typedef {Object} ServiceSelfRepairOptions
 * @property {boolean} [isLoopback]
 * @property {string} [clientIp]
 * @property {boolean} [forceKillPortConflict]
 * @property {boolean} [switchPort]
 */

/**
 * @typedef {Object} ServiceSelfRepairContext
 * @property {any} [service]
 * @property {any} [browserService]
 * @property {any} [folderService]
 * @property {any} [terminalService]
 * @property {any} [desktopService]
 * @property {any} [downloadService]
 * @property {any} [connectorService]
 * @property {any} [dbService]
 * @property {any} [automationService]
 * @property {any} [sshService]
 * @property {any} [playwright]
 * @property {any} [playwrightManager]
 * @property {number} [playwrightPort]
 * @property {any} [meshcentral]
 * @property {any} [meshcentralManager]
 * @property {any} [meshcentralClient]
 * @property {any} [meshcentralPaths]
 * @property {any} [mdm]
 * @property {any} [mdmManager]
 * @property {any} [mounts]
 * @property {Array<{ name: string, rootPath: string, readOnly?: boolean }>} [mountList]
 * @property {any} [mountWatcher]
 * @property {any} [pty]
 * @property {string} [shell]
 * @property {any} [connectionStore]
 * @property {Array<any>} [connections]
 * @property {any} [hostStore]
 * @property {Array<any>} [hosts]
 * @property {(host: any) => Promise<any>} [testSshHostFn]
 * @property {any} [settings]
 * @property {string} [downloadDir]
 * @property {string} [dataDir]
 * @property {string} [meshcentralBaseDir]
 * @property {number} [dashboardPort]
 * @property {number[]} [excludePids]
 * @property {(nextPort: number) => Promise<void> | void} [onSwitchPort]
 * @property {(nextPort: number) => Promise<void> | void} [onSwitchPlaywrightPort]
 * @property {(nextPort: number) => Promise<void> | void} [onSwitchMeshCentralPort]
 * @property {typeof resolvePortConflict} [resolvePortConflictFn]
 * @property {any} [inspectListenersFn]
 * @property {any} [findNextPortFn]
 * @property {any} [killTreeFn]
 * @property {any} [forceKillPortFn]
 * @property {any} [waitPortFreeFn]
 * @property {any} [isPortOpenFn]
 * @property {(cdpEndpoint: string) => Promise<{ ok: boolean, detail?: string }>} [probeCdpFn]
 * @property {typeof diagnoseAndFixRemoteDesktop} [remoteDesktopDoctorFn]
 * @property {Record<string, unknown>} [doctorOpts]
 * @property {() => Promise<boolean>} [checkNodePtyFn]
 * @property {(shell: string) => Promise<boolean>} [checkShellFn]
 * @property {(stale: Array<{ id: string }>) => Promise<number>} [cleanupSessionsFn]
 * @property {() => number} [now]
 * @property {(id: string) => Promise<unknown>} [testDbConnectionFn]
 * @property {(id: string) => Promise<void>} [resetDbPoolFn]
 * @property {() => Promise<void>} [resetDbPoolsFn]
 * @property {NodeJS.Platform} [platform]
 * @property {typeof access} [accessFn]
 * @property {typeof stat} [statFn]
 * @property {typeof mkdir} [mkdirFn]
 * @property {(filePath: string, mode: number) => Promise<void>} [chmodFn]
 * @property {() => Promise<string | null>} [resolveSpawnHelperFn]
 */

/**
 * Returns true if an error represents an OS permission denial (`EACCES` or `EPERM`).
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isPermissionError(err) {
  const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return code === 'EACCES' || code === 'EPERM' || /\b(?:EACCES|EPERM|permission denied|access is denied)\b/i.test(msg);
}

/**
 * Quotes a POSIX path safely inside single quotes for display in manual commands.
 *
 * @param {string} p
 * @returns {string}
 */
function quotePosixPath(p) {
  return `'${String(p).replace(/'/g, "'\\''")}'`;
}

/**
 * Resolves `node-pty`'s `spawn-helper` path on POSIX platforms (returns `null` if not found).
 *
 * @returns {Promise<string | null>}
 */
async function findDefaultSpawnHelper() {
  try {
    const req = createRequire(import.meta.url);
    const entryPath = req.resolve('node-pty');
    const pkgDir = path.resolve(path.dirname(entryPath), '..');
    const candidates = [
      path.join(pkgDir, 'build', 'Release', 'spawn-helper'),
      path.join(pkgDir, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
    ];
    for (const candidate of candidates) {
      try {
        await access(candidate, fsConstants.F_OK);
        return candidate;
      } catch {
        // continue
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Formats an unknown error cleanly as a short string.
 *
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Normalizes a CDP endpoint URL to a `/json/version` HTTP(S) probe URL using `127.0.0.1` instead of `localhost`.
 * Maps `ws:` -> `http:` and `wss:` -> `https:`.
 *
 * @param {string} rawEndpoint
 * @returns {string}
 */
function buildCdpVersionUrl(rawEndpoint) {
  const trimmed = String(rawEndpoint || 'http://127.0.0.1:9222').trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
  else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
  if (parsed.hostname.toLowerCase() === 'localhost') {
    parsed.hostname = '127.0.0.1';
  }
  const basePath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = basePath.endsWith('/json/version') ? basePath : `${basePath}/json/version`;
  return parsed.toString();
}

/**
 * Ensures a service instance is running, attempting `fullRestart()` on error state or `start()` otherwise.
 *
 * @param {any} service
 * @param {string} id
 * @param {string} label
 * @returns {Promise<SelfRepairCheck>}
 */
async function ensureServiceRunning(service, id, label) {
  const checkId = `${id}_service`;
  const checkLabel = `${label} Service`;

  if (!service) {
    return {
      id: checkId,
      label: checkLabel,
      status: 'warn',
      detail: `${label} service instance is not initialized.`,
    };
  }

  /** @type {any} */
  let status = typeof service.getStatus === 'function' ? service.getStatus() : null;
  if (status?.enabled === false) {
    return {
      id: checkId,
      label: checkLabel,
      status: 'warn',
      detail: `${label} is disabled in settings.`,
    };
  }

  if (status?.state === 'running' || status?.state === 'paused') {
    return {
      id: checkId,
      label: checkLabel,
      status: 'ok',
      detail: `${label} is ${status.state}.`,
    };
  }

  if (id === 'download' && status?.state === 'not_installed') {
    return {
      id: checkId,
      label: checkLabel,
      status: 'warn',
      detail: 'MDM sidecar is not installed; Download service is waiting for setup.',
    };
  }

  const prevState = status?.state ?? 'unknown';
  try {
    if (prevState === 'error' && typeof service.fullRestart === 'function') {
      await service.fullRestart();
    } else if (typeof service.start === 'function') {
      await service.start();
    } else if (typeof service.fullRestart === 'function') {
      await service.fullRestart();
    } else {
      return {
        id: checkId,
        label: checkLabel,
        status: 'warn',
        detail: `${label} is ${prevState} and does not expose a start/restart method.`,
      };
    }

    status = typeof service.getStatus === 'function' ? service.getStatus() : null;
    if (!status || status.state === 'running' || status.state === 'paused') {
      return {
        id: checkId,
        label: checkLabel,
        status: 'fixed',
        detail: `${label} recovered from ${prevState} and is now ${status?.state ?? 'running'}.`,
        actionTaken:
          prevState === 'error' && typeof service.fullRestart === 'function'
            ? `Restarted ${label} service.`
            : `Started ${label} service.`,
      };
    }

    if (id === 'download' && status.state === 'not_installed') {
      return {
        id: checkId,
        label: checkLabel,
        status: 'fixed',
        detail: 'Local Download service started; waiting for MDM sidecar installation.',
        actionTaken: 'Started Local Download service.',
      };
    }

    const lastErr = status.lastError ? ` (${status.lastError})` : '';
    return {
      id: checkId,
      label: checkLabel,
      status: 'failed',
      detail: `${label} remained in state "${status.state}" after recovery attempt${lastErr}.`,
    };
  } catch (err) {
    return {
      id: checkId,
      label: checkLabel,
      status: 'failed',
      detail: `Failed to start/restart ${label}: ${errorMessage(err)}`,
    };
  }
}

/**
 * Matches orphaned Playwright MCP Node processes for port conflict auto-cleanup.
 *
 * @param {{ pid?: number, name: string, commandLine: string }} proc
 * @returns {boolean}
 */
function isOrphanedPlaywrightProcess(proc) {
  return (
    /node/i.test(proc.name) && /(?:@playwright[/\\]mcp|playwright-core.*mcp|playwright-mcp)/i.test(proc.commandLine)
  );
}

/**
 * Deep diagnostics & auto-repair for Local Browser (Playwright port 8931, CDP endpoint, sidecar, service).
 *
 * @param {ServiceSelfRepairContext} ctx
 * @param {ServiceSelfRepairOptions} opts
 * @returns {Promise<ServiceSelfRepairResult>}
 */
async function repairBrowser(ctx, opts) {
  /** @type {SelfRepairCheck[]} */
  const checks = [];
  /** @type {PortConflictInfo | undefined} */
  let portConflict;
  /** @type {string | undefined} */
  let manualCommand;
  /** @type {string[] | undefined} */
  let steps;

  const browserService = ctx.browserService ?? ctx.service ?? null;
  const playwright = ctx.playwright ?? ctx.playwrightManager ?? browserService?._playwright ?? null;
  const pwSnap = typeof playwright?.getSnapshot === 'function' ? playwright.getSnapshot() : null;
  const settings = ctx.settings ?? null;

  const rawPort = pwSnap?.port ?? settings?.playwrightPort ?? ctx.playwrightPort ?? 8931;
  const playwrightPort = Number.isInteger(rawPort) && rawPort > 0 ? rawPort : 8931;
  const excludePids = [
    ...(pwSnap?.pid ? [pwSnap.pid] : []),
    ...(Array.isArray(ctx.excludePids) ? ctx.excludePids : []),
  ].filter((pid) => Number.isInteger(pid) && pid > 0);

  const resolvePortFn = ctx.resolvePortConflictFn ?? resolvePortConflict;
  const portRes = await resolvePortFn({
    serviceId: 'browser',
    port: playwrightPort,
    label: 'Playwright MCP Port',
    matchOrphanFn: isOrphanedPlaywrightProcess,
    excludePids,
    switchPort: Boolean(opts.switchPort),
    forceKillPortConflict: Boolean(opts.forceKillPortConflict),
    onSwitchPort: ctx.onSwitchPlaywrightPort ?? ctx.onSwitchPort,
    ...(ctx.inspectListenersFn ? { inspectListenersFn: ctx.inspectListenersFn } : {}),
    ...(ctx.findNextPortFn ? { findNextPortFn: ctx.findNextPortFn } : {}),
    ...(ctx.killTreeFn ? { killTreeFn: ctx.killTreeFn } : {}),
    ...(ctx.forceKillPortFn ? { forceKillPortFn: ctx.forceKillPortFn } : {}),
    ...(ctx.waitPortFreeFn ? { waitPortFreeFn: ctx.waitPortFreeFn } : {}),
    ...(ctx.isPortOpenFn ? { isPortOpenFn: ctx.isPortOpenFn } : {}),
  });
  checks.push(portRes.check);
  if (portRes.portConflict) portConflict = portRes.portConflict;
  const portBlocked = !portRes.resolved;
  const portSwitched = Boolean(portRes.switchedPort);
  const portAny = /** @type {{ manualCommand?: string, steps?: string[] }} */ (portRes);
  if (portAny.manualCommand) manualCommand = portAny.manualCommand;
  if (Array.isArray(portAny.steps) && portAny.steps.length > 0) steps = portAny.steps;

  const browserMode = pwSnap?.browserMode ?? settings?.browserMode ?? 'profile';
  if (browserMode === 'cdp') {
    const cdpEndpoint = String(pwSnap?.cdpEndpoint ?? settings?.cdpEndpoint ?? 'http://127.0.0.1:9222');
    try {
      const validatedEndpoint = validateCdpEndpoint(cdpEndpoint, {
        allowRemoteCdp: Boolean(settings?.allowRemoteCdp),
      });
      let cdpOk = false;
      let cdpDetail = '';
      if (typeof ctx.probeCdpFn === 'function') {
        const probed = await ctx.probeCdpFn(validatedEndpoint);
        cdpOk = Boolean(probed?.ok);
        cdpDetail = probed?.detail || '';
      } else {
        const probeUrl = buildCdpVersionUrl(validatedEndpoint);
        const res = await pinnedFetch(probeUrl, {
          timeoutMs: 3000,
          maxRedirects: 0,
          maxBytes: 64 * 1024,
          allowPrivate: true,
        });
        cdpOk = res.status >= 200 && res.status < 300;
        cdpDetail = `HTTP ${res.status} from ${probeUrl}`;
      }
      if (cdpOk) {
        checks.push({
          id: 'browser_cdp',
          label: 'CDP Endpoint',
          status: 'ok',
          detail: cdpDetail || `CDP endpoint ${cdpEndpoint} is reachable.`,
        });
      } else {
        const hintCmd = getChrome136CdpLaunchHint(ctx.dataDir);
        manualCommand = hintCmd;
        steps = [
          'Close existing Chrome windows or launch a separate debugging instance using the command above.',
          'Chrome 136+ requires a dedicated --user-data-dir when using --remote-debugging-port.',
          'Re-run Local Browser Self-Repair after Chrome is listening on the CDP port.',
        ];
        checks.push({
          id: 'browser_cdp',
          label: 'CDP Endpoint',
          status: 'action_required',
          detail:
            cdpDetail ||
            `CDP endpoint ${cdpEndpoint} is unreachable. Launch Chrome 136+ with --remote-debugging-port and a dedicated --user-data-dir.`,
        });
      }
    } catch (err) {
      const hintCmd = getChrome136CdpLaunchHint(ctx.dataDir);
      manualCommand = hintCmd;
      steps = [
        'Launch Chrome 136+ with --remote-debugging-port=9222 and a dedicated --user-data-dir.',
        'Re-run Local Browser Self-Repair once Chrome is running.',
      ];
      checks.push({
        id: 'browser_cdp',
        label: 'CDP Endpoint',
        status: 'action_required',
        detail: `CDP endpoint ${cdpEndpoint} is unreachable (${errorMessage(err)}). Chrome 136+ requires --remote-debugging-port with a dedicated --user-data-dir.`,
      });
    }
  }

  if (playwright && typeof playwright.restart === 'function') {
    if (portBlocked) {
      checks.push({
        id: 'playwright_sidecar',
        label: 'Playwright Sidecar',
        status: 'warn',
        detail: `Skipped Playwright restart until port ${playwrightPort} conflict is resolved.`,
      });
    } else if (pwSnap?.status === 'running' && !portSwitched && portRes.check.status === 'ok') {
      checks.push({
        id: 'playwright_sidecar',
        label: 'Playwright Sidecar',
        status: 'ok',
        detail: `Playwright MCP sidecar is running on port ${playwrightPort}.`,
      });
    } else {
      try {
        await playwright.restart();
        const afterSnap = typeof playwright.getSnapshot === 'function' ? playwright.getSnapshot() : null;
        if (!afterSnap || afterSnap.status === 'running') {
          checks.push({
            id: 'playwright_sidecar',
            label: 'Playwright Sidecar',
            status: 'fixed',
            detail: `Playwright MCP sidecar restarted cleanly on port ${afterSnap?.port ?? portRes.switchedPort ?? playwrightPort}.`,
            actionTaken: 'Restarted Playwright MCP sidecar.',
          });
        } else {
          checks.push({
            id: 'playwright_sidecar',
            label: 'Playwright Sidecar',
            status: 'failed',
            detail: `Playwright MCP sidecar status is "${afterSnap.status}" after restart${afterSnap.lastError ? ` (${afterSnap.lastError})` : ''}.`,
          });
        }
      } catch (err) {
        checks.push({
          id: 'playwright_sidecar',
          label: 'Playwright Sidecar',
          status: 'failed',
          detail: `Failed to restart Playwright MCP sidecar: ${errorMessage(err)}`,
        });
      }
    }
  } else {
    checks.push({
      id: 'playwright_sidecar',
      label: 'Playwright Sidecar',
      status: 'warn',
      detail: 'Playwright manager is not attached.',
    });
  }

  if (portBlocked) {
    checks.push({
      id: 'browser_service',
      label: 'Local Browser Service',
      status: 'warn',
      detail: `Skipped service restart until port ${playwrightPort} conflict is resolved.`,
    });
  } else {
    checks.push(await ensureServiceRunning(browserService, 'browser', SERVICE_LABELS.browser));
  }

  return buildServiceSelfRepairResult('browser', SERVICE_LABELS.browser, checks, {
    ...(portConflict ? { portConflict } : {}),
    ...(manualCommand ? { manualCommand } : {}),
    ...(steps ? { steps } : {}),
  });
}

/**
 * Deep diagnostics & auto-repair for Local Desktop (service + remote-desktop-doctor).
 *
 * @param {ServiceSelfRepairContext} ctx
 * @param {ServiceSelfRepairOptions} opts
 * @returns {Promise<ServiceSelfRepairResult>}
 */
async function repairDesktop(ctx, opts) {
  const desktopService = ctx.desktopService ?? ctx.service ?? null;
  const serviceCheck = await ensureServiceRunning(desktopService, 'desktop', SERVICE_LABELS.desktop);

  const doctorFn = ctx.remoteDesktopDoctorFn ?? diagnoseAndFixRemoteDesktop;
  const doctorResult = await doctorFn({
    isLoopback: opts.isLoopback !== false,
    forceKillPortConflict: Boolean(opts.forceKillPortConflict),
    switchPort: Boolean(opts.switchPort),
    onSwitchPort: ctx.onSwitchMeshCentralPort ?? ctx.onSwitchPort,
    settings: ctx.settings,
    manager: ctx.meshcentralManager ?? ctx.meshcentral ?? desktopService?._meshcentral,
    client: ctx.meshcentralClient,
    paths: ctx.meshcentralPaths,
    ...(ctx.meshcentralBaseDir ? { baseDir: ctx.meshcentralBaseDir } : {}),
    ...(typeof ctx.dashboardPort === 'number' ? { dashboardPort: ctx.dashboardPort } : {}),
    ...(ctx.doctorOpts ?? {}),
  });

  const mergedChecks = [serviceCheck, ...(Array.isArray(doctorResult?.checks) ? doctorResult.checks : [])];
  return buildServiceSelfRepairResult('desktop', SERVICE_LABELS.desktop, mergedChecks, {
    ...(doctorResult?.statusCode && doctorResult.statusCode >= 400 ? { statusCode: doctorResult.statusCode } : {}),
    ...(doctorResult?.portConflict ? { portConflict: doctorResult.portConflict } : {}),
    ...(doctorResult?.manualCommand ? { manualCommand: doctorResult.manualCommand } : {}),
    ...(doctorResult?.steps ? { steps: doctorResult.steps } : {}),
  });
}

/**
 * Deep diagnostics & auto-repair for Local Download (download dir, MDM sidecar, service).
 *
 * @param {ServiceSelfRepairContext} ctx
 * @returns {Promise<ServiceSelfRepairResult>}
 */
async function repairDownload(ctx) {
  /** @type {SelfRepairCheck[]} */
  const checks = [];
  /** @type {string | undefined} */
  let manualCommand;
  /** @type {string[] | undefined} */
  let steps;
  const platform = ctx.platform ?? process.platform;
  const accessFn = ctx.accessFn ?? access;
  const mkdirFn = ctx.mkdirFn ?? mkdir;
  const downloadService = ctx.downloadService ?? ctx.service ?? null;
  const mdmManager = ctx.mdmManager ?? ctx.mdm ?? downloadService?._mdm ?? null;
  const mdmSnap = typeof mdmManager?.getSnapshot === 'function' ? mdmManager.getSnapshot() : null;

  const downloadDir =
    ctx.downloadDir ||
    mdmSnap?.downloadDir ||
    ctx.settings?.defaultDownloadDir ||
    ctx.settings?.download?.defaultDownloadDir ||
    path.join(os.homedir(), 'Downloads');

  try {
    await accessFn(downloadDir, fsConstants.R_OK | fsConstants.W_OK);
    checks.push({
      id: 'download_dir',
      label: 'Download Directory',
      status: 'ok',
      detail: `Download directory is accessible and writable: ${downloadDir}`,
    });
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === 'ENOENT') {
      try {
        await mkdirFn(downloadDir, { recursive: true });
        await accessFn(downloadDir, fsConstants.R_OK | fsConstants.W_OK);
        checks.push({
          id: 'download_dir',
          label: 'Download Directory',
          status: 'fixed',
          detail: `Created missing download directory: ${downloadDir}`,
          actionTaken: 'Created download directory.',
        });
      } catch (mkdirErr) {
        if (isPermissionError(mkdirErr)) {
          manualCommand =
            platform === 'win32'
              ? undefined
              : `sudo chown -R "$(id -un):$(id -gn)" ${quotePosixPath(path.dirname(downloadDir))}`;
          steps = [
            'Choose a user-writable download directory in Local Download settings (recommended).',
            platform === 'win32'
              ? 'Or grant your Windows user Write permission to the parent folder in Properties > Security.'
              : 'If you own this folder, restore ownership with the command above and retry.',
          ];
          checks.push({
            id: 'download_dir',
            label: 'Download Directory',
            status: 'action_required',
            detail: `Permission denied creating download directory "${downloadDir}": ${errorMessage(mkdirErr)}`,
          });
        } else {
          checks.push({
            id: 'download_dir',
            label: 'Download Directory',
            status: 'failed',
            detail: `Failed to create writable download directory "${downloadDir}": ${errorMessage(mkdirErr)}`,
          });
        }
      }
    } else if (isPermissionError(err)) {
      manualCommand =
        platform === 'win32' ? undefined : `sudo chown -R "$(id -un):$(id -gn)" ${quotePosixPath(downloadDir)}`;
      steps = [
        'Choose a user-writable download directory in Local Download settings (recommended).',
        platform === 'win32'
          ? 'Or grant your Windows user Modify permission to the download directory in Properties > Security.'
          : 'If you own this directory, restore ownership with the command above and retry.',
      ];
      checks.push({
        id: 'download_dir',
        label: 'Download Directory',
        status: 'action_required',
        detail: `Download directory "${downloadDir}" is not writable due to permissions (${errorMessage(err)}).`,
      });
    } else {
      checks.push({
        id: 'download_dir',
        label: 'Download Directory',
        status: 'failed',
        detail: `Download directory "${downloadDir}" is not accessible/writable: ${errorMessage(err)}`,
      });
    }
  }

  if (!mdmManager) {
    checks.push({
      id: 'mdm_sidecar',
      label: 'MDM Sidecar',
      status: 'warn',
      detail: 'MDM manager is not attached.',
    });
  } else if (mdmSnap && !mdmSnap.installed) {
    checks.push({
      id: 'mdm_sidecar',
      label: 'MDM Sidecar',
      status: 'warn',
      detail: 'MDM sidecar binary is not installed.',
    });
  } else if (mdmSnap && mdmSnap.enabled === false) {
    checks.push({
      id: 'mdm_sidecar',
      label: 'MDM Sidecar',
      status: 'warn',
      detail: 'MDM sidecar is disabled in settings.',
    });
  } else if (mdmSnap && mdmSnap.state === 'running') {
    checks.push({
      id: 'mdm_sidecar',
      label: 'MDM Sidecar',
      status: 'ok',
      detail: `MDM sidecar is running${mdmSnap.version ? ` (v${mdmSnap.version})` : ''}.`,
    });
  } else {
    try {
      if (typeof mdmManager.restart === 'function') {
        await mdmManager.restart();
      } else if (typeof mdmManager.start === 'function') {
        await mdmManager.start();
      }
      const afterSnap = typeof mdmManager.getSnapshot === 'function' ? mdmManager.getSnapshot() : null;
      if (!afterSnap || afterSnap.state === 'running') {
        checks.push({
          id: 'mdm_sidecar',
          label: 'MDM Sidecar',
          status: 'fixed',
          detail: `MDM sidecar recovered and is now running${afterSnap?.version ? ` (v${afterSnap.version})` : ''}.`,
          actionTaken: 'Stopped stale MDM process and restarted sidecar.',
        });
      } else {
        checks.push({
          id: 'mdm_sidecar',
          label: 'MDM Sidecar',
          status: 'failed',
          detail: `MDM sidecar state is "${afterSnap.state}" after restart${afterSnap.lastError ? ` (${afterSnap.lastError})` : ''}.`,
        });
      }
    } catch (err) {
      checks.push({
        id: 'mdm_sidecar',
        label: 'MDM Sidecar',
        status: 'failed',
        detail: `Failed to restart MDM sidecar: ${errorMessage(err)}`,
      });
    }
  }

  checks.push(await ensureServiceRunning(downloadService, 'download', SERVICE_LABELS.download));
  return buildServiceSelfRepairResult('download', SERVICE_LABELS.download, checks, {
    ...(manualCommand ? { manualCommand } : {}),
    ...(steps ? { steps } : {}),
  });
}

/**
 * Deep diagnostics & auto-repair for Local Folder (mounts, `@parcel/watcher` health, service).
 *
 * @param {ServiceSelfRepairContext} ctx
 * @returns {Promise<ServiceSelfRepairResult>}
 */
async function repairFolder(ctx) {
  /** @type {SelfRepairCheck[]} */
  const checks = [];
  /** @type {string[] | undefined} */
  let steps;
  const platform = ctx.platform ?? process.platform;
  const statFn = ctx.statFn ?? stat;
  const accessFn = ctx.accessFn ?? access;
  const folderService = ctx.folderService ?? ctx.service ?? null;
  const mounts = ctx.mounts ?? folderService?.mounts ?? null;
  const mountWatcher = ctx.mountWatcher ?? folderService?.mountWatcher ?? null;

  /** @type {Array<{ name: string, rootPath: string }>} */
  const mountList =
    typeof mounts?.listMounts === 'function' ? mounts.listMounts() : Array.isArray(ctx.mountList) ? ctx.mountList : [];

  let accessibleCount = 0;
  /** @type {string[]} */
  const badMounts = [];
  /** @type {string[]} */
  const permMounts = [];

  for (const mount of mountList) {
    try {
      const st = await statFn(mount.rootPath);
      if (!st.isDirectory()) {
        badMounts.push(`${mount.name} (${mount.rootPath}: not a directory)`);
        continue;
      }
      await accessFn(mount.rootPath, fsConstants.R_OK);
      accessibleCount += 1;
    } catch (err) {
      if (isPermissionError(err)) {
        permMounts.push(`${mount.name} (${mount.rootPath}: ${errorMessage(err)})`);
      } else {
        badMounts.push(`${mount.name} (${mount.rootPath}: ${errorMessage(err)})`);
      }
    }
  }

  if (mountList.length === 0) {
    checks.push({
      id: 'folder_mounts',
      label: 'Configured Mounts',
      status: 'ok',
      detail: 'No folder mounts configured.',
    });
  } else if (permMounts.length > 0) {
    const tccHint =
      platform === 'darwin'
        ? ' On macOS, grant Full Disk Access to the terminal/Node process in System Settings > Privacy & Security (sudo does NOT bypass TCC).'
        : ' Adjust directory ACL/permissions or remove the mount in Local Folder settings.';
    steps =
      platform === 'darwin'
        ? [
            'Open System Settings > Privacy & Security > Full Disk Access.',
            'Grant access to your terminal/Node runtime (sudo does not bypass macOS TCC).',
            'Re-run Local Folder Self-Repair.',
          ]
        : [
            platform === 'win32'
              ? 'Grant your user Read permission on the mounted folder in Properties > Security.'
              : 'Adjust POSIX permissions/ACLs on the mounted directory for your user.',
            'Or remove the inaccessible mount from Local Folder settings.',
          ];
    const extraBad = badMounts.length > 0 ? ` Other inaccessible: ${badMounts.join('; ')}.` : '';
    checks.push({
      id: 'folder_mounts',
      label: 'Configured Mounts',
      status: 'action_required',
      detail: `${permMounts.length} mount(s) denied access: ${permMounts.join('; ')}.${tccHint}${extraBad}`,
    });
  } else if (badMounts.length === 0) {
    checks.push({
      id: 'folder_mounts',
      label: 'Configured Mounts',
      status: 'ok',
      detail: `All ${accessibleCount} configured mount(s) exist and are readable.`,
    });
  } else {
    checks.push({
      id: 'folder_mounts',
      label: 'Configured Mounts',
      status: 'warn',
      detail: `${badMounts.length} of ${mountList.length} mount(s) missing or inaccessible: ${badMounts.join('; ')}`,
    });
  }

  if (!mountWatcher) {
    checks.push({
      id: 'folder_watcher',
      label: 'Mount Watcher',
      status: 'warn',
      detail: 'Mount watcher manager is not attached.',
    });
  } else {
    const wStatus = typeof mountWatcher.getStatus === 'function' ? mountWatcher.getStatus() : null;
    const hasWatcherError = Boolean(
      wStatus?.lastError || wStatus?.error || wStatus?.state === 'error' || wStatus?.state === 'stopped'
    );
    const watcherInactive =
      accessibleCount > 0 &&
      (wStatus?.backend === 'inactive' ||
        (typeof wStatus?.watchedMounts === 'number' && wStatus.watchedMounts < accessibleCount));

    if (!hasWatcherError && !watcherInactive) {
      checks.push({
        id: 'folder_watcher',
        label: 'Mount Watcher',
        status: 'ok',
        detail: `Mount watcher is healthy (backend: ${wStatus?.backend ?? 'unknown'}, watched: ${wStatus?.watchedMounts ?? accessibleCount}).`,
      });
    } else if (typeof mountWatcher.syncMounts === 'function' || typeof mountWatcher.restart === 'function') {
      try {
        if (typeof mountWatcher.syncMounts === 'function') {
          await mountWatcher.syncMounts({ restart: true });
        } else {
          await mountWatcher.restart();
        }
        const afterStatus = typeof mountWatcher.getStatus === 'function' ? mountWatcher.getStatus() : null;
        const stillBad =
          Boolean(afterStatus?.lastError || afterStatus?.error || afterStatus?.state === 'error') ||
          (accessibleCount > 0 && afterStatus?.backend === 'inactive');
        if (!stillBad) {
          checks.push({
            id: 'folder_watcher',
            label: 'Mount Watcher',
            status: 'fixed',
            detail: `Restarted mount watcher (backend: ${afterStatus?.backend ?? 'unknown'}, watched: ${afterStatus?.watchedMounts ?? accessibleCount}).`,
            actionTaken: 'Restarted mount watchers.',
          });
        } else {
          checks.push({
            id: 'folder_watcher',
            label: 'Mount Watcher',
            status: 'warn',
            detail: `Mount watcher remained degraded after restart (backend: ${afterStatus?.backend ?? 'unknown'}).`,
          });
        }
      } catch (err) {
        checks.push({
          id: 'folder_watcher',
          label: 'Mount Watcher',
          status: 'failed',
          detail: `Failed to restart mount watcher: ${errorMessage(err)}`,
        });
      }
    } else {
      checks.push({
        id: 'folder_watcher',
        label: 'Mount Watcher',
        status: 'warn',
        detail: 'Mount watcher is degraded and does not expose a restart method.',
      });
    }
  }

  checks.push(await ensureServiceRunning(folderService, 'folder', SERVICE_LABELS.folder));
  return buildServiceSelfRepairResult('folder', SERVICE_LABELS.folder, checks, {
    ...(steps ? { steps } : {}),
  });
}

/**
 * Deep diagnostics & auto-repair for Local Terminal (`node-pty` / shell, stale sessions, service).
 *
 * @param {ServiceSelfRepairContext} ctx
 * @returns {Promise<ServiceSelfRepairResult>}
 */
async function repairTerminal(ctx) {
  /** @type {SelfRepairCheck[]} */
  const checks = [];
  /** @type {string | undefined} */
  let manualCommand;
  /** @type {string[] | undefined} */
  let steps;
  const platform = ctx.platform ?? process.platform;
  const accessFn = ctx.accessFn ?? access;
  const chmodFn = ctx.chmodFn ?? chmod;
  const terminalService = ctx.terminalService ?? ctx.service ?? null;
  const pty = ctx.pty ?? terminalService?.pty ?? null;

  const shell = String(ctx.shell || defaultShell());
  let shellOk = true;
  try {
    if (typeof ctx.checkShellFn === 'function') {
      shellOk = Boolean(await ctx.checkShellFn(shell));
    } else if (path.isAbsolute(shell)) {
      await accessFn(shell, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
      shellOk = true;
    }
  } catch {
    shellOk = false;
  }

  /** @type {boolean} */
  let nodePtyAvailable;
  try {
    if (typeof ctx.checkNodePtyFn === 'function') {
      nodePtyAvailable = Boolean(await ctx.checkNodePtyFn());
    } else {
      const modName = 'node-pty';
      await import(modName);
      nodePtyAvailable = true;
    }
  } catch {
    nodePtyAvailable = false;
  }

  if (!shellOk) {
    checks.push({
      id: 'terminal_runtime',
      label: 'Shell & node-pty',
      status: 'failed',
      detail: `Configured shell "${shell}" was not found or is not executable.`,
    });
  } else if (nodePtyAvailable) {
    if (platform !== 'win32') {
      const helperPath = await (ctx.resolveSpawnHelperFn ?? findDefaultSpawnHelper)();
      if (helperPath) {
        try {
          await accessFn(helperPath, fsConstants.X_OK);
          checks.push({
            id: 'terminal_runtime',
            label: 'Shell & node-pty',
            status: 'ok',
            detail: `node-pty is available and shell "${shell}" is ready.`,
          });
        } catch {
          try {
            await chmodFn(helperPath, 0o755);
            checks.push({
              id: 'terminal_runtime',
              label: 'Shell & node-pty',
              status: 'fixed',
              detail: `Restored execute bit on node-pty spawn-helper (${helperPath}).`,
              actionTaken: 'Ran chmod 0755 on spawn-helper.',
            });
          } catch (chmodErr) {
            if (isPermissionError(chmodErr)) {
              manualCommand = `sudo chmod 755 ${quotePosixPath(helperPath)}`;
              steps = [
                'Restore execute permission on node-pty spawn-helper using the command above.',
                'Re-run Local Terminal Self-Repair.',
              ];
              checks.push({
                id: 'terminal_runtime',
                label: 'Shell & node-pty',
                status: 'action_required',
                detail: `node-pty spawn-helper is missing execute permission and cannot be chmod'd without elevation: ${helperPath}`,
              });
            } else {
              checks.push({
                id: 'terminal_runtime',
                label: 'Shell & node-pty',
                status: 'warn',
                detail: `Could not fix node-pty spawn-helper permission (${errorMessage(chmodErr)}).`,
              });
            }
          }
        }
      } else {
        checks.push({
          id: 'terminal_runtime',
          label: 'Shell & node-pty',
          status: 'ok',
          detail: `node-pty is available and shell "${shell}" is ready.`,
        });
      }
    } else {
      checks.push({
        id: 'terminal_runtime',
        label: 'Shell & node-pty',
        status: 'ok',
        detail: `node-pty is available and shell "${shell}" is ready.`,
      });
    }
  } else {
    checks.push({
      id: 'terminal_runtime',
      label: 'Shell & node-pty',
      status: 'warn',
      detail: `node-pty is unavailable; falling back to pipe spawn with shell "${shell}".`,
    });
  }

  if (!pty || typeof pty.listSessions !== 'function') {
    checks.push({
      id: 'terminal_sessions',
      label: 'Terminal Sessions',
      status: 'warn',
      detail: 'PTY manager is not attached.',
    });
  } else {
    const sessions = /** @type {Array<{ id: string, alive?: boolean, state?: string }>} */ (pty.listSessions() ?? []);
    const stale = sessions.filter((s) => s.alive === false || s.state === 'exited');
    if (stale.length === 0) {
      checks.push({
        id: 'terminal_sessions',
        label: 'Terminal Sessions',
        status: 'ok',
        detail: `No stale terminal sessions found (${sessions.length} active).`,
      });
    } else {
      let cleaned = 0;
      try {
        if (typeof ctx.cleanupSessionsFn === 'function') {
          cleaned = await ctx.cleanupSessionsFn(stale);
        } else if (typeof pty.cleanupStaleSessions === 'function') {
          const raw = await pty.cleanupStaleSessions();
          cleaned = typeof raw === 'number' && Number.isFinite(raw) ? raw : stale.length;
        } else if (typeof pty.pruneExitedSessions === 'function') {
          const raw = await pty.pruneExitedSessions();
          cleaned = typeof raw === 'number' && Number.isFinite(raw) ? raw : stale.length;
        } else if (typeof pty.killSession === 'function') {
          for (const s of stale) {
            const removed = await pty.killSession(s.id);
            if (removed !== false) cleaned += 1;
          }
        }
        if (cleaned > 0) {
          checks.push({
            id: 'terminal_sessions',
            label: 'Terminal Sessions',
            status: 'fixed',
            detail: `Cleaned up ${cleaned} stale/exited terminal session(s).`,
            actionTaken: `Removed ${cleaned} stale session(s).`,
          });
        } else {
          checks.push({
            id: 'terminal_sessions',
            label: 'Terminal Sessions',
            status: 'warn',
            detail: `Found ${stale.length} stale terminal session(s), but no cleanup helper removed them.`,
          });
        }
      } catch (err) {
        checks.push({
          id: 'terminal_sessions',
          label: 'Terminal Sessions',
          status: 'warn',
          detail: `Failed to clean up stale terminal sessions: ${errorMessage(err)}`,
        });
      }
    }
  }

  checks.push(await ensureServiceRunning(terminalService, 'terminal', SERVICE_LABELS.terminal));
  return buildServiceSelfRepairResult('terminal', SERVICE_LABELS.terminal, checks, {
    ...(manualCommand ? { manualCommand } : {}),
    ...(steps ? { steps } : {}),
  });
}

/**
 * Deep diagnostics & auto-repair for Local Connector (connection URLs, OAuth token health, service).
 * Does NOT mutate stored credentials.
 *
 * @param {ServiceSelfRepairContext} ctx
 * @returns {Promise<ServiceSelfRepairResult>}
 */
async function repairConnector(ctx) {
  /** @type {SelfRepairCheck[]} */
  const checks = [];
  const platform = ctx.platform ?? process.platform;
  const connectorService = ctx.connectorService ?? ctx.service ?? null;
  const store =
    ctx.connectionStore ??
    (typeof connectorService?.getConnectionStore === 'function' ? connectorService.getConnectionStore() : null);
  const nowMs = typeof ctx.now === 'function' ? ctx.now() : Date.now();

  /** @type {Array<any> | null} */
  let connections;
  try {
    connections =
      typeof store?.listPublic === 'function'
        ? store.listPublic()
        : Array.isArray(ctx.connections)
          ? ctx.connections
          : null;
  } catch (err) {
    if (isPermissionError(err)) {
      const targetDir = ctx.dataDir || getDefaultDataDir();
      const manualCommand =
        platform === 'win32' ? undefined : `sudo chown -R "$(id -un):$(id -gn)" ${quotePosixPath(targetDir)}`;
      const steps = [
        'Restore ownership of the Local MCP data directory to the current user (do not run Local MCP as root).',
        'Re-run Local Connector Self-Repair.',
      ];
      checks.push({
        id: 'connector_connections',
        label: 'Connector Connections',
        status: 'action_required',
        detail: `Permission denied reading connector store: ${errorMessage(err)}`,
      });
      checks.push(await ensureServiceRunning(connectorService, 'connector', SERVICE_LABELS.connector));
      return buildServiceSelfRepairResult('connector', SERVICE_LABELS.connector, checks, {
        ...(manualCommand ? { manualCommand } : {}),
        ...(steps ? { steps } : {}),
      });
    }
    throw err;
  }

  if (!connections) {
    checks.push({
      id: 'connector_connections',
      label: 'Connector Connections',
      status: 'warn',
      detail: 'Connector connection store is not attached.',
    });
  } else if (connections.length === 0) {
    checks.push({
      id: 'connector_connections',
      label: 'Connector Connections',
      status: 'ok',
      detail: 'No connector connections configured.',
    });
  } else {
    /** @type {string[]} */
    const invalidUrls = [];
    /** @type {string[]} */
    const oauthIssues = [];
    /** @type {string[]} */
    const oauthWarnings = [];
    /** @type {string[]} */
    const failingHealth = [];
    let oauthCount = 0;

    for (const conn of connections) {
      if (conn?.enabled === false) continue;
      const connLabel = conn?.name || conn?.id || 'unknown';
      try {
        validateBaseUrl(conn?.baseUrl ?? '', conn?.kind === 'webhook');
      } catch (err) {
        invalidUrls.push(`${connLabel}: ${errorMessage(err)}`);
      }

      if (conn?.auth?.type === 'oauth2') {
        oauthCount += 1;
        if (conn.oauthConnected === false) {
          oauthIssues.push(`${connLabel}: OAuth not connected or revoked (re-authorize required)`);
        } else if (typeof conn.expiresAt === 'number' && conn.expiresAt <= nowMs) {
          const hasRefresh = Boolean(conn.secretsConfigured?.refreshToken || conn.hasRefreshToken);
          if (hasRefresh) {
            oauthWarnings.push(`${connLabel}: OAuth access token expired (will auto-refresh on next use)`);
          } else {
            oauthIssues.push(`${connLabel}: OAuth access token expired`);
          }
        }
      }

      if (conn?.health?.lastTestOk === false) {
        failingHealth.push(`${connLabel}: ${conn.health.lastError || 'last health check failed'}`);
      }
    }

    if (invalidUrls.length === 0) {
      checks.push({
        id: 'connector_config',
        label: 'Connection Base URLs',
        status: 'ok',
        detail: `Validated ${connections.length} configured connection(s).`,
      });
    } else {
      checks.push({
        id: 'connector_config',
        label: 'Connection Base URLs',
        status: 'action_required',
        detail: `Invalid base URL(s): ${invalidUrls.join('; ')}`,
      });
    }

    if (oauthCount > 0) {
      if (oauthIssues.length > 0) {
        checks.push({
          id: 'connector_oauth',
          label: 'OAuth Token Health',
          status: 'action_required',
          detail: [...oauthIssues, ...oauthWarnings].join('; '),
        });
      } else if (oauthWarnings.length > 0) {
        checks.push({
          id: 'connector_oauth',
          label: 'OAuth Token Health',
          status: 'warn',
          detail: oauthWarnings.join('; '),
        });
      } else {
        checks.push({
          id: 'connector_oauth',
          label: 'OAuth Token Health',
          status: 'ok',
          detail: `All ${oauthCount} enabled OAuth connection(s) appear valid.`,
        });
      }
    }

    if (failingHealth.length > 0) {
      checks.push({
        id: 'connector_health',
        label: 'Last Connection Tests',
        status: 'warn',
        detail: `Recent failing connection(s): ${failingHealth.join('; ')}`,
      });
    }
  }

  checks.push(await ensureServiceRunning(connectorService, 'connector', SERVICE_LABELS.connector));
  return buildServiceSelfRepairResult('connector', SERVICE_LABELS.connector, checks);
}

/**
 * Deep diagnostics & auto-repair for Local DB (connection pings, pool reset + retry, service).
 *
 * @param {ServiceSelfRepairContext} ctx
 * @returns {Promise<ServiceSelfRepairResult>}
 */
/**
 * Self-repair routine for `Local Automation`.
 *
 * @param {ServiceSelfRepairContext} ctx
 * @returns {Promise<ServiceSelfRepairResult>}
 */
async function repairAutomation(ctx) {
  /** @type {SelfRepairCheck[]} */
  const checks = [];
  const autoService = ctx.automationService ?? ctx.service ?? null;
  if (!autoService) {
    checks.push({
      id: 'automation_registered',
      label: 'Service Registration',
      status: 'failed',
      detail: 'Local Automation service is not registered in the orchestrator.',
    });
    return buildServiceSelfRepairResult('automation', SERVICE_LABELS.automation, checks);
  }
  const store = /** @type {any} */ (autoService).getWorkflowStore?.();
  if (store) {
    store.load();
    const count = store.list().length;
    checks.push({
      id: 'automation_workflows',
      label: 'Workflow Store',
      status: 'ok',
      detail: `Loaded ${count} saved workflow definition(s).`,
    });
  }
  if (typeof (/** @type {any} */ (autoService).syncWorkflows) === 'function') {
    /** @type {any} */ (autoService).syncWorkflows();
    checks.push({
      id: 'automation_scheduler',
      label: 'Macro & Cron Sync',
      status: 'fixed',
      detail: 'Re-synchronized macro tools and cron schedules.',
    });
  }
  checks.push(await ensureServiceRunning(autoService, 'automation', SERVICE_LABELS.automation));
  return buildServiceSelfRepairResult('automation', SERVICE_LABELS.automation, checks);
}

/** @param {ServiceSelfRepairContext} ctx */
async function repairDb(ctx) {
  /** @type {SelfRepairCheck[]} */
  const checks = [];
  const dbService = ctx.dbService ?? ctx.service ?? null;
  const store =
    ctx.connectionStore ??
    (typeof dbService?.getConnectionStore === 'function' ? dbService.getConnectionStore() : null);

  /** @type {Array<any>} */
  const allConnections =
    typeof store?.listPublic === 'function'
      ? store.listPublic()
      : Array.isArray(ctx.connections)
        ? ctx.connections
        : [];
  const enabledConnections = allConnections.filter((c) => c && c.enabled !== false);

  const testFn =
    typeof ctx.testDbConnectionFn === 'function'
      ? ctx.testDbConnectionFn
      : typeof dbService?.testConnection === 'function'
        ? (/** @type {string} */ id) => dbService.testConnection(id)
        : null;

  const resetPoolFn =
    typeof ctx.resetDbPoolFn === 'function'
      ? ctx.resetDbPoolFn
      : typeof dbService?.resetPool === 'function'
        ? (/** @type {string} */ id) => dbService.resetPool(id)
        : typeof ctx.resetDbPoolsFn === 'function'
          ? null
          : resetDbPool;

  const resetPoolsFn =
    typeof ctx.resetDbPoolsFn === 'function'
      ? ctx.resetDbPoolsFn
      : typeof dbService?.resetPools === 'function'
        ? () => dbService.resetPools()
        : null;

  if (enabledConnections.length === 0) {
    checks.push({
      id: 'db_connections',
      label: 'Database Connections',
      status: 'ok',
      detail: 'No enabled database connections configured.',
    });
  } else if (!testFn) {
    checks.push({
      id: 'db_connections',
      label: 'Database Connections',
      status: 'warn',
      detail: `${enabledConnections.length} enabled connection(s) found, but connection tester is unavailable.`,
    });
  } else {
    const settled = await Promise.allSettled(
      enabledConnections.map(async (conn) => {
        const connId = String(conn.id);
        const connLabel = conn.name || connId;
        try {
          await testFn(connId);
          return /** @type {SelfRepairCheck} */ ({
            id: `db_conn:${connId}`,
            label: `DB Connection: ${connLabel}`,
            status: 'ok',
            detail: `Connection "${connLabel}" (${conn.driver || 'db'}) responded to ping.`,
          });
        } catch (firstErr) {
          if (conn.driver === 'sqlite') {
            if (isPermissionError(firstErr)) {
              return /** @type {SelfRepairCheck} */ ({
                id: `db_conn:${connId}`,
                label: `DB Connection: ${connLabel}`,
                status: 'action_required',
                detail: `SQLite connection "${connLabel}" hit a permission error (${errorMessage(firstErr)}). Ensure the .db file is readable (and parent directory has write/+x access for WAL -shm/-wal files).`,
              });
            }
            return /** @type {SelfRepairCheck} */ ({
              id: `db_conn:${connId}`,
              label: `DB Connection: ${connLabel}`,
              status: 'failed',
              detail: `SQLite connection "${connLabel}" failed ping: ${errorMessage(firstErr)}`,
            });
          }
          try {
            if (resetPoolFn) {
              await resetPoolFn(connId);
            } else if (resetPoolsFn) {
              await resetPoolsFn();
            }
            await testFn(connId);
            return /** @type {SelfRepairCheck} */ ({
              id: `db_conn:${connId}`,
              label: `DB Connection: ${connLabel}`,
              status: 'fixed',
              detail: `Connection "${connLabel}" recovered after resetting pool (initial error: ${errorMessage(firstErr)}).`,
              actionTaken: 'Reset stale connection pool and re-tested.',
            });
          } catch (retryErr) {
            return /** @type {SelfRepairCheck} */ ({
              id: `db_conn:${connId}`,
              label: `DB Connection: ${connLabel}`,
              status: 'failed',
              detail: `Connection "${connLabel}" failed ping after pool reset: ${errorMessage(retryErr)}`,
            });
          }
        }
      })
    );
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        checks.push(outcome.value);
      } else {
        checks.push({
          id: 'db_conn:unknown',
          label: 'DB Connection',
          status: 'failed',
          detail: `Unexpected DB check error: ${errorMessage(outcome.reason)}`,
        });
      }
    }
  }

  checks.push(await ensureServiceRunning(dbService, 'db', SERVICE_LABELS.db));
  return buildServiceSelfRepairResult('db', SERVICE_LABELS.db, checks);
}

/**
 * Deep diagnostics & safe checks for Local SSH (host store readability, pinned host keys, optional connectivity probes, service).
 *
 * @param {ServiceSelfRepairContext} ctx
 */
async function repairSsh(ctx) {
  /** @type {SelfRepairCheck[]} */
  const checks = [];
  const sshService = ctx.sshService ?? ctx.service ?? null;
  const hostStore = ctx.hostStore ?? sshService?.hostStore ?? null;
  const platform = ctx.platform ?? process.platform;

  /** @type {Array<any> | null} */
  let hosts = null;
  /** @type {Record<string, unknown>} */
  let knownHostKeys = {};
  try {
    if (hostStore && typeof hostStore.listHosts === 'function') {
      hosts = hostStore.listHosts({ forAi: false });
      const sshCfg = typeof hostStore.getSettings === 'function' ? hostStore.getSettings() : null;
      if (sshCfg && typeof sshCfg.knownHostKeys === 'object' && sshCfg.knownHostKeys) {
        knownHostKeys = sshCfg.knownHostKeys;
      }
    } else if (Array.isArray(ctx.hosts)) {
      hosts = ctx.hosts;
    }
  } catch (err) {
    if (isPermissionError(err)) {
      const targetDir = ctx.dataDir || getDefaultDataDir();
      const manualCommand =
        platform === 'win32' ? undefined : `sudo chown -R "$(id -un):$(id -gn)" ${quotePosixPath(targetDir)}`;
      checks.push({
        id: 'ssh_hosts',
        label: 'SSH Host Store',
        status: 'action_required',
        detail: `Permission denied reading SSH host store: ${errorMessage(err)}`,
      });
      checks.push(await ensureServiceRunning(sshService, 'ssh', SERVICE_LABELS.ssh));
      return buildServiceSelfRepairResult('ssh', SERVICE_LABELS.ssh, checks, {
        ...(manualCommand ? { manualCommand } : {}),
        steps: [
          'Restore ownership of the Local MCP data directory to the current user (do not run Local MCP as root).',
          'Re-run Local SSH Self-Repair.',
        ],
      });
    }
    throw err;
  }

  if (!hosts) {
    checks.push({
      id: 'ssh_hosts',
      label: 'SSH Host Store',
      status: 'warn',
      detail: 'SSH host store is not attached.',
    });
  } else if (hosts.length === 0) {
    checks.push({
      id: 'ssh_hosts',
      label: 'SSH Host Store',
      status: 'ok',
      detail: 'No SSH hosts configured.',
    });
  } else {
    const enabledHosts = hosts.filter((h) => h && h.enabled !== false);
    const pinnedCount = Object.keys(knownHostKeys).length;
    checks.push({
      id: 'ssh_hosts',
      label: 'SSH Host Store',
      status: 'ok',
      detail: `Loaded ${hosts.length} SSH host(s) (${enabledHosts.length} enabled, ${pinnedCount} pinned host key(s)).`,
    });

    const testFn =
      typeof ctx.testSshHostFn === 'function'
        ? ctx.testSshHostFn
        : typeof sshService?.sshClient?.testConnection === 'function'
          ? (/** @type {any} */ host) => sshService.sshClient.testConnection(host)
          : null;

    if (testFn && enabledHosts.length > 0 && typeof ctx.testSshHostFn === 'function') {
      const settled = await Promise.allSettled(
        enabledHosts.map(async (host) => {
          const hostId = String(host.id ?? host.name ?? 'unknown');
          const hostLabel = host.name || host.host || hostId;
          try {
            const res = await testFn(host);
            if (res && res.ok === false) {
              const detail = String(res.error || res.message || 'SSH connection probe failed.');
              const isSecurityOrAuth = /host\s*key|fingerprint|mismatch|auth|permission\s*denied/i.test(detail);
              return /** @type {SelfRepairCheck} */ ({
                id: `ssh_host:${hostId}`,
                label: `SSH Host: ${hostLabel}`,
                status: isSecurityOrAuth ? 'action_required' : 'warn',
                detail,
              });
            }
            return /** @type {SelfRepairCheck} */ ({
              id: `ssh_host:${hostId}`,
              label: `SSH Host: ${hostLabel}`,
              status: 'ok',
              detail: `SSH host "${hostLabel}" responded to connectivity check.`,
            });
          } catch (err) {
            const msg = errorMessage(err);
            const isSecurityOrAuth = /host\s*key|fingerprint|mismatch|auth|permission\s*denied/i.test(msg);
            return /** @type {SelfRepairCheck} */ ({
              id: `ssh_host:${hostId}`,
              label: `SSH Host: ${hostLabel}`,
              status: isSecurityOrAuth ? 'action_required' : 'warn',
              detail: `SSH host "${hostLabel}" probe failed: ${msg}`,
            });
          }
        })
      );
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') {
          checks.push(outcome.value);
        } else {
          checks.push({
            id: 'ssh_host:unknown',
            label: 'SSH Host',
            status: 'warn',
            detail: `Unexpected SSH check error: ${errorMessage(outcome.reason)}`,
          });
        }
      }
    }
  }

  checks.push(await ensureServiceRunning(sshService, 'ssh', SERVICE_LABELS.ssh));
  return buildServiceSelfRepairResult('ssh', SERVICE_LABELS.ssh, checks);
}

/**
 * Runs deep diagnostics and safe auto-repairs for a single managed service.
 *
 * @param {string} serviceId
 * @param {ServiceSelfRepairContext} [ctx={}]
 * @param {ServiceSelfRepairOptions} [opts={}]
 * @returns {Promise<ServiceSelfRepairResult>}
 */
export async function runServiceSelfRepair(serviceId, ctx = {}, opts = {}) {
  const id = String(serviceId ?? '')
    .trim()
    .toLowerCase();
  const label = SERVICE_LABELS[id] ?? (id || 'Unknown Service');

  if (!SELF_REPAIR_SERVICE_ID_SET.has(id)) {
    return buildServiceSelfRepairResult(
      id || 'unknown',
      label,
      [
        {
          id: 'service_id',
          label: 'Service ID',
          status: 'failed',
          detail: `Unknown service ID "${serviceId}". Expected one of: ${SELF_REPAIR_SERVICE_IDS.join(', ')}.`,
        },
      ],
      { statusCode: 400 }
    );
  }

  if (opts.isLoopback !== true) {
    return buildServiceSelfRepairResult(
      id,
      label,
      [
        {
          id: 'loopback',
          label: 'Loopback Access',
          status: 'failed',
          detail: 'Loopback access required.',
        },
      ],
      { statusCode: 403 }
    );
  }

  try {
    switch (id) {
      case 'browser':
        return await repairBrowser(ctx, opts);
      case 'desktop':
        return await repairDesktop(ctx, opts);
      case 'download':
        return await repairDownload(ctx);
      case 'folder':
        return await repairFolder(ctx);
      case 'terminal':
        return await repairTerminal(ctx);
      case 'connector':
        return await repairConnector(ctx);
      case 'db':
        return await repairDb(ctx);
      case 'automation':
        return await repairAutomation(ctx);
      case 'ssh':
        return await repairSsh(ctx);
      default:
        return buildServiceSelfRepairResult(
          id,
          label,
          [{ id: 'service_id', label: 'Service ID', status: 'failed', detail: `Unhandled service "${id}".` }],
          { statusCode: 400 }
        );
    }
  } catch (err) {
    return buildServiceSelfRepairResult(id, label, [
      {
        id: `${id}_unexpected`,
        label: `${label} Self-Repair`,
        status: 'failed',
        detail: `Unexpected self-repair error: ${errorMessage(err)}`,
      },
    ]);
  }
}
