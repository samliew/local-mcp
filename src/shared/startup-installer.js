// @ts-check
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  encodePowerShellCommand,
  escapePowerShellSingleQuoted,
  getSystemPowerShellPath,
  runElevated,
} from './elevation.js';

export const ELEVATED_WORKER_TASK_NAME = 'LocalMCP-ElevatedWorker';

/** @type {readonly string[]} */
export const DEFAULT_WORKER_POLICY_CAPABILITIES = Object.freeze([
  'desktop.input',
  'desktop.window',
  'desktop.meshagent',
]);

/** @type {readonly string[]} */
export const ALL_WORKER_CAPABILITIES = Object.freeze([
  'desktop.input',
  'desktop.window',
  'desktop.meshagent',
  'terminal.exec',
  'terminal.pty',
]);

const VALID_CAPABILITY_SET = new Set(ALL_WORKER_CAPABILITIES);
const CONTROL_CHAR_RE = /[\r\n\0]/;

/**
 * @typedef {Object} WorkerPolicyConfig
 * @property {number} version
 * @property {string} nodePath
 * @property {string} workerScriptPath
 * @property {string[]} maxCapabilities
 * @property {string} updatedAt
 */

/**
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: { timeout?: number, windowsHide?: boolean, maxBuffer?: number, shell?: boolean }
 * ) => Promise<{ stdout?: string, stderr?: string }>} StartupExecFn
 */

/** @type {StartupExecFn} */
const defaultExecFile = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        shell: false,
        windowsHide: options.windowsHide ?? true,
        timeout: options.timeout ?? 15_000,
        maxBuffer: options.maxBuffer ?? 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });

/**
 * Resolves the Windows per-user Startup folder path (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getWindowsStartupDir(env = process.env) {
  const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

/**
 * Returns the canonical path to the Admin-only elevated worker policy ceiling file
 * (`%ProgramData%\local-mcp\worker-policy.json`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getWorkerPolicyPath(env = process.env) {
  const programData = String(env.ProgramData || env.ALLUSERSPROFILE || 'C:\\ProgramData').trim() || 'C:\\ProgramData';
  return path.win32.join(programData, 'local-mcp', 'worker-policy.json');
}

/**
 * Reads and validates the Admin-only `worker-policy.json` ceiling file.
 * Returns `null` when absent, unreadable, or malformed.
 *
 * @param {{ policyPath?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<WorkerPolicyConfig | null>}
 */
