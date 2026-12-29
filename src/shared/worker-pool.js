// @ts-check
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Piscina } from 'piscina';

const WORKER_FILENAME = fileURLToPath(new URL('./workers/cpu-worker.js', import.meta.url));

/**
 * @typedef {'sharpOptimize'
 *   | 'computeDiff'
 *   | 'extractDocument'
 *   | 'extractZip'
 *   | 'astScanFiles'
 *   | 'dataInspect'
 *   | 'dataQuery'
 *   | 'pdfInspectForm'
 *   | 'pdfFillForm'
 *   | 'pdfMerge'
 *   | 'pdfStamp'
 *   | 'scoreVectors'} CpuWorkerTaskName
 */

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
    resourceLimits: {
      maxOldGenerationSizeMb: 512,
      maxYoungGenerationSizeMb: 64,
    },
  });
  return sharedPool;
}

const DEFAULT_CPU_TASK_TIMEOUT_MS = 60_000;

/**
 * Executes a named CPU task on the shared `Piscina` worker pool with `AbortSignal`
 * and optional zero-copy `transferList` support.
 *
 * @template T
 * @param {CpuWorkerTaskName} task
 * @param {unknown} payload
 * @param {{ signal?: AbortSignal, transferList?: Array<ArrayBuffer | MessagePort> }} [options]
 * @returns {Promise<T>}
 */
export async function runCpuTask(task, payload, options = {}) {
  if (options.signal?.aborted) {
    throw new Error('Task aborted');
  }
  const pool = getWorkerPool();
  const timeoutMs =
    typeof (/** @type {{ timeoutMs?: unknown }} */ (options).timeoutMs) === 'number'
      ? Math.max(1_000, /** @type {{ timeoutMs: number }} */ (options).timeoutMs)
      : DEFAULT_CPU_TASK_TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => {
    ac.abort(new Error(`CPU worker task "${task}" timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const onCallerAbort = () => ac.abort(options.signal?.reason ?? new Error('Task aborted'));
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  /** @type {{ signal?: AbortSignal, transferList?: any[] }} */
  const runOpts = { signal: ac.signal };
  if (Array.isArray(options.transferList) && options.transferList.length > 0) {
    runOpts.transferList = options.transferList;
  }
  try {
    return /** @type {T} */ (await pool.run({ task, payload }, runOpts));
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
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
