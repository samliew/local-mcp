// @ts-check
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { processRegistry } from './process-registry.js';
import { assertNoControlChars } from './subprocess-runner.js';

/**
 * Returns a scrubbed copy of `process.env` stripping API keys, secrets, tokens, passwords, and cloud/MCP vars
 * before spawning child presets or shell jobs.
 *
 * @returns {NodeJS.ProcessEnv}
 */
export function buildScrubbedEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (
      /(^|_)API_KEY$|(^|_)SECRET$|(^|_)TOKEN$|(^|_)PASSWORD$|(^|_)PRIVATE_KEY$|(^|_)ACCESS_KEY$|(^|_)SIGNING_KEY$|(^|_)PAT$|_CREDENTIALS$|^PGPASSWORD$|^MYSQL_PWD$|^DATABASE_URL$|^REDIS_URL$|^MONGO_URI$|^POSTGRES_URL$|^CONNECTION_STRING$|^NPM_RC$|^GOOGLE_APPLICATION_CREDENTIALS$|^LBM_|^LOCAL_MCP_|^LOCALMCP_|^AWS_|^AZURE_|^CLOUDFLARE_|^SSH_AUTH_SOCK$/i.test(
        k
      )
    ) {
      continue;
    }
    env[k] = v;
  }
  return env;
}

/**
 * Kills a spawned process tree cleanly on both Windows (`taskkill /T /F` hidden) and POSIX,
 * returning a Promise that resolves once termination completes (or the child exits).
 *
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<void>}
 */
export function killChildProcessTree(child) {
  if (!child.pid) return Promise.resolve();
  const pid = child.pid;
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    };
    try {
      if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true }, () => {
          finish();
        });
        return;
      }
      const onExit = () => {
        clearTimeout(forceTimer);
        finish();
      };
      const forceTimer = setTimeout(() => {
        child.off?.('exit', onExit);
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already exited.
          }
        }
        finish();
      }, 1500);
      child.once?.('exit', onExit);
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(forceTimer);
          child.off?.('exit', onExit);
          finish();
        }
      }
    } catch {
      finish();
    }
  });
}

/**
 * Executes a child process with full process-tree termination on timeout and capped output buffers.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, maxBuffer: number, signal?: AbortSignal }} opts
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export function spawnWithTreeTimeout(bin, args, opts) {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('Command aborted by caller.'));
      return;
    }
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    processRegistry.registerChild(child, { name: bin, label: 'preset' });
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let settled = false;
    /** @type {Error | null} */
    let pendingErr = null;
    /** @param {Error | null} err */
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      const finalErr = pendingErr ?? err;
      if (finalErr) reject(finalErr);
      else resolve({ stdout, stderr });
    };
    const onAbort = () => {
      pendingErr = new Error('Command aborted by caller.');
      void killChildProcessTree(child).finally(() => finish(pendingErr));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      pendingErr = new Error(`Command timed out after ${opts.timeoutMs}ms`);
      void killChildProcessTree(child).finally(() => finish(pendingErr));
    }, opts.timeoutMs);

    const appendChunk = (/** @type {'stdout' | 'stderr'} */ stream, /** @type {string} */ s) => {
      if (settled || !s) return;
      totalBytes += Buffer.byteLength(s, 'utf8');
      if (totalBytes > opts.maxBuffer) {
        void killChildProcessTree(child);
        finish(new Error(`Command output exceeded ${opts.maxBuffer} byte limit`));
        return;
      }
      if (stream === 'stdout') stdout += s;
      else stderr += s;
    };

    child.stdout?.on('data', (chunk) => {
      appendChunk('stdout', Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk));
    });
    child.stderr?.on('data', (chunk) => {
      appendChunk('stderr', Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk));
    });
    child.stdout?.on('close', () => appendChunk('stdout', stdoutDecoder.end()));
    child.stderr?.on('close', () => appendChunk('stderr', stderrDecoder.end()));
    child.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    child.on('close', (code) => {
      if (code === 0) finish(null);
      else {
        const err = new Error(
          `Command exited with code ${code ?? 'unknown'}${stderr ? `: ${stderr.slice(0, 500)}` : ''}`
        );
        /** @type {Error & { stdout?: string, stderr?: string }} */ (err).stdout = stdout;
        /** @type {Error & { stdout?: string, stderr?: string }} */ (err).stderr = stderr;
        finish(err);
      }
    });
  });
}

