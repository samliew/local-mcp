// @ts-check
/**
 * Shared subprocess streaming runner and CLI argument/path validation helpers.
 *
 * Uses `spawn` with `shell: false`, `StringDecoder('utf8')` flushed on `'close'`,
 * process-tree termination on timeout/abort (`killProcessTree`), and bounded
 * UTF-8-safe output tail buffers. Never calls `.unref()` on short-lived awaited timers.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { killProcessTree } from './force-stop.js';
import { appendBoundedUtf8Buffer } from './ndjson-ipc.js';

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Returns `true` if `str` contains any ASCII control character (`< 32` or `127`).
 *
 * @param {string} str
 * @returns {boolean}
 */
export function hasControlChars(str) {
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Throws if `str` contains any ASCII control character (`< 32` or `127`).
 *
 * @param {string} str
 * @param {string} [label]
 * @returns {string}
 */
export function assertNoControlChars(str, label = 'value') {
  const s = String(str ?? '');
  if (hasControlChars(s)) {
    throw new Error(`Invalid control characters in "${label}".`);
  }
  return s;
}

/**
 * Rejects empty values, leading `-` (CLI flag injection), and ASCII control characters
 * (`< 32` or `127`) in a CLI argument.
 *
 * @param {string} str
 * @param {string} [label]
 * @returns {string}
 */
export function assertSafeCliArg(str, label = 'argument') {
  const s = String(str ?? '');
  if (!s) {
    throw new Error(`Missing required CLI argument "${label}".`);
  }
  if (hasControlChars(s)) {
    throw new Error(`Invalid control characters in CLI argument "${label}".`);
  }
  if (s.startsWith('-')) {
    throw new Error(`CLI argument "${label}" must not start with "-".`);
  }
  return s;
}

/**
 * Checks whether a path is a UNC / network share path (`\\host\share` or `//host/share`).
 *
 * @param {string} p
 * @returns {boolean}
 */
export function isUncOrNetworkPath(p) {
  return /^(\\\\|\/\/)/.test(String(p ?? '').trim());
}

/**
 * Expands a leading `~`, `~/`, or `~\` to `homeDir`, stripping matching surrounding quotes
 * and rejecting UNC/network share paths.
 *
 * @param {string} p
 * @param {string} [homeDir]
 * @returns {string}
 */
export function expandHomePath(p, homeDir = os.homedir()) {
  let trimmed = String(p ?? '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return '';
  if (isUncOrNetworkPath(trimmed)) {
    throw new Error(`Rejected UNC/network path: ${trimmed}`);
  }
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

/**
 * @typedef {Object} StreamingSubprocessOptions
 * @property {string} [cwd]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string | Buffer} [stdin] Optional payload written to child stdin and closed (avoids argv length limits).
 * @property {number} [timeoutMs] Timeout in ms (default 60000; pass `0` or `Infinity` to disable).
 * @property {AbortSignal} [signal]
 * @property {number} [maxOutputBytes] Max UTF-8 bytes retained per bounded tail buffer (default 256 KiB).
 * @property {(text: string) => void} [onStdout]
 * @property {(text: string) => void} [onStderr]
 * @property {boolean} [windowsHide] Defaults to `true`.
 * @property {boolean} [detached] Defaults to `false`.
 * @property {typeof spawn} [spawnFn] Optional `spawn` override for tests.
 * @property {(pid: number) => Promise<void>} [killTreeFn] Optional process-tree killer override for tests.
 */

/**
 * @typedef {Object} StreamingSubprocessResult
 * @property {number} exitCode
 * @property {NodeJS.Signals | null} signal
 * @property {string} stdoutTail
 * @property {string} stderrTail
 * @property {string} outputTail
 * @property {boolean} truncated
 */

/**
 * Runs a command via `spawn` with `shell: false`, UTF-8-safe `StringDecoder` streaming
 * flushed on `'close'`, process-tree termination on timeout/abort, and bounded tail buffers.
 *
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {StreamingSubprocessOptions} [opts]
 * @returns {Promise<StreamingSubprocessResult>}
 */
export function runStreamingSubprocess(cmd, args = [], opts = {}) {
  const spawnFn = opts.spawnFn ?? spawn;
  const killTreeFn = opts.killTreeFn ?? ((pid) => killProcessTree(pid));
  const maxOutputBytes =
    typeof opts.maxOutputBytes === 'number' && Number.isFinite(opts.maxOutputBytes) && opts.maxOutputBytes >= 0
      ? Math.floor(opts.maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES;
  const timeoutMs =
    opts.timeoutMs === undefined
      ? DEFAULT_TIMEOUT_MS
      : Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : 0;
  const windowsHide = opts.windowsHide ?? true;

  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error(`Command aborted by caller: ${cmd}`));
      return;
    }

    /** @type {import('node:child_process').SpawnOptions} */
    const spawnOpts = {
      cwd: opts.cwd,
      shell: false,
      windowsHide,
      detached: Boolean(opts.detached),
      stdio: opts.stdin !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    };
    if (opts.env !== undefined) {
      spawnOpts.env = opts.env;
    }

    const child = spawnFn(cmd, args, spawnOpts);
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child exits before consuming stdin.
      });
      try {
        child.stdin.end(opts.stdin);
      } catch {
        // Ignore synchronous write errors on already-closed stdin.
      }
    }
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    let stdoutTail = '';
    let stderrTail = '';
    let outputTail = '';
    let truncated = false;
    let settled = false;
    let terminating = false;
    /** @type {Error | null} */
    let pendingErr = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;

    /** @param {Error | null} err @param {number} exitCode @param {NodeJS.Signals | null} sig */
    const finish = (err, exitCode = 1, sig = null) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      opts.signal?.removeEventListener('abort', onAbort);
      const finalErr = pendingErr ?? err;
      if (finalErr) {
        reject(finalErr);
      } else {
        resolve({ exitCode, signal: sig, stdoutTail, stderrTail, outputTail, truncated });
      }
    };

    /** @param {Error} err */
    const terminateAndReject = (err) => {
      if (settled || terminating) return;
      terminating = true;
      pendingErr = err;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      opts.signal?.removeEventListener('abort', onAbort);
      const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null;
      if (pid) {
        Promise.resolve()
          .then(() => killTreeFn(pid))
          .catch(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // Ignore kill errors.
            }
          })
          .finally(() => finish(err));
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore kill errors.
        }
        finish(err);
      }
    };

    const onAbort = () => {
      terminateAndReject(new Error(`Command aborted by caller: ${cmd}`));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs > 0) {
      // Never call `.unref()` on a short-lived timer backing an awaited Promise (Node 22 exits early).
      timer = setTimeout(() => {
        terminateAndReject(new Error(`Command timed out after ${timeoutMs}ms: ${cmd}`));
      }, timeoutMs);
    }

    /** @param {'stdout' | 'stderr'} stream @param {string} text */
    const handleText = (stream, text) => {
      if (!text) return;
      const combinedRes = appendBoundedUtf8Buffer(outputTail, text, maxOutputBytes);
      outputTail = combinedRes.buffer;
      if (combinedRes.droppedChars > 0) truncated = true;

      if (stream === 'stdout') {
        const res = appendBoundedUtf8Buffer(stdoutTail, text, maxOutputBytes);
        stdoutTail = res.buffer;
        if (res.droppedChars > 0) truncated = true;
        try {
          opts.onStdout?.(text);
        } catch {
          // Do not let observer errors wedge subprocess cleanup.
        }
      } else {
        const res = appendBoundedUtf8Buffer(stderrTail, text, maxOutputBytes);
        stderrTail = res.buffer;
        if (res.droppedChars > 0) truncated = true;
        try {
          opts.onStderr?.(text);
        } catch {
          // Do not let observer errors wedge subprocess cleanup.
        }
      }
    };

    child.stdout?.on('data', (chunk) => {
      const text = Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
      handleText('stdout', text);
    });
    child.stderr?.on('data', (chunk) => {
      const text = Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
      handleText('stderr', text);
    });

    child.once('error', (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });

    child.once('close', (code, sig) => {
      const remOut = stdoutDecoder.end();
      const remErr = stderrDecoder.end();
      if (remOut) handleText('stdout', remOut);
      if (remErr) handleText('stderr', remErr);
      finish(null, typeof code === 'number' ? code : 1, sig ?? null);
    });
  });
}
