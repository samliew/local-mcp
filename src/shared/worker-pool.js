// @ts-check
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Piscina } from 'piscina';

const WORKER_FILENAME = fileURLToPath(new URL('./workers/cpu-worker.js', import.meta.url));

/** @type {Piscina | null} */
let sharedPool = null;

/**
 * Returns (or lazily initializes) the shared `Piscina` CPU worker pool.
 *
 * @param {{ maxThreads?: number, idleTimeout?: number }} [options]
 * @returns {Piscina}
 */
export function getWorkerPool(options = {}) {
  if (sharedPool) return sharedPool;
  const cpuCount = Math.max(1, os.cpus().length);
  const maxThreads = options.maxThreads ?? Math.min(4, Math.max(1, cpuCount - 1));
  sharedPool = new Piscina({
    filename: WORKER_FILENAME,
    minThreads: 0,
    maxThreads,
    idleTimeout: options.idleTimeout ?? 30_000,
    maxQueue: 64,
  });
  return sharedPool;
}

/**
 * Executes a named CPU task on the shared `Piscina` worker pool with `AbortSignal` support.
 *
 * @template T
 * @param {'sharpOptimize' | 'computeDiff'} task
 * @param {unknown} payload
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<T>}
 */
export async function runCpuTask(task, payload, options = {}) {
  if (options.signal?.aborted) {
    throw new Error('Task aborted');
  }
  const pool = getWorkerPool();
  return /** @type {Promise<T>} */ (pool.run({ task, payload }, { signal: options.signal }));
}

/**
 * Destroys the shared worker pool cleanly during shutdown.
 *
 * @returns {Promise<void>}
 */
export async function destroyWorkerPool() {
  if (!sharedPool) return;
  const pool = sharedPool;
  sharedPool = null;
  await pool.destroy();
}
