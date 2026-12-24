// @ts-check
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SERVICE_NAME_RE = /^[A-Za-z0-9 _.-]{1,64}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 1024 * 1024;

/**
 * @typedef {'cancelled' | 'policy_blocked' | 'non_interactive' | 'password_required' | 'access_denied' | 'failed'} ElevationErrorKind
 */

/**
 * @typedef {'direct' | 'runas' | 'sudo-n' | 'pkexec' | 'osascript' | 'none'} ElevationMethod
 */

/**
 * @typedef {{ kind: 'start_service', serviceName: string } | { kind: 'exec_binary', filePath: string, args?: string[], allowedDirs?: string[] }} ElevationSpec
 */

/**
 * @typedef {Object} ElevationResult
 * @property {boolean} ok
 * @property {ElevationMethod} method
 * @property {number | null} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {ElevationErrorKind} [errorKind]
 * @property {string} manualCommand
 * @property {string[]} steps
 */

/**
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: { timeout?: number, windowsHide?: boolean, maxBuffer?: number, shell?: boolean }
 * ) => Promise<{ stdout?: string, stderr?: string }>} ElevationExecFn
 */

/**
 * @typedef {Object} ElevationOptions
 * @property {NodeJS.Platform} [platform]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {ElevationExecFn} [execFileFn]
 * @property {() => number} [geteuidFn]
 * @property {string} [tmpDir]
 * @property {boolean} [windowStyleHidden]
 * @property {number} [timeoutMs]
 * @property {(p: string) => Promise<{ isSymbolicLink: () => boolean, isFile: () => boolean }>} [lstatFn]
 * @property {(p: string) => Promise<string>} [realpathFn]
 */

/**
 * Default `execFile` wrapper forcing `shell: false` and `windowsHide: true`.
 *
 * @type {ElevationExecFn}
 */
const defaultExecFile = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        shell: false,
        windowsHide: options.windowsHide ?? true,
        timeout: options.timeout ?? DEFAULT_EXEC_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? MAX_BUFFER_BYTES,
      },
      (err, stdout, stderr) => {
        if (err) {
          const enriched = /** @type {Error & { stdout?: string, stderr?: string }} */ (err);
          enriched.stdout = String(stdout ?? '');
          enriched.stderr = String(stderr ?? '');
          reject(enriched);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });

/**
 * Returns the canonical absolute path to Windows PowerShell 5.1 (`System32`),
 * avoiding `PATH` hijacking.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getSystemPowerShellPath(env = process.env) {
  const root = String(env.SystemRoot || env.WINDIR || 'C:\\Windows').trim() || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * Encodes a PowerShell script as UTF-16LE Base64 for `-EncodedCommand`.
 *
 * @param {string} script
 * @returns {string}
 */
export function encodePowerShellCommand(script) {
  return Buffer.from(String(script ?? ''), 'utf16le').toString('base64');
}

/**
 * Wraps a value as a safe PowerShell single-quoted string literal (`'...'`).
 * Rejects CR, LF, and NUL characters.
 *
 * @param {string} value
 * @returns {string}
 */
export function escapePowerShellSingleQuoted(value) {
  const str = String(value ?? '');
  if (CONTROL_CHAR_RE.test(str)) {
    throw new Error('Invalid control character in PowerShell argument.');
  }
  return `'${str.replace(/'/g, "''")}'`;
}

/**
 * Wraps a value as a safe POSIX single-quoted string literal (`'...'`).
 * Rejects CR, LF, and NUL characters.
 *
 * @param {string} value
 * @returns {string}
 */
export function escapePosixSingleQuoted(value) {
  const str = String(value ?? '');
  if (CONTROL_CHAR_RE.test(str)) {
    throw new Error('Invalid control character in POSIX argument.');
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

/**
 * Wraps a value as a safe AppleScript double-quoted string literal (`"..."`).
 * Rejects CR, LF, and NUL characters and escapes backslashes and double quotes.
 *
 * @param {string} value
 * @returns {string}
 */
export function escapeAppleScriptDoubleQuoted(value) {
  const str = String(value ?? '');
  if (CONTROL_CHAR_RE.test(str)) {
    throw new Error('Invalid control character in AppleScript argument.');
  }
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Checks whether the current process already holds administrative / root privileges.
 *
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, execFileFn?: ElevationExecFn, geteuidFn?: () => number }} [opts]
 * @returns {Promise<boolean>}
 */
export async function isElevated(opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    const geteuid = opts.geteuidFn ?? (typeof process.geteuid === 'function' ? () => process.geteuid?.() ?? -1 : null);
    if (!geteuid) return false;
    try {
      return geteuid() === 0;
    } catch {
      return false;
    }
  }

  const execFileFn = opts.execFileFn ?? defaultExecFile;
  const psPath = getSystemPowerShellPath(opts.env ?? process.env);
  const script =
    '[bool]([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)';
  try {
    const res = await execFileFn(
      psPath,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: MAX_BUFFER_BYTES, shell: false }
    );
    return /^\s*true\s*$/i.test(String(res?.stdout ?? ''));
  } catch {
    return false;
  }
}

