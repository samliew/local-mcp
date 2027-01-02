#!/usr/bin/env node
// @ts-check
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { enableCompileCache } from 'node:module';
import { fileURLToPath } from 'node:url';
import { formatHelpText, parseConfig } from '../src/shared/config.js';
import { forceKillPidIfNameMatches, forceKillPort } from '../src/shared/force-stop.js';
import { KeyringStore, redactToken } from '../src/shared/keyring-store.js';
import { clearLastBuildError, writeLastBuildError } from '../src/shared/self-repair.js';
import { SettingsStore } from '../src/shared/settings-store.js';

try {
  enableCompileCache?.();
} catch {
  // Ignore on read-only filesystems or restricted containers.
}

/**
 * Reads runtime state metadata if an instance is running.
 *
 * @param {string} stateFile
 * @returns {Promise<{ pid?: number, dashboardPort?: number, funnelHttpsPort?: 443 | 8443 | 10000, funnelPath?: string, proxyPort?: number, internalProxyPort?: number, playwrightPort?: number, meshcentralPort?: number, mdmPid?: number | null, mdmIpcPort?: number | null, cloudflaredPid?: number | null, trackedProcesses?: Array<{ pid?: number, name?: string, label?: string }> } | null>}
 */
async function readStateFile(stateFile) {
  try {
    const raw = await readFile(stateFile, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Calls the running local loopback dashboard API, distinguishing unreachable vs HTTP errors.
 *
 * @param {number} port
 * @param {string} apiPath
 * @param {'GET' | 'POST'} method
 * @param {Record<string, unknown>} [body]
 * @returns {Promise<{ reachable: boolean, ok: boolean, status: number, data: Record<string, unknown> | null }>}
 */
async function callDashboardApi(port, apiPath, method, body) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    const data = /** @type {Record<string, unknown> | null} */ (await res.json().catch(() => null));
    return { reachable: true, ok: res.ok, status: res.status, data };
  } catch {
    return { reachable: false, ok: false, status: 0, data: null };
  }
}

/**
 * Prints the startup ready banner with Dashboard & Connector URLs.
 *
 * @param {Record<string, unknown>} snap
 * @param {string | null} [daemonLogFile]
 * @param {boolean} [redactSecrets]
 */
function printReadyBanner(snap, daemonLogFile = null, redactSecrets = false) {
  const urls = /** @type {Record<string, string | null>} */ (snap.urls ?? {});
  const agent = /** @type {Record<string, unknown>} */ (snap.agent ?? {});
  /** @param {string | null | undefined} value */
  const formatUrl = (value) => (redactSecrets && typeof value === 'string' ? redactToken(value) : value);
  console.log('');
  console.log('==============================================================');
  console.log(daemonLogFile ? ' Local MCP is READY (Background Daemon)' : ' Local MCP is READY');
  console.log('==============================================================');
  console.log(` Local Dashboard  : ${urls.dashboard}`);
  if (urls.sharedLocalMcp) {
    console.log(` Shared MCP URL   : ${formatUrl(urls.sharedLocalMcp)}`);
  }
  if (urls.sharedPublicMcp) {
    console.log(` Public MCP       : ${formatUrl(urls.sharedPublicMcp)}`);
    if (urls.sharedPublicSse) console.log(` Public SSE       : ${formatUrl(urls.sharedPublicSse)}`);
  }
  if (agent.agentEnabled === false) {
    console.log(' Task Agent LLM   : DISABLED');
  } else if (agent.available && agent.activeProvider) {
    console.log(` Task Agent LLM   : ${agent.activeProvider} (${agent.activeModel || 'default'})`);
  } else {
    console.log(' Task Agent LLM   : STANDBY (auto-detecting local runners / cloud keys)');
  }
  const upd =
    /** @type {{ updateAvailable?: boolean, currentVersion?: string, latestVersion?: string, release?: { releaseUrl?: string } } | undefined} */ (
      snap.update
    );
  if (upd?.updateAvailable && upd.latestVersion) {
    const relHint = upd.release?.releaseUrl ? ` — ${upd.release.releaseUrl}` : '';
    console.log(
      ` Update Available : v${upd.currentVersion || '?'} -> v${upd.latestVersion} (run "local-mcp update"${relHint})`
    );
  }
  if (daemonLogFile) {
    console.log(` Daemon Log       : ${daemonLogFile}`);
    console.log('--------------------------------------------------------------');
    console.log(' Run "npm run stop" (or use the system tray) to stop cleanly.');
  } else {
    console.log('--------------------------------------------------------------');
    console.log(' Press Ctrl+C to stop and disable the Tailscale Funnel mount.');
  }
  console.log('==============================================================');
  console.log('');
}

/**
 * Spawns a detached background daemon and waits until its loopback dashboard reports ready.
 *
 * @param {import('../src/shared/config.js').AppConfig} config
 * @param {string[]} rawArgv
 * @returns {Promise<void>}
 */
async function launchDaemon(config, rawArgv) {
  const existingState = await readStateFile(config.stateFile);
  const checkPort = existingState?.dashboardPort ?? config.dashboardPort;
  const existing = await callDashboardApi(checkPort, '/api/status', 'GET');
  if (existing.reachable && existing.ok) {
    throw new Error(`Local MCP is already running on http://127.0.0.1:${checkPort}.`);
  }

  await mkdir(config.logsDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(config.logsDir, 'daemon.log');
  const scriptPath = fileURLToPath(import.meta.url);
  const passthroughIdx = rawArgv.indexOf('--');
  const daemonMainArgs = (passthroughIdx === -1 ? rawArgv : rawArgv.slice(0, passthroughIdx)).filter(
    (a) => a !== '--daemon'
  );
  const daemonExtraArgs = passthroughIdx === -1 ? [] : rawArgv.slice(passthroughIdx);
  const childArgs = [scriptPath, ...daemonMainArgs, '--daemon-child', ...daemonExtraArgs];

  const outFd = openSync(logFile, 'a', 0o600);
  let childExited = false;
  /** @type {number | null} */
  let childExitCode = null;
  /** @type {Error | null} */
  let childSpawnError = null;
  /** @type {import('node:child_process').ChildProcess} */
  let child;
  try {
    child = spawn(process.execPath, childArgs, {
      detached: true,
      shell: false,
      stdio: ['ignore', outFd, outFd],
      windowsHide: true,
    });
    child.once('error', (err) => {
      childExited = true;
      childSpawnError = err;
    });
    child.once('exit', (code) => {
      childExited = true;
      childExitCode = code;
    });
  } finally {
    closeSync(outFd);
  }

  const deadline = Date.now() + Math.max(15_000, config.playwrightStartupTimeoutMs);
  while (Date.now() < deadline) {
    if (childExited) {
      let tail = '';
      try {
        const logText = await readFile(logFile, 'utf8');
        tail = logText.trim().split(/\r?\n/).slice(-8).join('\n');
      } catch {
        // Ignore unreadable log.
      }
      const spawnErr = /** @type {Error | null} */ (childSpawnError);
      const errDetail = spawnErr ? `, error=${spawnErr.message}` : '';
      throw new Error(
        `Background daemon exited immediately (code=${childExitCode ?? 'null'}${errDetail}).${tail ? `\n--- daemon.log ---\n${tail}` : ''}`
      );
    }
    await new Promise((r) => setTimeout(r, 250));
    const res = await callDashboardApi(config.dashboardPort, '/api/status', 'GET');
    if (res.reachable && res.ok && res.data) {
      child.unref();
      printReadyBanner(res.data, logFile);
      return;
    }
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore if already exited.
  }
  throw new Error(`Timed out waiting for background daemon to become ready. Inspect ${logFile} for details.`);
}

/**
 * Main CLI entrypoint.
 *
 * @returns {Promise<void>}
 */
async function main() {
  const rawArgv = process.argv.slice(2);
  const config = parseConfig(rawArgv, process.env);

  if (config.command === 'backup') {
    const fsPromises = await import('node:fs/promises');
    const {
      buildBackupInspectManifest,
      decryptBackupBundle,
      encryptBackupBundle,
      extractBackupSecrets,
      prepareBackupRestoreSettings,
    } = await import('../src/shared/backup-manager.js');
    const sub = rawArgv[1];
    /** @param {string} flag */
    const readFlag = (flag) => {
      const prefix = `${flag}=`;
      for (let i = 0; i < rawArgv.length; i += 1) {
        if (rawArgv[i] === flag && rawArgv[i + 1]) return rawArgv[i + 1];
        if (rawArgv[i].startsWith(prefix)) return rawArgv[i].slice(prefix.length) || null;
      }
      return null;
    };
    /** @param {string} msg */
    const promptPassphrase = async (msg) => {
      const envPass = process.env.LOCAL_MCP_BACKUP_PASSPHRASE;
      if (envPass) return envPass;
      const clack = await import('@clack/prompts');
      const val = await clack.password({ message: msg });
      if (clack.isCancel(val) || typeof val !== 'string') {
        throw new Error('Backup operation cancelled.');
      }
      return val;
    };
    if (sub === 'export') {
      const store = new SettingsStore(config.configFile);
      await store.load();
      const passphrase = await promptPassphrase('Enter passphrase (min 10 chars) to encrypt backup:');
      let pkgVersion = '0.0.0';
      try {
        const pkg = JSON.parse(await fsPromises.readFile(new URL('../package.json', import.meta.url), 'utf8'));
        if (typeof pkg.version === 'string') pkgVersion = pkg.version;
      } catch {
        // fallback
      }
      const exportedSettings = /** @type {Record<string, any>} */ (store.exportSettings(true));
      const knownHostKeys = exportedSettings?.services?.ssh?.knownHostKeys;
      const { RecipeStore, readExportedBrowserRecipeFiles } = await import('../src/local-browser/recipe-store.js');
      const recipeStore = new RecipeStore(config.recipesFile);
      await recipeStore.load();
      const browserRecipes = recipeStore.exportAll();
      const browserRecipeFiles = await readExportedBrowserRecipeFiles(config.dataDir);
      const envelope = await encryptBackupBundle(
        {
          exportedAt: new Date().toISOString(),
          appVersion: pkgVersion,
          settings: exportedSettings,
          ...(knownHostKeys && typeof knownHostKeys === 'object' ? { knownHostKeys } : {}),
          ...(browserRecipes.length > 0 ? { browserRecipes } : {}),
          ...(browserRecipeFiles.length > 0 ? { browserRecipeFiles } : {}),
        },
        passphrase
      );
      const outPath =
        readFlag('--out') ||
        path.resolve(
          process.cwd(),
          `local-mcp-backup-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.enc.json`
        );
      await fsPromises.writeFile(
        outPath,
        `${JSON.stringify(envelope, null, 2)}
`,
        { mode: 0o600 }
      );
      console.log(`Encrypted backup written to ${outPath}`);
      return;
    }
    if (sub === 'inspect') {
      const filePath = rawArgv[2];
      if (!filePath) throw new Error('Usage: local-mcp backup inspect <file> [--secret <path>]');
      const raw = JSON.parse(await fsPromises.readFile(filePath, 'utf8'));
      const passphrase = await promptPassphrase('Enter backup passphrase:');
      const decrypted = await decryptBackupBundle(raw, passphrase);
      const secretPath = readFlag('--secret');
      if (secretPath) {
        const match = extractBackupSecrets(decrypted).find((s) => s.path === secretPath);
        if (!match) {
          throw new Error(`No secret found at path "${secretPath}".`);
        }
        console.log(match.value);
        return;
      }
      const manifest = buildBackupInspectManifest(decrypted, { includeValues: false });
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }
    if (sub === 'restore') {
      const filePath = rawArgv[2];
      if (!filePath) throw new Error('Usage: local-mcp backup restore <file> [--merge|--replace]');
      const raw = JSON.parse(await fsPromises.readFile(filePath, 'utf8'));
      const passphrase = await promptPassphrase('Enter backup passphrase:');
      const decrypted = await decryptBackupBundle(raw, passphrase);
      const store = new SettingsStore(config.configFile);
      await store.load();
      const mode = rawArgv.includes('--replace') ? 'replace' : 'merge';
      const existing = /** @type {Record<string, any>} */ (store.exportSettings(true));
      const nextSettings = prepareBackupRestoreSettings(
        existing,
        /** @type {Record<string, any>} */ (decrypted.settings),
        mode,
        /** @type {Record<string, unknown> | undefined} */ (decrypted.knownHostKeys)
      );
      await store.update(nextSettings);
      if (
        mode === 'replace' ||
        Array.isArray(decrypted.browserRecipes) ||
        Array.isArray(decrypted.browserRecipeFiles)
      ) {
        const { RecipeStore, restoreExportedBrowserRecipeFiles } = await import('../src/local-browser/recipe-store.js');
        const recipeStore = new RecipeStore(config.recipesFile);
        await recipeStore.load();
        if (mode === 'replace' && Array.isArray(decrypted.browserRecipes)) {
          await recipeStore.clear();
        }
        if (Array.isArray(decrypted.browserRecipes)) {
          await recipeStore.importAll(decrypted.browserRecipes);
        }
        await restoreExportedBrowserRecipeFiles(config.dataDir, decrypted.browserRecipeFiles, {
          replace: mode === 'replace',
        });
      }
      console.log(`Restored encrypted backup from ${filePath}`);
      return;
    }
    throw new Error('Usage: local-mcp backup <export|inspect|restore> ...');
  }

  if (config.command === 'help') {
    console.log(formatHelpText());
    return;
  }

  if (config.command === 'init') {
    const store = new SettingsStore(config.configFile);
    const keyring = new KeyringStore(config.keysFile);
    const { runInitWizard } = await import('../src/shared/init-wizard.js');
    await runInitWizard({
      config,
      settingsStore: store,
      keyringStore: keyring,
      nonInteractive: config.initYes,
      yes: config.initYes,
      reset: config.initReset,
      services: config.initServices,
      mounts: config.initMounts,
      port: config.initPort,
      readOnly: config.initReadOnly,
      toolProfile: config.initToolProfile,
      tunnel: config.initTunnel,
      json: config.json,
    });
    return;
  }

  if (config.command === 'client-config' || config.command === 'connect') {
    const keyring = new KeyringStore(config.keysFile);
    const { activeKey } = await keyring.ensure();
    const { runClientConfigCommand } = await import('../src/shared/client-config-generator.js');
    const res = await runClientConfigCommand({
      client: config.clientConfigTarget ?? 'generic',
      service: config.clientConfigService,
      gatewayPort: config.proxyPort,
      token: activeKey.secret,
      servicesConfig: /** @type {Record<string, { enabled?: boolean }>} */ (/** @type {unknown} */ (config.services)),
      write: config.clientConfigWrite,
      reveal: config.clientConfigReveal,
      force: config.clientConfigForce,
      yes: config.initYes,
      global: config.clientConfigGlobal,
      customPath: config.clientConfigPath,
    });
    if (!res.ok) process.exit(res.exitCode || 1);
    return;
  }

  if (config.command === 'tunnel') {
    if (config.tunnelSubcommand === 'setup') {
      const { runTunnelSetup } = await import('../src/shared/tunnel-setup.js');
      await runTunnelSetup({ config });
      return;
    }
    throw new Error(`Unknown tunnel subcommand "${config.tunnelSubcommand ?? ''}". Supported: local-mcp tunnel setup`);
  }

  if (config.command === 'tui') {
    const state = await readStateFile(config.stateFile);
    const dashPort = state?.dashboardPort ?? config.dashboardPort;
    const live = await callDashboardApi(dashPort, '/api/status', 'GET');
    if (!live.reachable || !live.ok) {
      console.error(
        `Local MCP daemon is not running on 127.0.0.1:${dashPort}. Start it with: node bin/local-mcp.js start --daemon`
      );
      process.exit(1);
    }
    const { runTui } = await import('../src/shared/tui/index.js');
    await runTui({ port: dashPort });
    return;
  }

  if (config.command === 'ask' || config.command === 'chat') {
    const state = await readStateFile(config.stateFile);
    const dashPort = state?.dashboardPort ?? config.dashboardPort;
    const cmdIdx = rawArgv.indexOf(config.command);
    const subArgs = cmdIdx >= 0 ? rawArgv.slice(cmdIdx + 1) : [];
    const offline = subArgs.includes('--offline');
    const reset = subArgs.includes('--reset');
    const { runCliAsk, runCliChat } = await import('../src/shared/cli-assistant.js');
    const startDaemonFn = async () => {
      await launchDaemon(config, []);
      return { ok: true, summary: 'Local MCP daemon launch requested.' };
    };
    if (config.command === 'ask') {
      const question = subArgs
        .filter((a) => !a.startsWith('--'))
        .join(' ')
        .trim();
      const res = await runCliAsk(question, {
        dataDir: config.dataDir,
        dashboardPort: dashPort,
        offline,
        startDaemonFn,
      });
      if (!res.ok) process.exit(1);
      return;
    }
    await runCliChat({
      dataDir: config.dataDir,
      dashboardPort: dashPort,
      offline,
      reset,
      startDaemonFn,
    });
    return;
  }

  if (config.command === 'keys') {
    const { runKeysCommand } = await import('../src/shared/cli-headless.js');
    const res = await runKeysCommand(rawArgv, { keysFile: config.keysFile });
    console.log(res.output);
    return;
  }

  if (config.command === 'config') {
    const { runConfigCommand } = await import('../src/shared/cli-headless.js');
    const res = await runConfigCommand(rawArgv, { configFile: config.configFile });
    console.log(res.output);
    return;
  }

  if (config.command === 'audit') {
    const { runAuditCommand } = await import('../src/shared/cli-headless.js');
    const res = await runAuditCommand(rawArgv, { logsDir: config.logsDir });
    console.log(res.output);
    return;
  }

  if (config.command === 'logs') {
    const { runLogsCommand } = await import('../src/shared/cli-headless.js');
    const res = await runLogsCommand(rawArgv, { logsDir: config.logsDir });
    console.log(res.output);
    return;
  }

  if (config.command === 'doctor') {
    const { runDoctorCommand } = await import('../src/shared/cli-headless.js');
    const res = await runDoctorCommand(rawArgv, config);
    console.log(res.output);
    if (!res.ok) {
      process.exit(1);
    }
    return;
  }

  if (config.command === 'install-startup') {
    const cliScript = fileURLToPath(import.meta.url);
    const installWorker = rawArgv.includes('--elevated-worker');
    const allowElevatedTerminal = rawArgv.includes('--allow-elevated-terminal');
    const useScheduler = rawArgv.includes('--scheduler');
    const extraArgs = rawArgv.filter(
      (a) =>
        a !== 'install-startup' && a !== '--elevated-worker' && a !== '--allow-elevated-terminal' && a !== '--scheduler'
    );
    const { installElevatedWorkerTask, installStartup } = await import('../src/shared/startup-installer.js');
    const { platform, method, scriptPath } = await installStartup({
      cliScript,
      extraArgs,
      scheduler: useScheduler,
      logsDir: config.logsDir,
    });
    console.log(`Installed ${platform} (${method}) autostart launcher: ${scriptPath}`);
    console.log('Mode: background --daemon (Tailscale Funnel ON by default; pass --no-funnel to keep local-only).');
    if (installWorker) {
      const workerScriptPath = path.resolve(path.dirname(cliScript), '../src/shared/elevated-worker.js');
      const taskRes = await installElevatedWorkerTask({
        workerScriptPath,
        allowElevatedTerminal,
      });
      if (!taskRes.ok) {
        console.error(
          `Failed to install elevated worker Scheduled Task (${taskRes.taskName}): ${taskRes.stderr || taskRes.errorKind || 'unknown error'}`
        );
        if (taskRes.manualCommand) {
          console.error(`Run as Administrator: ${taskRes.manualCommand}`);
        }
        process.exit(1);
      }
      console.log(
        `Installed prompt-free elevated worker Scheduled Task: ${taskRes.taskName} (${allowElevatedTerminal ? 'Desktop + Terminal' : 'Desktop only'}).`
      );
      console.log(`Admin-only policy written to: ${taskRes.policyPath}`);
    }
    return;
  }

  if (config.command === 'uninstall-startup') {
    const useScheduler = rawArgv.includes('--scheduler');
    const { getElevatedWorkerTaskStatus, uninstallElevatedWorkerTask, uninstallStartup } =
      await import('../src/shared/startup-installer.js');
    const { platform, removed, scriptPath } = await uninstallStartup({ scheduler: useScheduler });
    console.log(
      removed
        ? `Removed ${platform} autostart launcher: ${scriptPath}`
        : `No ${platform} autostart launcher found at: ${scriptPath}`
    );
    const removeWorkerRequested = rawArgv.includes('--elevated-worker');
    const taskStatus = await getElevatedWorkerTaskStatus().catch(() => ({ installed: false }));
    if (process.platform === 'win32' && (removeWorkerRequested || taskStatus.installed)) {
      const taskRes = await uninstallElevatedWorkerTask();
      console.log(
        taskRes.ok
          ? `Removed elevated worker Scheduled Task: ${taskRes.taskName}`
          : `Failed to remove elevated worker Scheduled Task (${taskRes.taskName}): ${taskRes.stderr || taskRes.errorKind || 'unknown error'}`
      );
    }
    return;
  }

  if (config.command === 'token') {
    const store = new KeyringStore(config.keysFile);
    await store.ensure();
    console.log(store.getActiveSecret());
    return;
  }

  if (config.command === 'rotate-token') {
    const state = await readStateFile(config.stateFile);
    const dashPort = state?.dashboardPort ?? config.dashboardPort;
    const live = await callDashboardApi(dashPort, '/api/token/rotate', 'POST');
    if (live.reachable) {
      if (!live.ok) {
        const errMsg = typeof live.data?.error === 'string' ? live.data.error : `HTTP ${live.status}`;
        throw new Error(`Running instance rejected token rotation: ${errMsg}`);
      }
      const rotatedToken =
        typeof live.data?.secret === 'string'
          ? live.data.secret
          : (await new KeyringStore(config.keysFile).ensure()).activeKey.secret;
      console.log('Master Key rotated live on running instance:');
      console.log(rotatedToken);
      return;
    }
    const store = new KeyringStore(config.keysFile);
    await store.ensure();
    const rotated = await store.rotateKey();
    console.log('Master Key rotated on disk:');
    console.log(rotated.secret);
    return;
  }

  if (config.command === 'status') {
    const state = await readStateFile(config.stateFile);
    const dashPort = state?.dashboardPort ?? config.dashboardPort;
    const live = await callDashboardApi(dashPort, '/api/status', 'GET');
    if (live.reachable && live.ok && live.data) {
      const urls = /** @type {Record<string, string | null>} */ (live.data.urls ?? {});
      const ts = /** @type {Record<string, unknown>} */ (live.data.tailscale ?? {});
      const proxy = /** @type {Record<string, unknown>} */ (live.data.proxy ?? {});
      const pw = /** @type {Record<string, unknown>} */ (live.data.playwright ?? {});
      const settings = /** @type {Record<string, unknown>} */ (live.data.settings ?? {});
      const agent = /** @type {Record<string, unknown>} */ (live.data.agent ?? {});
      const services = Array.isArray(live.data.services) ? live.data.services : [];
      const desktopSvc = services.find((s) => s && typeof s === 'object' && s.id === 'desktop');
      const mc = /** @type {Record<string, unknown> | null} */ (
        live.data.meshcentral ?? desktopSvc?.details?.meshcentral ?? null
      );
      const downloadSvc = services.find((s) => s && typeof s === 'object' && s.id === 'download');
      const mdm = /** @type {Record<string, unknown> | null} */ (live.data.mdm ?? downloadSvc?.details?.mdm ?? null);
      console.log('Local MCP: RUNNING');
      console.log(`  Playwright MCP : ${pw.status} (127.0.0.1:${pw.port}, mode=${pw.browserMode})`);
      console.log(
        `  Auth Proxy     : ${proxy.paused ? 'PAUSED' : settings.readOnlyMode ? 'READ-ONLY' : 'LISTENING'} (127.0.0.1:${proxy.port}, forwarded=${proxy.totalForwarded})`
      );
      console.log(
        `  Task Agent LLM : ${agent.agentEnabled === false ? 'DISABLED' : agent.available ? `${agent.activeProvider} (${agent.activeModel || 'default'})` : 'STANDBY'}`
      );
      if (mc) {
        if (mc.enabled === false) {
          console.log('  MeshCentral    : disabled');
        } else {
          const mcState = String(mc.state ?? 'stopped');
          if (mcState === 'not_installed') {
            console.log('  MeshCentral    : not_installed');
          } else {
            const mcPort = mc.port ?? 4430;
            const agentStatus = mc.agentOnline ? 'online' : mc.agentEnrolled ? 'enrolled-offline' : 'not-enrolled';
            const errSuffix = mc.lastError ? `, error=${String(mc.lastError)}` : '';
            console.log(
              `  MeshCentral    : ${mcState} (https://127.0.0.1:${mcPort}, agent=${agentStatus}${errSuffix})`
            );
          }
        }
      }
      if (mdm) {
        if (mdm.enabled === false) {
          console.log('  MDM Sidecar    : disabled');
        } else {
          const mdmState = String(mdm.state ?? 'stopped');
          const verSuffix = mdm.version ? ` v${String(mdm.version)}` : '';
          const portSuffix = mdm.ipcPort ? `, 127.0.0.1:${String(mdm.ipcPort)}` : '';
          const errSuffix = mdm.lastError && mdmState !== 'not_installed' ? `, error=${String(mdm.lastError)}` : '';
          console.log(`  MDM Sidecar    : ${mdmState}${verSuffix}${portSuffix}${errSuffix}`);
        }
      }
      console.log(`  Dashboard      : ${urls.dashboard}`);
      console.log(`  Tailscale      : ${ts.active ? 'PUBLIC (ON)' : 'OFF'} (:${ts.httpsPort}${ts.funnelPath || '/'})`);
      const redactUrlToken = (/** @type {string} */ u) =>
        u.replace(/(\/mcp\/)[^/?#]+/i, '$1<redacted>').replace(/([?&]token=)[^&#]+/i, '$1<redacted>');
      if (urls.sharedPublicMcp) {
        console.log(`  Public MCP     : ${redactUrlToken(urls.sharedPublicMcp)}`);
      }
      if (urls.sharedLocalMcp) {
        console.log(`  Local MCP      : ${redactUrlToken(urls.sharedLocalMcp)}`);
      }
      return;
    }

    const { TailscaleManager } = await import('../src/shared/tailscale-manager.js');

    const ts = new TailscaleManager({
      tailscaleBin: config.tailscaleBin,
      proxyPort: state?.proxyPort ?? config.proxyPort,
      httpsPort: state?.funnelHttpsPort,
      funnelPath: state?.funnelPath,
    });
    const tsSnap = await ts.getStatus();
    console.log('Local MCP: STOPPED');
    console.log(
      `  Tailscale Funnel (:${tsSnap.httpsPort}${tsSnap.funnelPath || '/'}) : ${tsSnap.active ? 'ACTIVE (orphaned mount)' : 'OFF'}`
    );
    if (tsSnap.existingMounts.length > 0) {
      console.log('  Other active Tailscale mounts:');
      for (const m of tsSnap.existingMounts) {
        console.log(`    - https://${m.hostPort}${m.mountPath} -> ${m.proxyTarget}`);
      }
    }
    return;
  }

  /**
   * Best-effort sweep of all tracked subprocesses recorded in `state.json` (plus legacy
   * `mdmPid`, `cloudflaredPid`, and daemon `pid`) using PID-reuse-safe name matching and tree kill.
   *
   * @param {Awaited<ReturnType<typeof readStateFile>>} state
   * @param {number[]} [alreadyKilled]
   * @returns {Promise<number[]>}
   */
  async function cleanupTrackedProcesses(state, alreadyKilled = []) {
    if (!state) return [];
    /** @type {Set<number>} */
    const seen = new Set(alreadyKilled);
    /** @type {number[]} */
    const killed = [];
    /** @type {Array<{ pid: number, name: string }>} */
    const candidates = [];

    if (Array.isArray(state.trackedProcesses)) {
      for (const entry of state.trackedProcesses) {
        if (typeof entry?.pid === 'number' && Number.isInteger(entry.pid) && entry.pid > 0) {
          candidates.push({ pid: entry.pid, name: typeof entry.name === 'string' ? entry.name : '' });
        }
      }
    }
    if (typeof state.mdmPid === 'number' && Number.isInteger(state.mdmPid) && state.mdmPid > 0) {
      candidates.push({ pid: state.mdmPid, name: 'misterdownloadmanager' });
    }
    if (
      typeof state.cloudflaredPid === 'number' &&
      Number.isInteger(state.cloudflaredPid) &&
      state.cloudflaredPid > 0
    ) {
      candidates.push({ pid: state.cloudflaredPid, name: 'cloudflared' });
    }
    if (typeof state.pid === 'number' && Number.isInteger(state.pid) && state.pid > 0 && state.pid !== process.pid) {
      candidates.push({ pid: state.pid, name: 'node' });
    }

    for (const c of candidates) {
      if (seen.has(c.pid) || c.pid === process.pid) continue;
      seen.add(c.pid);
      if (c.name) {
        const ok = await forceKillPidIfNameMatches(c.pid, c.name).catch(() => false);
        if (ok) killed.push(c.pid);
      }
    }
    return killed;
  }

  /**
   * Stops any running Local MCP instance cleanly (with force-kill fallback) and cleans up Funnel.
   *
   * @param {import('../src/shared/config.js').AppConfig} config
   * @returns {Promise<void>}
   */
  async function stopRunningInstance(config) {
    const state = await readStateFile(config.stateFile);
    const dashPort = state?.dashboardPort ?? config.dashboardPort;
    const stopped = await callDashboardApi(dashPort, '/api/shutdown', 'POST');
    if (stopped.reachable) {
      if (!stopped.ok) {
        const errMsg = typeof stopped.data?.error === 'string' ? stopped.data.error : `HTTP ${stopped.status}`;
        throw new Error(`Failed to shut down running instance: ${errMsg}`);
      }
      const stopDeadline = Date.now() + 15_000;
      let stillAlive = true;
      while (Date.now() < stopDeadline) {
        await new Promise((r) => setTimeout(r, 150));
        const probe = await callDashboardApi(dashPort, '/api/status', 'GET');
        if (!probe.reachable) {
          stillAlive = false;
          break;
        }
      }
      if (stillAlive) {
        console.warn(`Graceful shutdown timed out on port ${dashPort}; force-killing listener process tree...`);
        const killed = await forceKillPort(dashPort);
        let fallbackMdmPort = typeof state?.mdmIpcPort === 'number' ? state.mdmIpcPort : null;
        if (!fallbackMdmPort) {
          try {
            const mdmIpcRaw = await readFile(path.join(config.downloadDir, 'data', 'ipc.json'), 'utf8');
            const parsedIpc = JSON.parse(mdmIpcRaw);
            if (typeof parsedIpc?.port === 'number' && Number.isInteger(parsedIpc.port)) {
              fallbackMdmPort = parsedIpc.port;
            }
          } catch {
            // No ipc.json fallback present.
          }
        }
        for (const p of [
          state?.proxyPort ?? config.proxyPort,
          typeof state?.internalProxyPort === 'number' ? state.internalProxyPort : null,
          state?.playwrightPort ?? config.playwrightPort,
          typeof state?.meshcentralPort === 'number' ? state.meshcentralPort : null,
          fallbackMdmPort,
        ]) {
          if (typeof p === 'number' && p !== dashPort) killed.push(...(await forceKillPort(p)));
        }
        killed.push(...(await cleanupTrackedProcesses(state, killed)));
        await unlink(config.stateFile).catch(() => {});
        if (killed.length === 0) {
          const finalProbe = await callDashboardApi(dashPort, '/api/status', 'GET');
          if (!finalProbe.reachable) {
            console.log(`Local MCP on port ${dashPort} stopped.`);
            return;
          }
          throw new Error(`Timed out waiting for Local MCP on port ${dashPort} to shut down.`);
        }
        console.log(`Force-killed PID(s): ${[...new Set(killed)].join(', ')}`);
        try {
          const { TailscaleManager } = await import('../src/shared/tailscale-manager.js');
          const ts = new TailscaleManager({
            tailscaleBin: config.tailscaleBin,
            proxyPort: state?.proxyPort ?? config.proxyPort,
            httpsPort: state?.funnelHttpsPort,
            funnelPath: state?.funnelPath,
          });
          const tsSnap = await ts.getStatus();
          if (tsSnap.available && tsSnap.active) {
            await ts.disable();
            console.log('Disabled lingering Tailscale Funnel mount.');
          }
        } catch {
          // Best-effort cleanup after force-kill.
        }
        return;
      }
      // Best-effort sweep of any lingering tracked subprocesses after graceful shutdown
      await cleanupTrackedProcesses(state);
      console.log('Shutdown signal delivered to running Local MCP instance.');
      return;
    }

    // Dashboard unreachable: sweep any orphaned tracked subprocesses and recorded ports from stale state.json
    if (state) {
      /** @type {number[]} */
      const swept = [];
      let fallbackMdmPort = typeof state.mdmIpcPort === 'number' ? state.mdmIpcPort : null;
      if (!fallbackMdmPort) {
        try {
          const mdmIpcRaw = await readFile(path.join(config.downloadDir, 'data', 'ipc.json'), 'utf8');
          const parsedIpc = JSON.parse(mdmIpcRaw);
          if (typeof parsedIpc?.port === 'number' && Number.isInteger(parsedIpc.port)) {
            fallbackMdmPort = parsedIpc.port;
          }
        } catch {
          // No ipc.json fallback present.
        }
      }
      for (const p of [
        state.dashboardPort,
        state.proxyPort,
        state.internalProxyPort,
        state.playwrightPort,
        state.meshcentralPort,
        fallbackMdmPort,
      ]) {
        if (typeof p === 'number' && p > 0) {
          swept.push(...(await forceKillPort(p).catch(() => [])));
        }
      }
      swept.push(...(await cleanupTrackedProcesses(state, swept)));
      await unlink(config.stateFile).catch(() => {});
      if (swept.length > 0) {
        console.log(`Cleaned up lingering subprocess PID(s): ${[...new Set(swept)].join(', ')}`);
      }
    }

    const { TailscaleManager } = await import('../src/shared/tailscale-manager.js');

    const ts = new TailscaleManager({
      tailscaleBin: config.tailscaleBin,
      proxyPort: state?.proxyPort ?? config.proxyPort,
      httpsPort: state?.funnelHttpsPort,
      funnelPath: state?.funnelPath,
    });
    const tsSnap = await ts.getStatus();
    if (!tsSnap.available) {
      console.log('No running instance found; Tailscale CLI unavailable, skipping Funnel check.');
      return;
    }
    if (tsSnap.active) {
      await ts.disable();
    }
    console.log('No running instance found; ensured our Tailscale Funnel mount is OFF.');
  }

  /**
   * Runs `scripts/build-assets.mjs` directly via `process.execPath` (`shell: false`, `windowsHide: true`)
   * so asset bundles reflect recent changes without spawning `cmd.exe` / `npm.cmd` console windows.
   *
   * @param {string} projectRoot
   * @returns {Promise<void>}
   */
  function runProjectBuild(projectRoot) {
    const buildScript = path.join(projectRoot, 'scripts', 'build-assets.mjs');
    if (!existsSync(buildScript)) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [buildScript], {
        cwd: projectRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      let outputTail = '';
      /**
       * @param {Buffer | string} chunk
       * @param {NodeJS.WriteStream} stream
       */
      const capture = (chunk, stream) => {
        const text = String(chunk);
        stream.write(text);
        outputTail = (outputTail + text).slice(-4096);
      };
      child.stdout?.on('data', (chunk) => capture(chunk, process.stdout));
      child.stderr?.on('data', (chunk) => capture(chunk, process.stderr));
      child.once('error', reject);
      child.once('exit', (code) => {
        if (code === 0) {
          resolve();
          return;
        }
        const lines = outputTail
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-8);
        const summary =
          lines.length > 0 ? lines.join(' | ').slice(0, 800) : `build-assets exited with code ${code ?? 'unknown'}`;
        const err = /** @type {Error & { exitCode?: number }} */ (new Error(summary));
        err.exitCode = typeof code === 'number' ? code : 1;
        reject(err);
      });
    });
  }

  if (config.command === 'stop') {
    await stopRunningInstance(config);
    return;
  }

  if (config.command === 'update') {
    const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    let currentVersion = '0.0.0';
    try {
      const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
      if (typeof pkg?.version === 'string') currentVersion = pkg.version.trim();
    } catch {
      // Fallback to 0.0.0.
    }
    const {
      acquireUpdateLock,
      checkForLatestRelease,
      detectInstallMethod,
      executeNightlyGitUpdate,
      runNightlyUpdatePreflight,
      executeUpdate,
      releaseUpdateLock,
      runUpdatePreflight,
      writeLastUpdateError,
    } = await import('../src/shared/update-manager.js');
    const lock = await acquireUpdateLock(config.dataDir);
    if (!lock.acquired) {
      throw new Error(`Another update is already running (PID ${lock.existingPid ?? 'unknown'}).`);
    }
    let stoppedOldInstance = false;
    let targetVersion = config.updateTargetVersion;
    const spawnFreshDaemon = async () => {
      const scriptPath = fileURLToPath(import.meta.url);
      const cleanArgs = rawArgv.filter(
        (a, idx) =>
          a !== 'update' &&
          a !== '--daemon' &&
          a !== '--daemon-child' &&
          a !== '--force-clean' &&
          a !== '--nightly' &&
          a !== '--target-version' &&
          rawArgv[idx - 1] !== '--target-version'
      );
      if (!config.daemonChild) {
        await launchDaemon(config, ['start', ...cleanArgs]);
        return;
      }
      await mkdir(config.logsDir, { recursive: true, mode: 0o700 });
      const daemonLog = path.join(config.logsDir, 'daemon.log');
      const outFd = openSync(daemonLog, 'a', 0o600);
      try {
        const child = spawn(process.execPath, [scriptPath, 'start', ...cleanArgs, '--daemon-child'], {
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
    };
    try {
      if (config.updateNightly) {
        targetVersion = 'nightly';
        const installMethod = detectInstallMethod(projectRoot);
        const nightlyPreflight = await runNightlyUpdatePreflight({
          packageRoot: projectRoot,
          installMethod,
        });
        if (!nightlyPreflight.ok) {
          throw new Error(nightlyPreflight.error || 'Nightly update preflight failed.');
        }
        console.log(
          `Pulling latest commit on ${nightlyPreflight.branch} from origin and rebuilding Local MCP (nightly)...`
        );
        await stopRunningInstance(config);
        stoppedOldInstance = true;
        const nightlyRes = await executeNightlyGitUpdate({
          packageRoot: projectRoot,
          dataDir: config.dataDir,
          logsDir: config.logsDir,
          installMethod,
        });
        await clearLastBuildError(config.dataDir);
        console.log(
          `Successfully rebuilt Local MCP on ${nightlyRes.branch} (${nightlyRes.commitSha || 'latest'}). Starting updated daemon...`
        );
        await spawnFreshDaemon();
        return;
      }
      const checkRes = await checkForLatestRelease({
        currentVersion,
        dataDir: config.dataDir,
        bypassCache: true,
      });
      if (checkRes.error || !checkRes.release) {
        throw new Error(checkRes.error || 'Could not resolve latest release metadata.');
      }
      targetVersion = checkRes.release.version;
      if (!checkRes.updateAvailable && !config.updateTargetVersion) {
        console.log(`Local MCP is already up to date (v${currentVersion}).`);
        return;
      }
      const installMethod = detectInstallMethod(projectRoot);
      const preflight = await runUpdatePreflight({
        packageRoot: projectRoot,
        installMethod,
        release: checkRes.release,
        forceClean: Boolean(config.updateForceClean),
      });
      if (!preflight.ok) {
        throw new Error(preflight.message || `Pre-flight failed (${preflight.reason || 'unknown'}).`);
      }
      console.log(`Updating Local MCP v${currentVersion} -> v${checkRes.release.version} (${installMethod})...`);
      await stopRunningInstance(config);
      stoppedOldInstance = true;
      await executeUpdate({
        packageRoot: projectRoot,
        dataDir: config.dataDir,
        logsDir: config.logsDir,
        release: checkRes.release,
        installMethod,
        preflight,
        currentVersion,
      });
      await clearLastBuildError(config.dataDir);
      console.log(`Successfully updated Local MCP to v${checkRes.release.version}. Starting updated daemon...`);
      await spawnFreshDaemon();
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await writeLastUpdateError(config.dataDir, { targetVersion, message: msg }).catch(() => {});
      if (stoppedOldInstance) {
        console.error(`Update failed (${msg}). Attempting to restart previous Local MCP daemon...`);
        await spawnFreshDaemon().catch(() => {});
      }
      throw err;
    } finally {
      await releaseUpdateLock(config.dataDir);
    }
  }

  if (config.command === 'restart') {
    await stopRunningInstance(config);
    const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    console.log('Rebuilding project assets (scripts/build-assets.mjs)...');
    try {
      await runProjectBuild(projectRoot);
      await clearLastBuildError(config.dataDir);
    } catch (buildErr) {
      const typedErr = /** @type {Error & { exitCode?: number }} */ (buildErr);
      const msg = typedErr instanceof Error ? typedErr.message : String(buildErr);
      const exitCode = typeof typedErr?.exitCode === 'number' ? typedErr.exitCode : 1;
      console.warn(`Warning: asset build failed (${msg}). Proceeding with last-built assets.`);
      await writeLastBuildError(config.dataDir, { exitCode, message: msg }).catch(() => {});
    }
    if (!config.daemonChild) {
      const startArgv = rawArgv.map((a) => (a === 'restart' ? 'start' : a));
      await launchDaemon(config, startArgv);
      return;
    }
    // When invoked as the detached hidden restart worker (`--daemon-child`), fall through
    // and start the orchestrator directly in this process without spawning another child.
  }

  // Handle detached background daemon mode
  if (config.daemon && !config.daemonChild) {
    await launchDaemon(config, rawArgv);
    return;
  }

  if (config.pickFolder && !config.daemon && !config.daemonChild) {
    const { runFolderPickerTui } = await import('../src/shared/tui/index.js');
    const picked = await runFolderPickerTui({ initialMounts: config.services.folder.mounts });
    if (picked) {
      const normalized = picked.map((m) => ({
        name: path.basename(m.path),
        path: m.path,
        readOnly: m.readOnly,
      }));
      const store = new SettingsStore(config.configFile);
      await store.load();
      await store.update({ services: /** @type {any} */ ({ folder: { mounts: normalized } }) });
      config.services.folder.mounts = normalized;
    }
  }

  // Default: start
  const { LocalBrowserMcpOrchestrator } = await import('../src/shared/orchestrator.js');
  const orchestrator = new LocalBrowserMcpOrchestrator({ config });

  let exiting = false;
  /**
   * @param {string} reason
   * @param {number} [exitCode]
   */
  const handleShutdown = (reason, exitCode = 0) => {
    if (exiting) return;
    exiting = true;
    console.log(`\nReceived ${reason} — shutting down cleanly...`);
    const forceTimer = setTimeout(() => process.exit(exitCode), 15_000);
    forceTimer.unref?.();
    void orchestrator.stop().finally(() => {
      clearTimeout(forceTimer);
      process.exit(exitCode);
    });
  };

  process.on('SIGINT', () => handleShutdown('SIGINT', 0));
  process.on('SIGTERM', () => handleShutdown('SIGTERM', 0));
  process.on('SIGHUP', () => handleShutdown('SIGHUP', 0));
  if (process.platform === 'win32') {
    process.on('SIGBREAK', () => handleShutdown('SIGBREAK', 0));
  }
  process.on('uncaughtException', (err) => {
    console.error(`Uncaught exception: ${err.stack || err.message}`);
    handleShutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error(`Unhandled rejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
    handleShutdown('unhandledRejection', 1);
  });

  let snap;
  try {
    snap = await orchestrator.start();
  } catch (err) {
    await orchestrator.stop().catch(() => {});
    throw err;
  }
  if (config.tui && !config.daemon && !config.daemonChild && process.stdout.isTTY) {
    const { runTui } = await import('../src/shared/tui/index.js');
    await runTui({
      port: orchestrator.dashboard.getPort(),
      onQuit: () => handleShutdown('TUI quit', 0),
    });
    return;
  }
  printReadyBanner(snap, null, config.daemonChild);
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
