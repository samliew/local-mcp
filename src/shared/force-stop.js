// @ts-check
import { execFile } from 'node:child_process';
import treeKill from 'tree-kill';

/**
 * @typedef {(file: string, args: string[]) => Promise<string>} ExecFn
 */

/** @type {ExecFn} */
const defaultExec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { shell: false, windowsHide: true, timeout: 10_000 }, (_err, stdout) =>
      resolve(String(stdout ?? ''))
    );
  });

/**
 * Executes a command and rejects on non-zero exit (used when checking `taskkill` status).
 *
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<string>}
 */
const defaultExecStrict = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { shell: false, windowsHide: true, timeout: 10_000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout ?? ''));
    });
  });

/**
 * Parses PIDs listening on a TCP port from `netstat -ano` output (Windows).
 *
 * @param {string} output
 * @param {number} port
 * @returns {number[]}
 */
export function parseNetstatListeners(output, port) {
  /** @type {Set<number>} */
  const pids = new Set();
  for (const line of output.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || cols[0].toUpperCase() !== 'TCP') continue;
    const state = cols[3].toUpperCase();
    // Match English LISTENING or locale-independent unbound foreign address (excluding BOUND/CLOSED/TIME_WAIT)
    const isUnboundNonListener =
      state === 'BOUND' || state === 'CLOSED' || state === 'CLOSE_WAIT' || state === 'TIME_WAIT';
    const isListening =
      state === 'LISTENING' || (!isUnboundNonListener && (cols[2] === '0.0.0.0:0' || cols[2] === '[::]:0'));
    if (!isListening) continue;
    if (!cols[1].endsWith(`:${port}`)) continue;
    const pid = Number(cols[4]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

/**
 * Finds PIDs listening on a TCP port.
 *
 * @param {number} port
 * @param {ExecFn} [exec]
 * @param {NodeJS.Platform} [platform]
 * @returns {Promise<number[]>}
 */
export async function findListeningPids(port, exec = defaultExec, platform = process.platform) {
  if (platform === 'win32') {
    return parseNetstatListeners(await exec('netstat', ['-ano', '-p', 'tcp']), port);
  }
  const out = await exec('lsof', ['-t', `-iTCP:${port}`, '-sTCP:LISTEN']);
  return out
    .split(/\s+/)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * Force-kills every process listening on the port, including child trees.
 *
 * @param {number} port
 * @param {ExecFn} [exec]
 * @param {NodeJS.Platform} [platform]
 * @returns {Promise<number[]>} PIDs targeted.
 */
export async function forceKillPort(port, exec = defaultExec, platform = process.platform) {
  const pids = (await findListeningPids(port, exec, platform)).filter((p) => p !== process.pid);
  for (const pid of pids) {
    if (platform === 'win32') {
      await exec('taskkill', ['/PID', String(pid), '/T', '/F']);
    } else {
      await new Promise((resolve) => {
        /** @type {(pid: number, signal?: string, cb?: (err?: Error) => void) => void} */ (
          /** @type {unknown} */ (treeKill)
        )(pid, 'SIGKILL', () => resolve(undefined));
      });
    }
  }
  return pids;
}

/**
 * Force-kills a specific PID only if its live process name matches `expectedNameSubstring`,
 * preventing accidental kills if the OS has already reused the PID.
 *
 * @param {number} pid
 * @param {string} expectedNameSubstring
 * @param {ExecFn} [exec]
 * @param {NodeJS.Platform} [platform]
 * @returns {Promise<boolean>} True if the process matched and was targeted.
 */
export async function forceKillPidIfNameMatches(
  pid,
  expectedNameSubstring,
  exec = defaultExec,
  platform = process.platform
) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  const expected = String(expectedNameSubstring ?? '')
    .trim()
    .toLowerCase();
  if (!expected) return false;

  if (platform === 'win32') {
    const out = await exec('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
    const firstLine = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('"'));
    if (!firstLine) return false;
    const match = /^"([^"]+)"/.exec(firstLine);
    const procName = (match?.[1] ?? '').toLowerCase();
    if (!procName.includes(expected)) return false;
    try {
      const killExec = exec === defaultExec ? defaultExecStrict : exec;
      await killExec('taskkill', ['/PID', String(pid), '/T', '/F']);
      return true;
    } catch {
      return false;
    }
  }

  let procText = (await exec('ps', ['-p', String(pid), '-o', 'args='])).trim().toLowerCase();
  if (!procText) {
    procText = (await exec('ps', ['-p', String(pid), '-o', 'comm='])).trim().toLowerCase();
  }
  const truncatedExpected = expected.length > 15 ? expected.slice(0, 15) : expected;
  if (!procText || (!procText.includes(expected) && !procText.includes(truncatedExpected))) return false;
  await new Promise((resolve) => {
    /** @type {(pid: number, signal?: string, cb?: (err?: Error) => void) => void} */ (
      /** @type {unknown} */ (treeKill)
    )(pid, 'SIGKILL', () => resolve(undefined));
  });
  return true;
}

/**
 * Terminates a process tree cleanly. On Windows, invokes `taskkill /PID <pid> /T /F` via
 * `execFile` (`shell: false`, `windowsHide: true`) instead of `tree-kill`'s `exec()` call so
 * no console window flashes. On POSIX, uses `tree-kill` with `SIGTERM` -> `SIGKILL` escalation.
 *
 * @param {number} pid
 * @param {{ exec?: ExecFn, platform?: NodeJS.Platform }} [options]
 * @returns {Promise<void>}
 */
export async function killProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? defaultExec;
  if (platform === 'win32') {
    const killExec = exec === defaultExec ? defaultExecStrict : exec;
    try {
      await killExec('taskkill', ['/PID', String(pid), '/T', '/F']);
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process already exited.
      }
    }
    return;
  }

  await new Promise((resolve) => {
    let settled = false;
    /** @type {NodeJS.Timeout | null} */
    let pollTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      resolve(undefined);
    };
    const tk = /** @type {(pid: number, signal?: string, cb?: (err?: Error) => void) => void} */ (
      /** @type {unknown} */ (treeKill)
    );
    const escalate = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      try {
        tk(pid, 'SIGKILL', () => finish());
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Process already exited.
        }
        finish();
      }
    };
    const isAlive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return /** @type {NodeJS.ErrnoException} */ (err)?.code === 'EPERM';
      }
    };
    const fallbackTimer = setTimeout(() => {
      if (!isAlive()) finish();
      else escalate();
    }, 1_500);
    fallbackTimer.unref?.();
    try {
      tk(pid, 'SIGTERM', (err) => {
        if (err) {
          escalate();
          return;
        }
        if (!isAlive()) {
          finish();
          return;
        }
        pollTimer = setInterval(() => {
          if (!isAlive()) finish();
        }, 100);
        pollTimer.unref?.();
      });
    } catch {
      escalate();
    }
  });
}