/**
 * Checks whether the current session can display an interactive OS elevation prompt.
 *
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, execFileFn?: ElevationExecFn }} [opts]
 * @returns {Promise<boolean>}
 */
export async function isInteractiveSession(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const execFileFn = opts.execFileFn ?? defaultExecFile;

  if (platform === 'win32') {
    const psPath = getSystemPowerShellPath(env);
    const script =
      '[bool]([Environment]::UserInteractive -and ([Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0))';
    try {
      const res = await execFileFn(
        psPath,
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
        { timeout: PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: MAX_BUFFER_BYTES, shell: false }
      );
      return /^\s*true\s*$/i.test(String(res?.stdout ?? ''));
    } catch {
      return false;
    }
  }

  if (platform === 'darwin') {
    try {
      const res = await execFileFn('launchctl', ['managername'], {
        timeout: PROBE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: MAX_BUFFER_BYTES,
        shell: false,
      });
      return String(res?.stdout ?? '').trim() === 'Aqua';
    } catch {
      return false;
    }
  }

  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * Extracts a numeric exit or native error code from an unknown error.
 *
 * @param {unknown} err
 * @param {number | null | undefined} exitCode
 * @returns {number | null}
 */
function extractNumericCode(err, exitCode) {
  if (typeof exitCode === 'number' && Number.isFinite(exitCode)) return exitCode;
  if (err && typeof err === 'object') {
    const rec = /** @type {{ nativeErrorCode?: unknown, code?: unknown }} */ (err);
    if (typeof rec.nativeErrorCode === 'number' && Number.isFinite(rec.nativeErrorCode)) return rec.nativeErrorCode;
    if (typeof rec.code === 'number' && Number.isFinite(rec.code)) return rec.code;
  }
  return null;
}

/**
 * Classifies an OS elevation failure without matching bare `1223` substrings.
 *
 * @param {unknown} err
 * @param {number | null | undefined} [exitCode]
 * @param {string} [stderr]
 * @returns {ElevationErrorKind}
 */
export function classifyElevationError(err, exitCode = null, stderr = '') {
  const errObj =
    err && typeof err === 'object'
      ? /** @type {{ code?: unknown, message?: unknown, stderr?: unknown }} */ (err)
      : null;
  const numericCode = extractNumericCode(err, exitCode);
  const strCode = typeof errObj?.code === 'string' ? errObj.code.toUpperCase() : '';
  const message =
    err instanceof Error ? err.message : typeof errObj?.message === 'string' ? errObj.message : err ? String(err) : '';
  const combined = `${message}\n${stderr || ''}\n${typeof errObj?.stderr === 'string' ? errObj.stderr : ''}`;

  if (/non[-_ ]interactive|session\s*0|no\s+tty|cannot\s+display|no\s+display/i.test(combined)) {
    return 'non_interactive';
  }
  if (/a\s+password\s+is\s+required|password\s+is\s+required|no\s+askpass/i.test(combined)) {
    return 'password_required';
  }
  if (
    numericCode === 1223 ||
    numericCode === -128 ||
    numericCode === 126 ||
    /\b(?:error\s+1223|win32.*1223|0x800704c7|user\s+canceled\s+altogether)\b/i.test(combined) ||
    /\b(?:canceled|cancelled)\s+by\s+(?:the\s+)?user\b/i.test(combined) ||
    /operation\s+was\s+(?:canceled|cancelled)/i.test(combined)
  ) {
    return 'cancelled';
  }
  if (
    numericCode === 1260 ||
    /\b(?:error\s+1260|win32.*1260|0x800704ec|blocked\s+by\s+group\s+policy|group\s+policy)\b/i.test(combined)
  ) {
    return 'policy_blocked';
  }
  if (
    numericCode === 5 ||
    numericCode === 740 ||
    numericCode === 127 ||
    strCode === 'EPERM' ||
    strCode === 'EACCES' ||
    /\b(?:access\s+is\s+denied|permission\s+denied|operation\s+not\s+permitted|requires\s+elevation|elevation\s+is\s+required|0x80070005|0x800702e4|not\s+authorized)\b/i.test(
      combined
    )
  ) {
    return 'access_denied';
  }
  return 'failed';
}

/**
 * Validates an {@link ElevationSpec} and rejects malformed service names or control characters.
 *
 * @param {ElevationSpec} spec
 */
function validateSpec(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new Error('Elevation spec is required.');
  }
  if (spec.kind === 'start_service') {
    const name = String(spec.serviceName ?? '');
    if (!SERVICE_NAME_RE.test(name)) {
      throw new Error(`Invalid service name "${name}".`);
    }
    return;
  }
  if (spec.kind === 'exec_binary') {
    const filePath = String(spec.filePath ?? '').trim();
    if (!filePath || CONTROL_CHAR_RE.test(filePath)) {
      throw new Error('Invalid executable path for elevation.');
    }
    if (spec.args) {
      for (const arg of spec.args) {
        if (typeof arg !== 'string' || CONTROL_CHAR_RE.test(arg)) {
          throw new Error('Invalid argument for elevated execution.');
        }
      }
    }
    return;
  }
  throw new Error('Unsupported elevation spec kind.');
}

