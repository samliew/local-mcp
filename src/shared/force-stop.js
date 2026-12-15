// @ts-check
import { execFile } from 'node:child_process';
import treeKill from 'tree-kill';

/**
 * @typedef {(file: string, args: string[]) => Promise<string>} ExecFn
 */

/** @type {ExecFn} */
const defaultExec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 10_000 }, (_err, stdout) => resolve(String(stdout ?? '')));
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
    // Match English LISTENING or locale-independent unbound foreign address (0.0.0.0:0 / [::]:0)
    const isListening = cols[3].toUpperCase() === 'LISTENING' || cols[2] === '0.0.0.0:0' || cols[2] === '[::]:0';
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
    await exec('taskkill', ['/PID', String(pid), '/T', '/F']);
    return true;
  }

  const out = await exec('ps', ['-p', String(pid), '-o', 'comm=']);
  const procName = out.trim().toLowerCase();
  if (!procName || !procName.includes(expected)) return false;
  await new Promise((resolve) => {
    /** @type {(pid: number, signal?: string, cb?: (err?: Error) => void) => void} */ (
      /** @type {unknown} */ (treeKill)
    )(pid, 'SIGKILL', () => resolve(undefined));
  });
  return true;
}
