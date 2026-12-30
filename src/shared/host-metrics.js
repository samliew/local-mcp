// @ts-check
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OS_TOTAL_MEM_BYTES } from './runtime-info.js';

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

const MAX_CACHED_DISK_PATHS = 16;
const FIRST_SAMPLE_DELTA_MS = 50;

/** @type {{ idle: number, total: number } | null} */
let prevCpuTotals = null;

/** @type {Map<string, HostMetricsSnapshot>} */
const cachedSnapshots = new Map();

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
 * When no previous sample exists, takes a short delta sample instead of returning
 * misleading cumulative since-boot CPU utilization.
 *
 * @returns {Promise<number>}
 */
async function sampleCpuPct() {
  let base = prevCpuTotals;
  let cur;
  if (!base) {
    base = readCpuTotals();
    // Do not call `.unref()` here: this timer backs an awaited short-lived Promise.
    await new Promise((resolve) => setTimeout(resolve, FIRST_SAMPLE_DELTA_MS));
    cur = readCpuTotals();
  } else {
    cur = readCpuTotals();
  }

  let pct = 0;
  if (cur.total > base.total) {
    const deltaTotal = cur.total - base.total;
    const deltaIdle = Math.max(0, cur.idle - base.idle);
    pct = ((deltaTotal - deltaIdle) / deltaTotal) * 100;
  }
  prevCpuTotals = cur;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

/**
 * Clears the cached metrics snapshots and CPU baseline (intended for unit tests).
 */
export function resetHostMetricsCache() {
  cachedSnapshots.clear();
  prevCpuTotals = null;
}

/**
 * Collects strictly numeric host system metrics using `node:os` and `fs.statfs()`
 * with zero subprocess/shell spawning and a 5-second default cache keyed by `diskPath`.
 *
 * @param {{ cacheMs?: number, diskPath?: string, statfsFn?: typeof statfs }} [options]
 * @returns {Promise<HostMetricsSnapshot>}
 */
export async function collectHostMetrics(options = {}) {
  const cacheMs = options.cacheMs ?? 5_000;
  const targetDisk = options.diskPath || (process.platform === 'win32' ? path.parse(process.cwd()).root : '/');
  const now = Date.now();
  const cached = cachedSnapshots.get(targetDisk);
  if (cached && cacheMs > 0 && now - cached.sampledAtMs < cacheMs) {
    return cached;
  }

  const memTotalBytes = OS_TOTAL_MEM_BYTES;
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
  const cpuPct = await sampleCpuPct();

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

  /** @type {HostMetricsSnapshot} */
  const snapshot = {
    cpuPct,
    memUsedBytes,
    memTotalBytes,
    diskUsedPct,
    loadAvg,
    uptimeSec,
    sampledAtMs: Date.now(),
  };
  if (cachedSnapshots.has(targetDisk)) {
    cachedSnapshots.delete(targetDisk);
  } else if (cachedSnapshots.size >= MAX_CACHED_DISK_PATHS) {
    const oldestKey = cachedSnapshots.keys().next().value;
    if (oldestKey !== undefined) cachedSnapshots.delete(oldestKey);
  }
  cachedSnapshots.set(targetDisk, snapshot);
  return snapshot;
}