/**
 * Repairs legacy presets whose quoted executable path with spaces was previously split
 * on whitespace (e.g. `command: '"C:\\Google'`, `args: ['Drive\\...\\script.ahk"']`)
 * or saved with literal outer quotes around `command`.
 *
 * @param {string} command
 * @param {string[]} [args]
 * @returns {{ command: string, args: string[] }}
 */
export function normalizeLegacyQuotedPreset(command, args = []) {
  const rawCmd = String(command ?? '').trim();
  const rawArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (!rawCmd) return { command: rawCmd, args: rawArgs };
  const q = rawCmd[0];
  if (q !== '"' && q !== "'") {
    return { command: rawCmd, args: rawArgs };
  }
  // Case 1: command wrapped in matching outer quotes (e.g. '"C:\Google Drive\script.ahk"')
  if (rawCmd.length >= 2 && rawCmd.endsWith(q) && !rawCmd.slice(1, -1).includes(q)) {
    return { command: rawCmd.slice(1, -1), args: rawArgs };
  }
  // Case 2: unclosed opening quote in command closed at the end of a subsequent arg
  if (!rawCmd.slice(1).includes(q)) {
    for (let i = 0; i < rawArgs.length; i += 1) {
      const part = rawArgs[i];
      if (part.endsWith(q) && !part.slice(0, -1).includes(q)) {
        const joined = [rawCmd.slice(1), ...rawArgs.slice(0, i), part.slice(0, -1)].join(' ');
        return { command: joined, args: rawArgs.slice(i + 1) };
      }
    }
  }
  return { command: rawCmd, args: rawArgs };
}

/**
 * Escapes a string as a PowerShell single-quoted literal where `$`, `!`, `&`, `|`, `%`,
 * `"`, and backticks are never interpolated.
 *
 * @param {string} s
 * @returns {string}
 */
function psSingleQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/**
 * Resolves a command and argument array for safe `shell: false` execution,
 * handling Windows `.cmd`/`.bat` shims (`npm-cli.js`/`npx-cli.js` direct Node invocation
 * or validated `cmd.exe /d /s /c`), `.ps1` scripts, and file-associated scripts (`.ahk`,
 * `.vbs`, `.wsf`, `.lnk`).
 *
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} [platform]
 * @returns {{ bin: string, args: string[] }}
 */