/**
 * Builds a copyable manual elevation command and operator steps for a validated {@link ElevationSpec}.
 * On Windows, returns a bare PowerShell command without `cmd.exe` outer double-quote hazards.
 *
 * @param {ElevationSpec} spec
 * @param {{ platform?: NodeJS.Platform }} [opts]
 * @returns {{ command: string, steps: string[] }}
 */
export function buildManualElevationCommand(spec, opts = {}) {
  validateSpec(spec);
  const platform = opts.platform ?? process.platform;

  if (spec.kind === 'start_service') {
    if (platform === 'win32') {
      return {
        command: `Start-Service -Name ${escapePowerShellSingleQuoted(spec.serviceName)}`,
        steps: [
          'Open PowerShell as Administrator.',
          'Run the command above to start the service.',
          'Retry Self-Repair once the service is running.',
        ],
      };
    }
    if (platform === 'darwin') {
      return {
        command: `sudo launchctl kickstart -k ${escapePosixSingleQuoted(`system/${spec.serviceName}`)}`,
        steps: [
          'Open Terminal.',
          'Run the command above and enter your administrator password.',
          'Retry Self-Repair once the service is running.',
        ],
      };
    }
    return {
      command: `sudo systemctl start ${escapePosixSingleQuoted(spec.serviceName)}`,
      steps: [
        'Open a terminal.',
        'Run the command above and enter your sudo password.',
        'Retry Self-Repair once the service is running.',
      ],
    };
  }

  const args = spec.args ?? [];
  if (platform === 'win32') {
    const argPart = args.length > 0 ? ` -ArgumentList @(${args.map(escapePowerShellSingleQuoted).join(', ')})` : '';
    return {
      command: `Start-Process -FilePath ${escapePowerShellSingleQuoted(spec.filePath)}${argPart} -Verb RunAs -Wait`,
      steps: [
        'Open PowerShell.',
        'Run the command above and approve the UAC prompt.',
        'Retry Self-Repair once the command completes.',
      ],
    };
  }

  const cmdParts = [escapePosixSingleQuoted(spec.filePath), ...args.map(escapePosixSingleQuoted)].join(' ');
  return {
    command: `sudo ${cmdParts}`,
    steps: [
      'Open a terminal.',
      'Run the command above and enter your administrator password.',
      'Retry Self-Repair once the command completes.',
    ],
  };
}

/**
 * Resolves the underlying executable and argument array for a spec on the target platform.
 *
 * @param {ElevationSpec} spec
 * @param {NodeJS.Platform} platform
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ file: string, args: string[] }}
 */
function resolveTargetCommand(spec, platform, env) {
  if (spec.kind === 'exec_binary') {
    return { file: spec.filePath, args: spec.args ?? [] };
  }
  if (platform === 'win32') {
    const script = `$ErrorActionPreference = 'Stop'; Start-Service -Name ${escapePowerShellSingleQuoted(spec.serviceName)}`;
    return {
      file: getSystemPowerShellPath(env),
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
    };
  }
  if (platform === 'darwin') {
    return { file: 'launchctl', args: ['kickstart', '-k', `system/${spec.serviceName}`] };
  }
  return { file: 'systemctl', args: ['start', spec.serviceName] };
}

/**
 * Checks whether `candidate` is contained inside `parentDir`.
 *
 * @param {string} candidate
 * @param {string} parentDir
 * @param {NodeJS.Platform} platform
 * @returns {boolean}
 */
function isPathInsideDir(candidate, parentDir, platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const normCandidate = platform === 'win32' ? pathMod.resolve(candidate).toLowerCase() : pathMod.resolve(candidate);
  const normParent = platform === 'win32' ? pathMod.resolve(parentDir).toLowerCase() : pathMod.resolve(parentDir);
  const rel = pathMod.relative(normParent, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !pathMod.isAbsolute(rel));
}

/**
 * Verifies an `exec_binary` target is a regular non-symlink file inside `allowedDirs`.
 *
 * @param {string} filePath
 * @param {string[]} allowedDirs
 * @param {ElevationOptions} opts
 * @param {NodeJS.Platform} platform
 * @returns {Promise<string | null>} Error message if rejected, or `null` if allowed.
 */
