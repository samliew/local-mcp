// @ts-check
/**
 * Interactive CLI onboarding wizard (`local-mcp init`).
 *
 * Uses `@clack/prompts` for interactive TTY sessions and supports `--non-interactive`
 * / `--yes` scripted setups with automatic non-TTY detection so CI/scripts never hang.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import * as clack from '@clack/prompts';
import { validateMountPathSafety } from './path-safety.js';

const execFileAsync = promisify(execFile);

/**
 * @typedef {Object} DetectedEnvironment
 * @property {string} nodeVersion
 * @property {boolean} tailscaleAvailable
 * @property {boolean} cloudflaredAvailable
 * @property {boolean} ollamaRunning
 * @property {boolean} lmStudioRunning
 * @property {boolean} meshcentralInstalled
 * @property {boolean} mdmInstalled
 */

/**
 * Checks whether a CLI binary responds to `--version` / `version`.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @returns {Promise<boolean>}
 */
async function probeCommand(cmd, args) {
  try {
    await execFileAsync(cmd, args, { timeout: 2500, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether a loopback HTTP endpoint responds within 1.5 s.
 *
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function probeHttpOk(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Non-destructively probes the local environment for optional tools and sidecars.
 *
 * @param {{
 *   dataDir?: string,
 *   meshcentralDir?: string,
 *   mdmBinDir?: string,
 *   probeCmd?: (cmd: string, args: string[]) => Promise<boolean>,
 *   probeUrl?: (url: string) => Promise<boolean>,
 *   existsFn?: (p: string) => boolean,
 * }} [opts]
 * @returns {Promise<DetectedEnvironment>}
 */
export async function detectEnvironment(opts = {}) {
  const probeCmd = opts.probeCmd ?? probeCommand;
  const probeUrl = opts.probeUrl ?? probeHttpOk;
  const existsFn = opts.existsFn ?? existsSync;

  const [tailscaleAvailable, cloudflaredAvailable, ollamaRunning, lmStudioRunning] = await Promise.all([
    probeCmd('tailscale', ['version']),
    probeCmd('cloudflared', ['--version']),
    probeUrl('http://127.0.0.1:11434/api/tags'),
    probeUrl('http://127.0.0.1:1234/v1/models'),
  ]);

  const meshcentralInstalled = Boolean(
    opts.meshcentralDir && existsFn(path.join(opts.meshcentralDir, 'meshcentral-data', 'config.json'))
  );
  const mdmInstalled = Boolean(opts.mdmBinDir && existsFn(opts.mdmBinDir));

  return {
    nodeVersion: process.version,
    tailscaleAvailable,
    cloudflaredAvailable,
    ollamaRunning,
    lmStudioRunning,
    meshcentralInstalled,
    mdmInstalled,
  };
}

/**
 * Builds the `SettingsStore.update(...)` patch from wizard selections without
 * clobbering existing secrets/tokens unless `reset` is true.
 *
 * @param {{
 *   enabledServices: string[],
 *   mountPaths: string[],
 *   readOnlyMode: boolean,
 *   exposureMode: 'local-only' | 'tailscale-funnel' | 'cloudflare-tunnel',
 *   llmProvider?: 'auto' | 'ollama' | 'lmstudio' | 'none',
 *   existingServices?: Record<string, Record<string, unknown>>,
 *   reset?: boolean,
 * }} choices
 * @returns {Record<string, unknown>}
 */
export function buildInitSettingsPatch(choices) {
  const enabledSet = new Set(choices.enabledServices);
  const serviceIds = ['browser', 'folder', 'terminal', 'desktop', 'download', 'connector', 'db', 'automation'];
  /** @type {Record<string, Record<string, unknown>>} */
  const services = {};

  for (const id of serviceIds) {
    const prev = !choices.reset && choices.existingServices?.[id] ? { ...choices.existingServices[id] } : {};
    services[id] = {
      ...prev,
      enabled: enabledSet.has(id),
    };
  }

  if (choices.mountPaths.length > 0) {
    const validatedMounts = [];
    for (const rawPath of choices.mountPaths) {
      const check = validateMountPathSafety(rawPath);
      if (!check.safe) {
        throw new Error(`Unsafe mount path "${rawPath}": ${check.reason || 'blocked by path safety guard'}`);
      }
      const resolved = path.resolve(rawPath);
      validatedMounts.push({
        name: path.basename(resolved) || 'workspace',
        path: resolved,
        readOnly: choices.readOnlyMode,
      });
    }
    services.folder.mounts = validatedMounts;
  }

  const tunnelMode =
    choices.exposureMode === 'tailscale-funnel'
      ? 'tailscale'
      : choices.exposureMode === 'cloudflare-tunnel'
        ? 'cloudflare'
        : 'none';

  /** @type {Record<string, unknown>} */
  const patch = {
    readOnlyMode: Boolean(choices.readOnlyMode),
    funnelEnabled: choices.exposureMode === 'tailscale-funnel',
    tunnel: {
      mode: tunnelMode,
    },
    services,
  };

  if (choices.llmProvider === 'none') {
    patch.agentEnabled = false;
  } else if (choices.llmProvider && choices.llmProvider !== 'auto') {
    patch.agentEnabled = true;
    patch.llmProvider = choices.llmProvider;
  }

  return patch;
}

/**
 * Runs the `local-mcp init` onboarding wizard.
 *
 * @param {{
 *   config: { dataDir?: string, meshcentralDir?: string, mdmBinDir?: string, configFile?: string, services?: Record<string, Record<string, unknown>> },
 *   settingsStore: { load: () => Promise<Record<string, unknown>>, update: (patch: Record<string, unknown>) => Promise<unknown> },
 *   nonInteractive?: boolean,
 *   yes?: boolean,
 *   reset?: boolean,
 *   isTTY?: boolean,
 *   detectEnvFn?: () => Promise<DetectedEnvironment>,
 *   promptApi?: typeof clack,
 *   stdout?: (line: string) => void,
 * }} opts
 * @returns {Promise<{ ok: boolean, cancelled?: boolean, env: DetectedEnvironment, patch: Record<string, unknown> | null }>}
 */
export async function runInitWizard(opts) {
  const stdout = opts.stdout ?? ((line) => console.log(line));
  const isTTY = opts.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const nonInteractive = Boolean(opts.nonInteractive || opts.yes);
  const env = opts.detectEnvFn
    ? await opts.detectEnvFn()
    : await detectEnvironment({
        dataDir: opts.config.dataDir,
        meshcentralDir: opts.config.meshcentralDir,
        mdmBinDir: opts.config.mdmBinDir,
      });

  const existing = /** @type {Record<string, unknown>} */ ((await opts.settingsStore.load()) ?? {});
  const existingServices = /** @type {Record<string, Record<string, unknown>> | undefined} */ (existing.services);

  // Auto-detect non-TTY stdin so scripted runs never hang
  if (!isTTY && !nonInteractive) {
    throw new Error(
      'Non-interactive terminal detected. Re-run `local-mcp init --yes` (or `--non-interactive`) to apply defaults without prompts.'
    );
  }

  if (nonInteractive) {
    const defaultExposure = env.tailscaleAvailable ? 'tailscale-funnel' : 'local-only';
    const patch = buildInitSettingsPatch({
      enabledServices: ['browser', 'folder'],
      mountPaths: [],
      readOnlyMode: false,
      exposureMode: defaultExposure,
      llmProvider: env.ollamaRunning ? 'ollama' : env.lmStudioRunning ? 'lmstudio' : 'auto',
      existingServices,
      reset: opts.reset,
    });
    await opts.settingsStore.update(patch);
    stdout(`Initialized local-mcp configuration (${defaultExposure}; services: browser, folder).`);
    return { ok: true, env, patch };
  }

  const p = opts.promptApi ?? clack;
  p.intro('local-mcp — Interactive Setup Wizard');
  p.note(
    [
      `Node.js       : ${env.nodeVersion}`,
      `Tailscale CLI : ${env.tailscaleAvailable ? 'detected' : 'not found'}`,
      `cloudflared   : ${env.cloudflaredAvailable ? 'detected' : 'not found'}`,
      `Ollama        : ${env.ollamaRunning ? 'running (127.0.0.1:11434)' : 'not running'}`,
      `LM Studio     : ${env.lmStudioRunning ? 'running (127.0.0.1:1234)' : 'not running'}`,
      `MeshCentral   : ${env.meshcentralInstalled ? 'installed' : 'optional'}`,
      `MDM sidecar   : ${env.mdmInstalled ? 'installed' : 'optional'}`,
    ].join('\n'),
    'Detected Environment'
  );

  const selectedServices = await p.multiselect({
    message: 'Select services to enable:',
    options: [
      { value: 'browser', label: 'Local Browser', hint: 'Playwright automation' },
      { value: 'folder', label: 'Local Folder', hint: 'Mounted workspaces, ripgrep, git, PDF/docs' },
      { value: 'terminal', label: 'Local Terminal', hint: 'Interactive PTY & shell presets' },
      { value: 'desktop', label: 'Local Desktop', hint: 'Screenshots, OCR, native input, MeshCentral' },
      { value: 'download', label: 'Local Download', hint: 'MDM download sidecar' },
      { value: 'connector', label: 'Local Connector', hint: 'Authenticated APIs, webhooks & external MCP' },
      { value: 'db', label: 'Local Database', hint: 'SQLite, PostgreSQL, MySQL, DuckDB, Redis' },
      { value: 'automation', label: 'Local Automation', hint: 'Cross-service DAG workflows & cron scheduler' },
    ],
    initialValues: ['browser', 'folder'],
    required: true,
  });
  if (p.isCancel(selectedServices)) {
    p.cancel('Setup cancelled.');
    return { ok: false, cancelled: true, env, patch: null };
  }

  /** @type {string[]} */
  const mountPaths = [];
  if (Array.isArray(selectedServices) && selectedServices.includes('folder')) {
    const mountInput = await p.text({
      message: 'Initial folder to mount (optional, leave blank to configure later):',
      placeholder: process.cwd(),
      validate(val) {
        if (!val || !val.trim()) return undefined;
        const check = validateMountPathSafety(val.trim());
        return check.safe ? undefined : check.reason || 'Path is blocked for safety.';
      },
    });
    if (p.isCancel(mountInput)) {
      p.cancel('Setup cancelled.');
      return { ok: false, cancelled: true, env, patch: null };
    }
    if (typeof mountInput === 'string' && mountInput.trim()) {
      mountPaths.push(mountInput.trim());
    }
  }

  const readOnlyMode = await p.confirm({
    message: 'Start in Global Read-Only Mode? (blocks all mutating tools until disabled)',
    initialValue: false,
  });
  if (p.isCancel(readOnlyMode)) {
    p.cancel('Setup cancelled.');
    return { ok: false, cancelled: true, env, patch: null };
  }

  const exposureMode = await p.select({
    message: 'How should MCP clients reach local-mcp?',
    options: [
      { value: 'local-only', label: 'Localhost only (127.0.0.1)', hint: 'Safest default for local AI clients' },
      {
        value: 'tailscale-funnel',
        label: 'Tailscale Funnel',
        hint: env.tailscaleAvailable ? 'CLI detected' : 'requires Tailscale',
      },
      {
        value: 'cloudflare-tunnel',
        label: 'Cloudflare Tunnel',
        hint: env.cloudflaredAvailable ? 'cloudflared detected' : 'requires cloudflared',
      },
    ],
    initialValue: env.tailscaleAvailable ? 'tailscale-funnel' : 'local-only',
  });
  if (p.isCancel(exposureMode)) {
    p.cancel('Setup cancelled.');
    return { ok: false, cancelled: true, env, patch: null };
  }

  const llmProvider = await p.select({
    message: 'Task Agent LLM provider:',
    options: [
      { value: 'auto', label: 'Auto-detect (Ollama / LM Studio / configured cloud)' },
      { value: 'ollama', label: 'Ollama (127.0.0.1:11434)', hint: env.ollamaRunning ? 'running' : 'offline' },
      { value: 'lmstudio', label: 'LM Studio (127.0.0.1:1234)', hint: env.lmStudioRunning ? 'running' : 'offline' },
      { value: 'none', label: 'Disable Task Agent LLM' },
    ],
    initialValue: env.ollamaRunning ? 'ollama' : env.lmStudioRunning ? 'lmstudio' : 'auto',
  });
  if (p.isCancel(llmProvider)) {
    p.cancel('Setup cancelled.');
    return { ok: false, cancelled: true, env, patch: null };
  }

  const patch = buildInitSettingsPatch({
    enabledServices: /** @type {string[]} */ (selectedServices),
    mountPaths,
    readOnlyMode: Boolean(readOnlyMode),
    exposureMode: /** @type {'local-only' | 'tailscale-funnel' | 'cloudflare-tunnel'} */ (exposureMode),
    llmProvider: /** @type {'auto' | 'ollama' | 'lmstudio' | 'none'} */ (llmProvider),
    existingServices,
    reset: opts.reset,
  });

  await opts.settingsStore.update(patch);
  p.outro('Configuration saved! Run `local-mcp start` or `local-mcp client-config claude-desktop` next.');
  return { ok: true, env, patch };
}