export function resolvePresetExecSpec(command, args, env, platform = process.platform) {
  const normalized = normalizeLegacyQuotedPreset(command, args);
  command = normalized.command;
  args = normalized.args;
  if (platform === 'win32') {
    if (/\.ps1$/i.test(command)) {
      assertNoControlChars(command, 'preset command');
      for (const a of args) assertNoControlChars(a, 'preset argument');
      return {
        bin: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', command, ...args],
      };
    }
    if (/\.(ahk|vbs|wsf|lnk)$/i.test(command)) {
      assertNoControlChars(command, 'preset command');
      for (const a of args) assertNoControlChars(a, 'preset argument');
      const argListPart = args.length > 0 ? ` -ArgumentList @(${args.map(psSingleQuote).join(',')})` : '';
      const psScript = `$p = Start-Process -FilePath ${psSingleQuote(command)}${argListPart} -PassThru -Wait; if ($null -ne $p -and $null -ne $p.ExitCode) { exit $p.ExitCode }`;
      return {
        bin: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-Command', psScript],
      };
    }
    const isCmdOrBat = /\.(cmd|bat)$/i.test(command);
    const isExe = /\.exe$/i.test(command);
    /** @type {string | null} */
    let resolvedShim = null;
    if (isCmdOrBat) {
      resolvedShim = command;
    } else if (!path.isAbsolute(command) && !isExe) {
      const pathEnv = Object.entries(env).find(([k]) => k.toLowerCase() === 'path')?.[1] || '';
      const rawPathext = Object.entries(env).find(([k]) => k.toLowerCase() === 'pathext')?.[1] || '.EXE;.CMD;.BAT';
      const exts = rawPathext
        .split(';')
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e === '.exe' || e === '.cmd' || e === '.bat');
      const orderedExts = ['.exe', ...exts.filter((e) => e !== '.exe')];
      let foundExe = null;
      for (const dir of pathEnv.split(path.delimiter)) {
        const trimmed = dir.trim();
        if (!trimmed || trimmed === '.' || trimmed === './' || trimmed === '.\\') continue;
        for (const ext of orderedExts) {
          const candidate = path.join(trimmed, `${command}${ext}`);
          if (existsSync(candidate)) {
            if (ext === '.exe') {
              foundExe = candidate;
            } else {
              resolvedShim = candidate;
            }
            break;
          }
        }
        if (foundExe || resolvedShim) break;
      }
      if (foundExe) {
        return { bin: foundExe, args: [...args] };
      }
      if (!resolvedShim && (command === 'npm' || command === 'npx')) {
        resolvedShim = `${command}.cmd`;
      }
    }

    if (resolvedShim === null) {
      return { bin: command, args: [...args] };
    }

    // Prefer invoking npm-cli.js / npx-cli.js directly via Node to bypass cmd.exe completely.
    const nodeDir = path.dirname(process.execPath);
    const npmCli =
      command === 'npm'
        ? path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
        : command === 'npx'
          ? path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js')
          : null;
    if (npmCli && existsSync(npmCli)) {
      return { bin: process.execPath, args: [npmCli, ...args] };
    }

    for (const a of args) {
      if (a === '') {
        throw new Error('Preset arguments cannot contain empty strings when invoking Windows cmd.exe.');
      }
      if (/[\r\n\0"&|<>^%!\s()]/.test(a)) {
        throw new Error('Preset arguments contain disallowed Windows cmd.exe metacharacters.');
      }
    }
    if (/[\r\n\0"&|<>^%!]/.test(resolvedShim)) {
      throw new Error('Resolved preset path contains disallowed Windows cmd.exe metacharacters.');
    }
    // Omit /s when resolvedShim contains spaces so cmd.exe preserves quotes around the executable path.
    const cmdFlags = /\s/.test(resolvedShim) ? ['/d', '/c'] : ['/d', '/s', '/c'];
    return {
      bin: process.env.ComSpec || 'cmd.exe',
      args: [...cmdFlags, resolvedShim, ...args],
    };
  }

  return { bin: command, args: [...args] };
}

/**
 * @typedef {Object} PresetParamDef
 * @property {string} [pattern] - Optional regex pattern string the resolved value must match.
 * @property {string} [description] - Human-readable parameter description.
 * @property {string} [default] - Optional default value when omitted.
 * @property {boolean} [allowLeadingDash] - Set to true to allow values starting with '-'.
 */

/**
 * @typedef {Object} ParsedPresetPlaceholder
 * @property {string} name
 * @property {string | undefined} defaultValue
 * @property {boolean} required
 */

const PRESET_PLACEHOLDER_RE = /\{\{([A-Za-z_][A-Za-z0-9_-]{0,39})(?::([^}]*))?\}\}/g;

/**
 * Extracts strict `{{name}}` / `{{name:default}}` placeholders from a preset argument array.
 * Leaves non-matching brace syntax (e.g. Go/Docker templates like `{{.Names}}`) verbatim.
 *
 * @param {string[]} rawArgs
 * @returns {ParsedPresetPlaceholder[]}
 */