export async function validateBinaryContainment(filePath, allowedDirs, opts = {}, platform = process.platform) {
  const lstatFn = opts.lstatFn ?? lstat;
  const realpathFn = opts.realpathFn ?? realpath;
  /** @type {{ isSymbolicLink: () => boolean, isFile: () => boolean }} */
  let st;
  try {
    st = await lstatFn(filePath);
  } catch (err) {
    return `Target binary could not be inspected: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (st.isSymbolicLink()) {
    return 'Refusing to elevate a symbolic link.';
  }
  if (!st.isFile()) {
    return 'Target binary path is not a regular file.';
  }
  /** @type {string} */
  let realTarget;
  try {
    realTarget = await realpathFn(filePath);
  } catch (err) {
    return `Target binary could not be resolved: ${err instanceof Error ? err.message : String(err)}`;
  }
  for (const dir of allowedDirs) {
    try {
      const realDir = await realpathFn(dir);
      if (isPathInsideDir(realTarget, realDir, platform)) {
        return null;
      }
    } catch {
      // Ignore missing allowed dir entries.
    }
  }
  return 'Target binary path is outside the allowed directories.';
}

/**
 * Normalizes an error thrown by `execFileFn` into `{ exitCode, stdout, stderr }`.
 *
 * @param {unknown} err
 * @returns {{ exitCode: number | null, stdout: string, stderr: string }}
 */
function unpackExecError(err) {
  const rec =
    err && typeof err === 'object'
      ? /** @type {{ code?: unknown, stdout?: unknown, stderr?: unknown, message?: unknown }} */ (err)
      : null;
  const exitCode = typeof rec?.code === 'number' && Number.isFinite(rec.code) ? rec.code : null;
  const stdout = typeof rec?.stdout === 'string' ? rec.stdout : '';
  const stderr =
    typeof rec?.stderr === 'string' && rec.stderr.trim()
      ? rec.stderr
      : err instanceof Error
        ? err.message
        : String(err ?? '');
  return { exitCode, stdout, stderr };
}

/**
 * Runs a strictly allowlisted operation (`start_service` or `exec_binary`) with OS elevation
 * when needed, falling back cleanly to manual instructions when non-interactive, cancelled,
 * blocked by policy, or missing sudo credentials.
 *
 * @param {ElevationSpec} spec
 * @param {ElevationOptions} [opts]
 * @returns {Promise<ElevationResult>}
 */
export async function runElevated(spec, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const execFileFn = opts.execFileFn ?? defaultExecFile;
  const timeout = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const execOpts = { timeout, windowsHide: true, maxBuffer: MAX_BUFFER_BYTES, shell: false };

  const { command: manualCommand, steps } = buildManualElevationCommand(spec, { platform });

  if (spec.kind === 'exec_binary' && spec.allowedDirs && spec.allowedDirs.length > 0) {
    const containmentErr = await validateBinaryContainment(spec.filePath, spec.allowedDirs, opts, platform);
    if (containmentErr) {
      return {
        ok: false,
        method: 'none',
        exitCode: null,
        stdout: '',
        stderr: containmentErr,
        errorKind: 'access_denied',
        manualCommand,
        steps,
      };
    }
  }

  const target = resolveTargetCommand(spec, platform, env);

  if (await isElevated({ platform, env, execFileFn, geteuidFn: opts.geteuidFn })) {
    try {
      const res = await execFileFn(target.file, target.args, execOpts);
      return {
        ok: true,
        method: 'direct',
        exitCode: 0,
        stdout: String(res?.stdout ?? ''),
        stderr: String(res?.stderr ?? ''),
        manualCommand,
        steps,
      };
    } catch (err) {
      const { exitCode, stdout, stderr } = unpackExecError(err);
      return {
        ok: false,
        method: 'direct',
        exitCode,
        stdout,
        stderr,
        errorKind: classifyElevationError(err, exitCode, stderr),
        manualCommand,
        steps,
      };
    }
  }

  if (platform === 'win32') {
    const interactive = await isInteractiveSession({ platform, env, execFileFn });
    if (!interactive) {
      return {
        ok: false,
        method: 'none',
        exitCode: null,
        stdout: '',
        stderr: 'Cannot prompt for UAC elevation in a non-interactive session.',
        errorKind: 'non_interactive',
        manualCommand,
        steps,
      };
    }

    const tmpDir = opts.tmpDir || path.join(os.homedir(), '.local-mcp', 'tmp');
    await mkdir(tmpDir, { recursive: true, mode: 0o700 });
    const statusFile = path.join(tmpDir, `elev-${randomBytes(12).toString('hex')}.json`);
    const statusFileLit = escapePowerShellSingleQuoted(statusFile);
    const hiddenFlag = opts.windowStyleHidden === false ? '' : ' -WindowStyle Hidden';
    const targetFileLit = escapePowerShellSingleQuoted(target.file);
    const argListPart =
      target.args.length > 0 ? ` -ArgumentList @(${target.args.map(escapePowerShellSingleQuoted).join(', ')})` : '';
    const wrapperScript = [
      "$ErrorActionPreference = 'Stop'",
      'try {',
      `  $p = Start-Process -FilePath ${targetFileLit}${argListPart} -Verb RunAs -Wait -PassThru${hiddenFlag}`,
      "  if (-not $p) { throw 'Start-Process returned null' }",
      '  $code = [int]$p.ExitCode',
      '  if ($code -ne 0) {',
      `    @{ exitCode = $code; error = "Elevated process exited with code $code" } | ConvertTo-Json -Compress | Set-Content -LiteralPath ${statusFileLit} -Encoding UTF8`,
      '    exit $code',
      '  }',
      '} catch {',
      '  $ne = 0',
      '  if ($_.Exception.NativeErrorCode) { $ne = [int]$_.Exception.NativeErrorCode }',
      '  elseif ($_.Exception.InnerException -and $_.Exception.InnerException.NativeErrorCode) { $ne = [int]$_.Exception.InnerException.NativeErrorCode }',
      `  @{ nativeErrorCode = $ne; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress | Set-Content -LiteralPath ${statusFileLit} -Encoding UTF8`,
      '  if ($ne -ne 0) { exit $ne }',
      '  exit 1',
      '}',
    ].join('\n');

    const psPath = getSystemPowerShellPath(env);
    try {
      const res = await execFileFn(
        psPath,
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(wrapperScript)],
        execOpts
      );
      return {
        ok: true,
        method: 'runas',
        exitCode: 0,
        stdout: String(res?.stdout ?? ''),
        stderr: String(res?.stderr ?? ''),
        manualCommand,
        steps,
      };
    } catch (err) {
      const unpacked = unpackExecError(err);
      let effectiveExitCode = unpacked.exitCode;
      let effectiveStderr = unpacked.stderr;
      /** @type {number | undefined} */
      let nativeErrorCode;
      try {
        const rawStatus = (await readFile(statusFile, 'utf8')).replace(/^\uFEFF/, '').trim();
        if (rawStatus) {
          const parsed = /** @type {{ exitCode?: unknown, nativeErrorCode?: unknown, error?: unknown }} */ (
            JSON.parse(rawStatus)
          );
          if (typeof parsed.exitCode === 'number') effectiveExitCode = parsed.exitCode;
          if (typeof parsed.nativeErrorCode === 'number' && parsed.nativeErrorCode !== 0) {
            nativeErrorCode = parsed.nativeErrorCode;
            effectiveExitCode = parsed.nativeErrorCode;
          }
          if (typeof parsed.error === 'string' && parsed.error.trim()) {
            effectiveStderr = parsed.error.trim();
          }
        }
      } catch {
        // Temp status file absent or unreadable; fall back to exec error.
      }
      const errForClassify =
        nativeErrorCode !== undefined ? Object.assign(new Error(effectiveStderr), { nativeErrorCode }) : err;
      return {
        ok: false,
        method: 'runas',
        exitCode: effectiveExitCode,
        stdout: unpacked.stdout,
        stderr: effectiveStderr,
        errorKind: classifyElevationError(errForClassify, effectiveExitCode, effectiveStderr),
        manualCommand,
        steps,
      };
    } finally {
      await unlink(statusFile).catch(() => {});
    }
  }

  // POSIX: try non-interactive sudo first
  try {
    const res = await execFileFn('sudo', ['-n', target.file, ...target.args], execOpts);
    return {
      ok: true,
      method: 'sudo-n',
      exitCode: 0,
      stdout: String(res?.stdout ?? ''),
      stderr: String(res?.stderr ?? ''),
      manualCommand,
      steps,
    };
  } catch (err) {
    const unpacked = unpackExecError(err);
    const kind = classifyElevationError(err, unpacked.exitCode, unpacked.stderr);
    const isSudoMissing = err && typeof err === 'object' && /** @type {{ code?: unknown }} */ (err).code === 'ENOENT';
    if (kind !== 'password_required' && !isSudoMissing) {
      return {
        ok: false,
        method: 'sudo-n',
        exitCode: unpacked.exitCode,
        stdout: unpacked.stdout,
        stderr: unpacked.stderr,
        errorKind: kind,
        manualCommand,
        steps,
      };
    }
  }

  const interactive = await isInteractiveSession({ platform, env, execFileFn });
  if (!interactive) {
    return {
      ok: false,
      method: 'sudo-n',
      exitCode: null,
      stdout: '',
      stderr: 'Administrator password required, and session is non-interactive.',
      errorKind: 'non_interactive',
      manualCommand,
      steps,
    };
  }

  if (platform === 'darwin') {
    const posixCmd = [escapePosixSingleQuoted(target.file), ...target.args.map(escapePosixSingleQuoted)].join(' ');
    const appleScript = `do shell script ${escapeAppleScriptDoubleQuoted(posixCmd)} with administrator privileges`;
    try {
      const res = await execFileFn('osascript', ['-e', appleScript], execOpts);
      return {
        ok: true,
        method: 'osascript',
        exitCode: 0,
        stdout: String(res?.stdout ?? ''),
        stderr: String(res?.stderr ?? ''),
        manualCommand,
        steps,
      };
    } catch (err) {
      const unpacked = unpackExecError(err);
      return {
        ok: false,
        method: 'osascript',
        exitCode: unpacked.exitCode,
        stdout: unpacked.stdout,
        stderr: unpacked.stderr,
        errorKind: classifyElevationError(err, unpacked.exitCode, unpacked.stderr),
        manualCommand,
        steps,
      };
    }
  }

  // Linux interactive fallback: pkexec
  try {
    const res = await execFileFn('pkexec', [target.file, ...target.args], execOpts);
    return {
      ok: true,
      method: 'pkexec',
      exitCode: 0,
      stdout: String(res?.stdout ?? ''),
      stderr: String(res?.stderr ?? ''),
      manualCommand,
      steps,
    };
  } catch (err) {
    const unpacked = unpackExecError(err);
    return {
      ok: false,
      method: 'pkexec',
      exitCode: unpacked.exitCode,
      stdout: unpacked.stdout,
      stderr: unpacked.stderr,
      errorKind: classifyElevationError(err, unpacked.exitCode, unpacked.stderr),
      manualCommand,
      steps,
    };
  }
}

/**
 * Quotes a single argument following Windows `CommandLineToArgvW` rules.
 *
 * @param {string} arg
 * @returns {string}
 */
export function quoteWindowsCommandLineArg(arg) {
  const str = String(arg ?? '');
  if (CONTROL_CHAR_RE.test(str)) {
    throw new Error('Invalid control character in Windows command-line argument.');
  }
  if (str.length === 0) return '""';
  if (!/[\s"\\]/.test(str)) return str;
  return `"${str
    .replace(/(\\+)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')
    .replace(/(?<!\\)"/g, '\\"')}"`;
}

/**
 * @typedef {Object} SpawnElevatedDetachedResult
 * @property {boolean} ok
 * @property {ElevationMethod} method
 * @property {number | null} pid
 * @property {ElevationErrorKind} [errorKind]
 * @property {string} [stderr]
 * @property {string} manualCommand
 * @property {string[]} steps
 */

/**
 * @typedef {ElevationOptions & {
 *   cwd?: string,
 *   scriptPath?: string,
 *   allowedScriptDirs?: string[],
 *   shellExecuteFn?: (params: { file: string, argsString: string, cwd: string, showCmd: number }) => Promise<{ ok: boolean, hInstance?: number, pid?: number | null, errorCode?: number, error?: string }>,
 *   loadKoffiFn?: () => Promise<any>,
 * }} SpawnElevatedDetachedOptions
 */

/**
 * Attempts a detached Windows `runas` launch using `koffi` `ShellExecuteW` (`SW_HIDE`).
 * Returns `null` if `koffi` cannot be loaded so the caller can fall back to PowerShell.
 *
 * @param {{ file: string, argsString: string, cwd: string, showCmd: number }} params
 * @param {() => Promise<any>} [loadKoffiFn]
 * @returns {Promise<{ ok: boolean, hInstance?: number, pid?: number | null, errorCode?: number, error?: string } | null>}
 */
async function tryKoffiShellExecute(params, loadKoffiFn) {
  let koffi;
  try {
    koffi = loadKoffiFn ? await loadKoffiFn() : await import('koffi');
    koffi = koffi?.default ?? koffi;
  } catch {
    return null;
  }
  if (!koffi || typeof koffi.load !== 'function') {
    return null;
  }
  try {
    const shell32 = koffi.load('shell32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const GetLastError = kernel32.func('uint32 __stdcall GetLastError()');

    // Prefer ShellExecuteExW with SEE_MASK_NOCLOSEPROCESS so we capture the elevated PID immediately.
    if (typeof koffi.struct === 'function' && typeof koffi.sizeof === 'function') {
      try {
        const SHELLEXECUTEINFOW = koffi.struct('LMCP_SHELLEXECUTEINFOW', {
          cbSize: 'uint32',
          fMask: 'uint32',
          hwnd: 'void*',
          lpVerb: 'str16',
          lpFile: 'str16',
          lpParameters: 'str16',
          lpDirectory: 'str16',
          nShow: 'int',
          hInstApp: 'void*',
          lpIDList: 'void*',
          lpClass: 'str16',
          hkeyClass: 'void*',
          dwHotKey: 'uint32',
          hIconOrMonitor: 'void*',
          hProcess: 'void*',
        });
        const ShellExecuteExW = shell32.func('bool __stdcall ShellExecuteExW(_Inout_ LMCP_SHELLEXECUTEINFOW*)');
        const GetProcessId = kernel32.func('uint32 __stdcall GetProcessId(void*)');
        const CloseHandle = kernel32.func('bool __stdcall CloseHandle(void*)');
        const SEE_MASK_NOCLOSEPROCESS = 0x00000040;
        const sei = {
          cbSize: koffi.sizeof(SHELLEXECUTEINFOW),
          fMask: SEE_MASK_NOCLOSEPROCESS,
          hwnd: null,
          lpVerb: 'runas',
          lpFile: params.file,
          lpParameters: params.argsString,
          lpDirectory: params.cwd || null,
          nShow: params.showCmd,
          hInstApp: null,
          lpIDList: null,
          lpClass: null,
          hkeyClass: null,
          dwHotKey: 0,
          hIconOrMonitor: null,
          hProcess: null,
        };
        const ok = Boolean(ShellExecuteExW(sei));
        if (ok) {
          /** @type {number | null} */
          let pid = null;
          if (sei.hProcess) {
            try {
              const rawPid = Number(GetProcessId(sei.hProcess));
              if (Number.isInteger(rawPid) && rawPid > 0) pid = rawPid;
            } finally {
              CloseHandle(sei.hProcess);
            }
          }
          return { ok: true, pid };
        }
        const lastErr = Number(GetLastError()) || 0;
        return {
          ok: false,
          pid: null,
          errorCode: lastErr,
          error: `ShellExecuteExW failed (code ${lastErr})`,
        };
      } catch {
        // Fall through to ShellExecuteW if struct/API is unavailable.
      }
    }

    const ShellExecuteW = shell32.func('intptr __stdcall ShellExecuteW(void*, str16, str16, str16, str16, int)');
    const ret = Number(
      ShellExecuteW(null, 'runas', params.file, params.argsString, params.cwd || null, params.showCmd)
    );
    if (ret > 32) {
      return { ok: true, hInstance: ret, pid: null };
    }
    const lastErr = Number(GetLastError()) || ret;
    return {
      ok: false,
      hInstance: ret,
      pid: null,
      errorCode: lastErr,
      error: `ShellExecuteW failed (code ${lastErr})`,
    };
  } catch (err) {
    return {
      ok: false,
      pid: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Launches a long-lived elevated process without waiting for it to exit (`runas` on Windows).
 * Uses `koffi` `ShellExecuteW` (`SW_HIDE`, zero console flash) when available, falling back
 * to hidden PowerShell `Start-Process -Verb RunAs -PassThru -WindowStyle Hidden`.
 *
 * @param {{ kind: 'exec_binary', filePath: string, args?: string[], allowedDirs?: string[] }} spec
 * @param {SpawnElevatedDetachedOptions} [opts]
 * @returns {Promise<SpawnElevatedDetachedResult>}
 */
export async function spawnElevatedDetached(spec, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const execFileFn = opts.execFileFn ?? defaultExecFile;
  const timeout = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const execOpts = { timeout, windowsHide: true, maxBuffer: MAX_BUFFER_BYTES, shell: false };

  const { command: manualCommand, steps } = buildManualElevationCommand(spec, { platform });

  if (spec.allowedDirs && spec.allowedDirs.length > 0) {
    const containmentErr = await validateBinaryContainment(spec.filePath, spec.allowedDirs, opts, platform);
    if (containmentErr) {
      return {
        ok: false,
        method: 'none',
        pid: null,
        errorKind: 'access_denied',
        stderr: containmentErr,
        manualCommand,
        steps,
      };
    }
  }

  if (opts.scriptPath && opts.allowedScriptDirs && opts.allowedScriptDirs.length > 0) {
    const scriptErr = await validateBinaryContainment(opts.scriptPath, opts.allowedScriptDirs, opts, platform);
    if (scriptErr) {
      return {
        ok: false,
        method: 'none',
        pid: null,
        errorKind: 'access_denied',
        stderr: scriptErr,
        manualCommand,
        steps,
      };
    }
  }

  if (await isElevated({ platform, env, execFileFn, geteuidFn: opts.geteuidFn })) {
    return {
      ok: true,
      method: 'direct',
      pid: process.pid,
      manualCommand,
      steps,
    };
  }

  if (platform !== 'win32') {
    return {
      ok: false,
      method: 'none',
      pid: null,
      errorKind: 'failed',
      stderr: 'Detached elevated helper is supported on Windows (win32) only.',
      manualCommand,
      steps,
    };
  }

  const interactive = await isInteractiveSession({ platform, env, execFileFn });
  if (!interactive) {
    return {
      ok: false,
      method: 'none',
      pid: null,
      errorKind: 'non_interactive',
      stderr: 'Cannot prompt for UAC elevation in a non-interactive session.',
      manualCommand,
      steps,
    };
  }

  const target = resolveTargetCommand(spec, platform, env);
  const argsString = target.args.map(quoteWindowsCommandLineArg).join(' ');
  const cwd = opts.cwd || process.cwd();
  const showCmd = opts.windowStyleHidden === false ? 1 : 0;

  const shellRes = opts.shellExecuteFn
    ? await opts.shellExecuteFn({ file: target.file, argsString, cwd, showCmd })
    : await tryKoffiShellExecute({ file: target.file, argsString, cwd, showCmd }, opts.loadKoffiFn);

  if (shellRes !== null) {
    if (shellRes.ok) {
      return {
        ok: true,
        method: 'runas',
        pid: typeof shellRes.pid === 'number' && Number.isInteger(shellRes.pid) ? shellRes.pid : null,
        manualCommand,
        steps,
      };
    }
    const errCode = typeof shellRes.errorCode === 'number' ? shellRes.errorCode : null;
    const errMsg = shellRes.error || 'Elevated detached launch failed.';
    return {
      ok: false,
      method: 'runas',
      pid: null,
      errorKind: classifyElevationError(new Error(errMsg), errCode, errMsg),
      stderr: errMsg,
      manualCommand,
      steps,
    };
  }

  // Fallback when koffi is unavailable: hidden PowerShell Start-Process -Verb RunAs -PassThru (no -Wait)
  const tmpDir = opts.tmpDir || path.join(os.homedir(), '.local-mcp', 'tmp');
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const statusFile = path.join(tmpDir, `elev-det-${randomBytes(12).toString('hex')}.json`);
  const statusFileLit = escapePowerShellSingleQuoted(statusFile);
  const hiddenFlag = opts.windowStyleHidden === false ? '' : ' -WindowStyle Hidden';
  const targetFileLit = escapePowerShellSingleQuoted(target.file);
  const argListPart =
    target.args.length > 0 ? ` -ArgumentList @(${target.args.map(escapePowerShellSingleQuoted).join(', ')})` : '';
  const wrapperScript = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $p = Start-Process -FilePath ${targetFileLit}${argListPart} -Verb RunAs -PassThru${hiddenFlag}`,
    "  if (-not $p) { throw 'Start-Process returned null' }",
    '  Write-Output ([string]$p.Id)',
    '} catch {',
    '  $ne = 0',
    '  if ($_.Exception.NativeErrorCode) { $ne = [int]$_.Exception.NativeErrorCode }',
    '  elseif ($_.Exception.InnerException -and $_.Exception.InnerException.NativeErrorCode) { $ne = [int]$_.Exception.InnerException.NativeErrorCode }',
    `  @{ nativeErrorCode = $ne; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress | Set-Content -LiteralPath ${statusFileLit} -Encoding UTF8`,
    '  if ($ne -ne 0) { exit $ne }',
    '  exit 1',
    '}',
  ].join('\n');

  const psPath = getSystemPowerShellPath(env);
  try {
    const res = await execFileFn(
      psPath,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(wrapperScript)],
      execOpts
    );
    const parsedPid = Number.parseInt(String(res?.stdout ?? '').trim(), 10);
    return {
      ok: true,
      method: 'runas',
      pid: Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null,
      manualCommand,
      steps,
    };
  } catch (err) {
    const unpacked = unpackExecError(err);
    let effectiveExitCode = unpacked.exitCode;
    let effectiveStderr = unpacked.stderr;
    /** @type {number | undefined} */
    let nativeErrorCode;
    try {
      const rawStatus = (await readFile(statusFile, 'utf8')).replace(/^\uFEFF/, '').trim();
      if (rawStatus) {
        const parsed = /** @type {{ nativeErrorCode?: unknown, error?: unknown }} */ (JSON.parse(rawStatus));
        if (typeof parsed.nativeErrorCode === 'number' && parsed.nativeErrorCode !== 0) {
          nativeErrorCode = parsed.nativeErrorCode;
          effectiveExitCode = parsed.nativeErrorCode;
        }
        if (typeof parsed.error === 'string' && parsed.error.trim()) {
          effectiveStderr = parsed.error.trim();
        }
      }
    } catch {
      // Temp status file absent or unreadable; fall back to exec error.
    }
    const errForClassify =
      nativeErrorCode !== undefined ? Object.assign(new Error(effectiveStderr), { nativeErrorCode }) : err;
    return {
      ok: false,
      method: 'runas',
      pid: null,
      errorKind: classifyElevationError(errForClassify, effectiveExitCode, effectiveStderr),
      stderr: effectiveStderr,
      manualCommand,
      steps,
    };
  } finally {
    await unlink(statusFile).catch(() => {});
  }
}