export async function readWorkerPolicy(options = {}) {
  const policyPath = options.policyPath || getWorkerPolicyPath(options.env);
  try {
    const raw = (await readFile(policyPath, 'utf8')).replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const nodePath = typeof parsed.nodePath === 'string' ? parsed.nodePath.trim() : '';
    const workerScriptPath = typeof parsed.workerScriptPath === 'string' ? parsed.workerScriptPath.trim() : '';
    if (!nodePath || !workerScriptPath || CONTROL_CHAR_RE.test(nodePath) || CONTROL_CHAR_RE.test(workerScriptPath)) {
      return null;
    }
    const rawCaps = Array.isArray(parsed.maxCapabilities) ? parsed.maxCapabilities : [];
    const maxCapabilities = Array.from(
      new Set(rawCaps.filter((c) => typeof c === 'string' && VALID_CAPABILITY_SET.has(c)))
    );
    if (maxCapabilities.length === 0) return null;
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      nodePath,
      workerScriptPath,
      maxCapabilities,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * Returns whether Windows login autostart is supported on this platform and currently installed.
 *
 * @param {{ startupDir?: string, platform?: NodeJS.Platform }} [options]
 * @returns {{ supported: boolean, enabled: boolean, scriptPath: string }}
 */
export function getWindowsStartupStatus(options = {}) {
  const platform = options.platform ?? process.platform;
  const supported = platform === 'win32' || Boolean(options.startupDir);
  if (!supported) {
    return { supported: false, enabled: false, scriptPath: '' };
  }
  const startupDir = options.startupDir ?? getWindowsStartupDir();
  const scriptPath = path.join(startupDir, 'LocalMCP.vbs');
  return {
    supported: true,
    enabled: existsSync(scriptPath),
    scriptPath,
  };
}

/**
 * Escapes a string for safe inclusion inside a VBScript double-quoted string literal.
 *
 * @param {string} val
 * @returns {string}
 */
function vbsEscape(val) {
  return val.replace(/"/g, '""');
}

/**
 * Generates a hidden-window VBScript launcher for Windows Startup that invokes
 * `node <cliScript> start --daemon [extraFlags]` without flashing a console window.
 *
 * @param {{ nodeBin: string, cliScript: string, extraArgs?: string[] }} options
 * @returns {string}
 */
export function buildStartupVbsContent(options) {
  const extraArgs = options.extraArgs ?? [];
  for (const val of [options.nodeBin, options.cliScript, ...extraArgs]) {
    if (CONTROL_CHAR_RE.test(val)) {
      throw new Error('Startup launcher arguments must not contain newline or NUL characters.');
    }
  }
  /** @param {string} val */
  const escapeQuotedWin = (val) => `"${val.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  const quoteWinArg = (/** @type {string} */ arg) => {
    if (arg === '') return '""';
    if (!/[\s"\\]/.test(arg)) return arg;
    return escapeQuotedWin(arg);
  };
  const args = ['start', '--daemon', ...extraArgs.map(quoteWinArg)];
  const quotedCmd = [escapeQuotedWin(options.nodeBin), escapeQuotedWin(options.cliScript), ...args].join(' ');
  return [
    "' Auto-generated by local-mcp install-startup",
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run "${vbsEscape(quotedCmd)}", 0, False`,
    '',
  ].join('\r\n');
}

/**
 * Installs a per-user Windows login autostart launcher (`LocalMCP.vbs`, no admin UAC required).
 * Starts in `--daemon` mode with Tailscale Funnel ON by default (pass `extraArgs: ['--no-funnel']` to keep local-only).
 *
 * @param {{ cliScript: string, nodeBin?: string, extraArgs?: string[], startupDir?: string }} options
 * @returns {Promise<{ scriptPath: string }>}
 */
export async function installWindowsStartup(options) {
  if (process.platform !== 'win32' && !options.startupDir) {
    throw new Error('install-startup is currently supported on Windows (win32) only.');
  }
  const startupDir = options.startupDir ?? getWindowsStartupDir();
  await mkdir(startupDir, { recursive: true });
  const scriptPath = path.join(startupDir, 'LocalMCP.vbs');
  const content = buildStartupVbsContent({
    nodeBin: options.nodeBin ?? process.execPath,
    cliScript: path.resolve(options.cliScript),
    extraArgs: options.extraArgs ?? [],
  });
  await writeFile(scriptPath, content, 'utf8');
  return { scriptPath };
}

/**
 * Removes the per-user Windows login autostart launcher if present.
 *
 * @param {{ startupDir?: string }} [options]
 * @returns {Promise<{ removed: boolean, scriptPath: string }>}
 */
export async function uninstallWindowsStartup(options = {}) {
  const startupDir = options.startupDir ?? getWindowsStartupDir();
  const scriptPath = path.join(startupDir, 'LocalMCP.vbs');
  if (!existsSync(scriptPath)) {
    return { removed: false, scriptPath };
  }
  await unlink(scriptPath);
  return { removed: true, scriptPath };
}

/**
 * Queries whether the opt-in `LocalMCP-ElevatedWorker` Windows Scheduled Task and its
 * Admin-only policy ceiling (`worker-policy.json`) are installed.
 *
 * @param {{
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   policyPath?: string,
 *   taskName?: string,
 *   execFileFn?: StartupExecFn,
 * }} [options]
 * @returns {Promise<{
 *   supported: boolean,
 *   installed: boolean,
 *   taskName: string,
 *   policyPath: string,
 *   maxCapabilities: string[],
 *   allowElevatedTerminal: boolean,
 * }>}
 */
export async function getElevatedWorkerTaskStatus(options = {}) {
  const platform = options.platform ?? process.platform;
  const taskName = options.taskName || ELEVATED_WORKER_TASK_NAME;
  const policyPath = options.policyPath || getWorkerPolicyPath(options.env);
  if (platform !== 'win32') {
    return {
      supported: false,
      installed: false,
      taskName,
      policyPath,
      maxCapabilities: [],
      allowElevatedTerminal: false,
    };
  }
  const execFileFn = options.execFileFn ?? defaultExecFile;
  /** @type {boolean} */
  let taskExists;
  try {
    await execFileFn('schtasks.exe', ['/Query', '/TN', taskName, '/FO', 'LIST'], {
      timeout: 10_000,
      windowsHide: true,
      shell: false,
    });
    taskExists = true;
  } catch {
    taskExists = false;
  }
  const policy = await readWorkerPolicy({ policyPath, env: options.env });
  const maxCapabilities = policy?.maxCapabilities ?? [];
  return {
    supported: true,
    installed: taskExists && policy !== null,
    taskName,
    policyPath,
    maxCapabilities,
    allowElevatedTerminal: maxCapabilities.includes('terminal.exec') || maxCapabilities.includes('terminal.pty'),
  };
}

/**
 * Builds the PowerShell script used during one-time elevated registration of
 * `LocalMCP-ElevatedWorker` and its Admin-only `worker-policy.json`.
 *
 * @param {{
 *   nodePath: string,
 *   workerScriptPath: string,
 *   policyPath: string,
 *   taskName?: string,
 *   maxCapabilities: string[],
 * }} opts
 * @returns {string}
 */
export function buildElevatedWorkerTaskInstallScript(opts) {
  const taskName = opts.taskName || ELEVATED_WORKER_TASK_NAME;
  for (const val of [opts.nodePath, opts.workerScriptPath, opts.policyPath, taskName]) {
    if (!val || CONTROL_CHAR_RE.test(val)) {
      throw new Error('Invalid control character or empty value in elevated worker task setup.');
    }
  }
  const policyDir = path.win32.dirname(opts.policyPath);
  const policyJson = JSON.stringify(
    {
      version: 1,
      nodePath: opts.nodePath,
      workerScriptPath: opts.workerScriptPath,
      maxCapabilities: opts.maxCapabilities,
      updatedAt: new Date().toISOString(),
    },
    null,
    2
  );
  const policyB64 = Buffer.from(policyJson, 'utf8').toString('base64');
  const workerArg = `"${opts.workerScriptPath.replace(/"/g, '\\"')}" --scheduled-task`;

  return [
    "$ErrorActionPreference = 'Stop'",
    `$policyDir = ${escapePowerShellSingleQuoted(policyDir)}`,
    `$policyPath = ${escapePowerShellSingleQuoted(opts.policyPath)}`,
    'New-Item -ItemType Directory -Force -Path $policyDir | Out-Null',
    `[IO.File]::WriteAllBytes($policyPath, [Convert]::FromBase64String(${escapePowerShellSingleQuoted(policyB64)}))`,
    '& icacls.exe $policyDir /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" | Out-Null',
    '& icacls.exe $policyPath /inheritance:r /grant:r "*S-1-5-32-544:F" "*S-1-5-18:F" "*S-1-5-32-545:R" | Out-Null',
    `$action = New-ScheduledTaskAction -Execute ${escapePowerShellSingleQuoted(opts.nodePath)} -Argument ${escapePowerShellSingleQuoted(workerArg)}`,
    '$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Highest',
    '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 0) -MultipleInstances IgnoreNew',
    `Register-ScheduledTask -TaskName ${escapePowerShellSingleQuoted(taskName)} -Action $action -Principal $principal -Settings $settings -Force | Out-Null`,
  ].join('\n');
}

/**
 * Registers the opt-in on-demand `LocalMCP-ElevatedWorker` Windows Scheduled Task and writes
 * the Admin-only `worker-policy.json` ceiling using a single elevated UAC prompt.
 *
 * @param {{
 *   workerScriptPath: string,
 *   nodePath?: string,
 *   allowElevatedTerminal?: boolean,
 *   policyPath?: string,
 *   taskName?: string,
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   runElevatedFn?: typeof runElevated,
 * }} options
 * @returns {Promise<{
 *   ok: boolean,
 *   taskName: string,
 *   policyPath: string,
 *   maxCapabilities: string[],
 *   errorKind?: import('./elevation.js').ElevationErrorKind,
 *   stderr?: string,
 *   manualCommand?: string,
 * }>}
 */
export async function installElevatedWorkerTask(options) {
  const platform = options.platform ?? process.platform;
  const taskName = options.taskName || ELEVATED_WORKER_TASK_NAME;
  const policyPath = options.policyPath || getWorkerPolicyPath(options.env);
  if (platform !== 'win32') {
    throw new Error('installElevatedWorkerTask is supported on Windows (win32) only.');
  }
  const nodePath = options.nodePath || process.execPath;
  const workerScriptPath = path.win32.resolve(options.workerScriptPath);
  const maxCapabilities = options.allowElevatedTerminal
    ? [...ALL_WORKER_CAPABILITIES]
    : [...DEFAULT_WORKER_POLICY_CAPABILITIES];
  const script = buildElevatedWorkerTaskInstallScript({
    nodePath,
    workerScriptPath,
    policyPath,
    taskName,
    maxCapabilities,
  });
  const psPath = getSystemPowerShellPath(options.env);
  const runFn = options.runElevatedFn ?? runElevated;
  const res = await runFn(
    {
      kind: 'exec_binary',
      filePath: psPath,
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
    },
    { platform, env: options.env }
  );
  return {
    ok: res.ok,
    taskName,
    policyPath,
    maxCapabilities,
    ...(res.errorKind ? { errorKind: res.errorKind } : {}),
    ...(res.stderr ? { stderr: res.stderr } : {}),
    ...(res.manualCommand ? { manualCommand: res.manualCommand } : {}),
  };
}

/**
 * Unregisters the `LocalMCP-ElevatedWorker` Windows Scheduled Task and removes
 * the Admin-only `worker-policy.json` file.
 *
 * @param {{
 *   policyPath?: string,
 *   taskName?: string,
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   runElevatedFn?: typeof runElevated,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   taskName: string,
 *   policyPath: string,
 *   errorKind?: import('./elevation.js').ElevationErrorKind,
 *   stderr?: string,
 * }>}
 */
export async function uninstallElevatedWorkerTask(options = {}) {
  const platform = options.platform ?? process.platform;
  const taskName = options.taskName || ELEVATED_WORKER_TASK_NAME;
  const policyPath = options.policyPath || getWorkerPolicyPath(options.env);
  if (platform !== 'win32') {
    throw new Error('uninstallElevatedWorkerTask is supported on Windows (win32) only.');
  }
  if (CONTROL_CHAR_RE.test(taskName) || CONTROL_CHAR_RE.test(policyPath)) {
    throw new Error('Invalid control character in elevated worker task removal.');
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `Unregister-ScheduledTask -TaskName ${escapePowerShellSingleQuoted(taskName)} -Confirm:$false -ErrorAction SilentlyContinue`,
    `$policyPath = ${escapePowerShellSingleQuoted(policyPath)}`,
    'if (Test-Path -LiteralPath $policyPath) { Remove-Item -LiteralPath $policyPath -Force }',
  ].join('\n');
  const psPath = getSystemPowerShellPath(options.env);
  const runFn = options.runElevatedFn ?? runElevated;
  const res = await runFn(
    {
      kind: 'exec_binary',
      filePath: psPath,
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
    },
    { platform, env: options.env }
  );
  return {
    ok: res.ok,
    taskName,
    policyPath,
    ...(res.errorKind ? { errorKind: res.errorKind } : {}),
    ...(res.stderr ? { stderr: res.stderr } : {}),
  };
}
