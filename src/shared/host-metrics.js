// @ts-check
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * @typedef {Object} HostMetricsSnapshot
 * @property {number} cpuPct
 * @property {number} memUsedBytes
 * @property {number} memTotalBytes
 * @property {number | null} diskUsedPct
 * @property {[number, number, number]} loadAvg
 * @property {number} uptimeSec
 * @property {number} sampledAtMs
 */

/** @type {{ idle: number, total: number } | null} */
let prevCpuTotals = null;

/** @type {HostMetricsSnapshot | null} */
let cachedSnapshot = null;

/**
 * Computes aggregate CPU idle and total ticks across all logical cores.
 *
 * @returns {{ idle: number, total: number }}
 */
function readCpuTotals() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/**
 * Computes CPU usage percentage (`0`–`100`, 1 decimal place) from `os.cpus()`.
 *
 * @returns {number}
 */
function sampleCpuPct() {
  const cur = readCpuTotals();
  let pct = 0;
  if (prevCpuTotals && cur.total > prevCpuTotals.total) {
    const deltaTotal = cur.total - prevCpuTotals.total;
    const deltaIdle = Math.max(0, cur.idle - prevCpuTotals.idle);
    pct = ((deltaTotal - deltaIdle) / deltaTotal) * 100;
  } else if (cur.total > 0) {
    pct = ((cur.total - cur.idle) / cur.total) * 100;
  }
  prevCpuTotals = cur;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

/**
 * Clears the cached metrics snapshot (intended for unit tests).
 */
export function resetHostMetricsCache() {
  cachedSnapshot = null;
  prevCpuTotals = null;
}

/**
 * Collects strictly numeric host system metrics using `node:os` and `fs.statfs()`
 * with zero subprocess/shell spawning and a 5-second default cache.
 *
 * @param {{ cacheMs?: number, diskPath?: string, statfsFn?: typeof statfs }} [options]
 * @returns {Promise<HostMetricsSnapshot>}
 */
export async function collectHostMetrics(options = {}) {
  const cacheMs = options.cacheMs ?? 5_000;
  const now = Date.now();
  if (cachedSnapshot && cacheMs > 0 && now - cachedSnapshot.sampledAtMs < cacheMs) {
    return cachedSnapshot;
  }

  const memTotalBytes = Math.max(0, Number(os.totalmem()) || 0);
  const memFreeBytes = Math.max(0, Number(os.freemem()) || 0);
  const memUsedBytes = Math.max(0, memTotalBytes - memFreeBytes);
  const rawLoad = os.loadavg();
  /** @type {[number, number, number]} */
  const loadAvg = [
    Math.round((Number(rawLoad[0]) || 0) * 100) / 100,
    Math.round((Number(rawLoad[1]) || 0) * 100) / 100,
    Math.round((Number(rawLoad[2]) || 0) * 100) / 100,
  ];
  const uptimeSec = Math.max(0, Math.floor(Number(os.uptime()) || 0));
  const cpuPct = sampleCpuPct();

  const targetDisk = options.diskPath || (process.platform === 'win32' ? path.parse(process.cwd()).root : '/');
  const doStatfs = options.statfsFn ?? statfs;
  /** @type {number | null} */
  let diskUsedPct = null;
  try {
    const st = await doStatfs(targetDisk);
    const totalBlocks = Number(st.blocks) || 0;
    const freeBlocks = Number(st.bfree) || 0;
    if (totalBlocks > 0) {
      const usedRatio = Math.max(0, Math.min(1, (totalBlocks - freeBlocks) / totalBlocks));
      diskUsedPct = Math.round(usedRatio * 1000) / 10;
    }
  } catch {
    diskUsedPct = null;
  }

  cachedSnapshot = {
    cpuPct,
    memUsedBytes,
    memTotalBytes,
    diskUsedPct,
    loadAvg,
    uptimeSec,
    sampledAtMs: now,
  };
  return cachedSnapshot;
}