export function parsePresetPlaceholders(rawArgs) {
  /** @type {Map<string, ParsedPresetPlaceholder>} */
  const found = new Map();
  for (const arg of rawArgs ?? []) {
    if (typeof arg !== 'string') continue;
    PRESET_PLACEHOLDER_RE.lastIndex = 0;
    let match;
    while ((match = PRESET_PLACEHOLDER_RE.exec(arg)) !== null) {
      const name = match[1];
      const defaultValue = match[2];
      const existing = found.get(name);
      if (!existing) {
        found.set(name, {
          name,
          defaultValue,
          required: defaultValue === undefined,
        });
      } else if (existing.defaultValue === undefined && defaultValue !== undefined) {
        existing.defaultValue = defaultValue;
        existing.required = false;
      }
    }
  }
  return Array.from(found.values());
}

/**
 * Resolves `{{name}}` / `{{name:default}}` placeholders per argv element while preserving `shell: false` safety.
 * Rejects missing required parameters, ASCII control characters (`< 32` or `127`), leading-dash option injection
 * (unless `allowLeadingDash: true`), and values failing an optional regex `pattern`.
 *
 * @param {string[]} rawArgs
 * @param {Record<string, unknown>} [paramValues]
 * @param {Record<string, PresetParamDef>} [paramDefs]
 * @returns {string[]}
 */
export function resolvePresetArgs(rawArgs, paramValues, paramDefs) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  const placeholders = parsePresetPlaceholders(args);
  if (placeholders.length === 0) return [...args];

  /** @type {Map<string, string>} */
  const resolved = new Map();
  /** @type {string[]} */
  const missing = [];

  for (const ph of placeholders) {
    const def = paramDefs && Object.prototype.hasOwnProperty.call(paramDefs, ph.name) ? paramDefs[ph.name] : undefined;
    const hasProvided =
      paramValues !== null &&
      paramValues !== undefined &&
      typeof paramValues === 'object' &&
      Object.prototype.hasOwnProperty.call(paramValues, ph.name) &&
      paramValues[ph.name] !== undefined &&
      paramValues[ph.name] !== null;

    /** @type {string | undefined} */
    let val;
    if (hasProvided) {
      val = String(paramValues[ph.name]);
    } else if (ph.defaultValue !== undefined) {
      val = ph.defaultValue;
    } else if (def && def.default !== undefined) {
      val = String(def.default);
    }

    if (val === undefined) {
      missing.push(ph.name);
      continue;
    }
    try {
      assertNoControlChars(val, ph.name);
    } catch {
      throw new Error(`Preset parameter "${ph.name}" contains disallowed control characters.`);
    }
    if (val.startsWith('-') && def?.allowLeadingDash !== true) {
      throw new Error(
        `Preset parameter "${ph.name}" cannot start with "-" (potential option injection; set allowLeadingDash: true to permit flags).`
      );
    }
    if (def?.pattern) {
      if (def.pattern.length > 200) {
        throw new Error(`Preset parameter "${ph.name}" regex pattern exceeds 200-character safety cap.`);
      }
      let re;
      try {
        re = new RegExp(def.pattern);
      } catch {
        throw new Error(`Preset parameter "${ph.name}" has an invalid validation pattern.`);
      }
      if (!re.test(val)) {
        throw new Error(`Preset parameter "${ph.name}" does not match required pattern.`);
      }
    }
    resolved.set(ph.name, val);
  }

  if (missing.length > 0) {
    throw new Error(`Missing required preset parameter(s): ${missing.join(', ')}`);
  }

  return args.map((arg) => {
    if (typeof arg !== 'string') return String(arg);
    PRESET_PLACEHOLDER_RE.lastIndex = 0;
    return arg.replace(PRESET_PLACEHOLDER_RE, (_full, name) => resolved.get(name) ?? '');
  });
}

/**
 * Executes a single allowlisted preset in `cwd` using scrubbed environment variables.
 *
 * @param {{ command: string, args: string[], params?: Record<string, PresetParamDef> }} preset
 * @param {{ cwd: string, timeoutMs?: number, maxBuffer?: number, signal?: AbortSignal, params?: Record<string, unknown> }} opts
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export async function runPresetProcess(preset, opts) {
  const env = buildScrubbedEnv();
  const resolvedArgs = resolvePresetArgs(preset.args ?? [], opts.params, preset.params);
  const spec = resolvePresetExecSpec(preset.command, resolvedArgs, env);
  return spawnWithTreeTimeout(spec.bin, spec.args, {
    cwd: opts.cwd,
    env,
    timeoutMs: opts.timeoutMs ?? 60_000,
    maxBuffer: opts.maxBuffer ?? 2 * 1024 * 1024,
    signal: opts.signal,
  });
}

/**
 * Runs 1–12 planned checks concurrently with bounded concurrency, timeout, and compact/full output.
 *
 * @param {Array<{ name: string, bin: string, args: string[], cwd: string }>} planned
 * @param {{ concurrency?: number, timeoutMs?: number, outputMode?: 'compact' | 'full', signal?: AbortSignal }} [opts]
 * @returns {Promise<{
 *   ok: boolean,
 *   passed: number,
 *   failed: number,
 *   results: Array<{ name: string, ok: boolean, exitCode: number, durationMs: number, summary: string, stdout?: string, stderr?: string }>
 * }>}
 */
export async function runChecksBatch(planned, opts = {}) {
  const concurrency = Math.min(8, Math.max(1, Number(opts.concurrency) || 4));
  const timeoutMs = Math.min(120_000, Math.max(1_000, Number(opts.timeoutMs) || 60_000));
  const outputMode = opts.outputMode === 'full' ? 'full' : 'compact';
  const env = buildScrubbedEnv();
  /** @type {Array<{ name: string, ok: boolean, exitCode: number, durationMs: number, summary: string, stdout?: string, stderr?: string }>} */
  const results = new Array(planned.length);
  let nextIdx = 0;
  const workers = Math.min(concurrency, planned.length);

  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIdx < planned.length) {
        const idx = nextIdx++;
        const job = planned[idx];
        const started = Date.now();
        try {
          const spec = resolvePresetExecSpec(job.bin, job.args, env);
          const { stdout, stderr } = await spawnWithTreeTimeout(spec.bin, spec.args, {
            cwd: job.cwd,
            env,
            timeoutMs,
            maxBuffer: 2 * 1024 * 1024,
            signal: opts.signal,
          });
          const durationMs = Date.now() - started;
          const summary = (stdout || stderr || 'ok').trim().split(/\r?\n/).slice(-1)[0].slice(0, 200);
          results[idx] = {
            name: job.name,
            ok: true,
            exitCode: 0,
            durationMs,
            summary,
            ...(outputMode === 'full' ? { stdout, stderr } : {}),
          };
        } catch (err) {
          const durationMs = Date.now() - started;
          const msg = err instanceof Error ? err.message : String(err);
          const errWithStreams = /** @type {Error & { stdout?: string, stderr?: string }} */ (err);
          const codeMatch = /exited with code (\d+)/.exec(msg);
          const exitCode = codeMatch ? Number(codeMatch[1]) : 1;
          results[idx] = {
            name: job.name,
            ok: false,
            exitCode,
            durationMs,
            summary: msg.slice(0, 200),
            ...(outputMode === 'full'
              ? {
                  stdout: errWithStreams?.stdout ?? '',
                  stderr: errWithStreams?.stderr || msg,
                }
              : {}),
          };
        }
      }
    })
  );

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return { ok: failed === 0, passed, failed, results };
}
