// @ts-check
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { validateReadOnlySql } from '../../shared/sql-guard.js';
import { runCpuTask } from '../../shared/worker-pool.js';
import { checkSecretGuard } from '../secret-guard.js';

const MAX_DATA_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB
const MAX_TOTAL_QUERY_BYTES = 25 * 1024 * 1024; // 25 MiB
const WORKER_TIMEOUT_MS = 15_000;

/** @type {Record<string, 'csv' | 'tsv' | 'jsonl' | 'xlsx' | 'parquet'>} */
const EXT_TO_FORMAT = {
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.jsonl': 'jsonl',
  '.ndjson': 'jsonl',
  '.xlsx': 'xlsx',
  '.parquet': 'parquet',
};

/**
 * Returns a `Uint8Array` backed by an exact-sized `ArrayBuffer` suitable for zero-copy transfer.
 *
 * @param {Buffer} buf
 * @returns {Uint8Array}
 */
function toTransferableUint8Array(buf) {
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) {
    return new Uint8Array(buf.buffer);
  }
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy;
}

/**
 * Runs a data worker task with a 15 s timeout and caller `AbortSignal` forwarding.
 *
 * @template T
 * @param {'dataInspect' | 'dataQuery'} task
 * @param {unknown} payload
 * @param {Array<ArrayBuffer>} transferList
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
async function runDataWorker(task, payload, transferList, signal) {
  if (signal?.aborted) {
    throw new Error('Request cancelled.');
  }
  const taskAc = new AbortController();
  let timedOut = false;
  let cancelled = false;
  const timer = setTimeout(() => {
    timedOut = true;
    taskAc.abort();
  }, WORKER_TIMEOUT_MS);

  const onCallerAbort = () => {
    cancelled = true;
    taskAc.abort();
  };
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  try {
    return await runCpuTask(task, payload, { signal: taskAc.signal, transferList });
  } catch (err) {
    if (cancelled || signal?.aborted) {
      throw new Error('Request cancelled.');
    }
    if (timedOut) {
      throw new Error(`${task} timed out after 15s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Resolves, validates, and reads a tabular file inside a mounted folder.
 *
 * @param {Record<string, any>} ctx
 * @param {{ mount?: string, path: string }} spec
 * @returns {Promise<{
 *   mountName: string,
 *   relPath: string,
 *   format: 'csv' | 'tsv' | 'jsonl' | 'xlsx' | 'parquet',
 *   buffer: Buffer,
 *   size: number,
 * }>}
 */
async function loadValidatedTabularFile(ctx, spec) {
  const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
    mount: typeof spec.mount === 'string' && spec.mount ? spec.mount : undefined,
    path: String(spec.path || ''),
  });
  const sec = typeof ctx.getSecurity === 'function' ? ctx.getSecurity() : {};
  const guard = checkSecretGuard(relPath, {
    enabled: sec.secretGuardEnabled !== false,
  });
  if (guard.blocked) {
    throw new Error(`Access blocked by Secret Guard: ${guard.reason || relPath}`);
  }
  const ext = path.extname(absPath).toLowerCase();
  const format = EXT_TO_FORMAT[ext];
  if (!format) {
    throw new Error(
      `Unsupported data file extension "${ext || '(none)'}". Supported: .csv, .tsv, .jsonl, .ndjson, .xlsx, .parquet.`
    );
  }
  const info = await stat(absPath);
  if (!info.isFile()) {
    throw new Error(`Path is not a file: ${relPath}`);
  }
  if (info.size > MAX_DATA_FILE_BYTES) {
    throw new Error(`File exceeds ${MAX_DATA_FILE_BYTES} byte limit (${info.size} bytes).`);
  }
  const buffer = await readFile(absPath);
  return { mountName: mount.name, relPath, format, buffer, size: info.size };
}

/**
 * Builds structured tabular data inspection and SQL query tools for `local-folder`.
 *
 * @returns {Array<import('../../shared/mcp-service-base.js').McpToolEntry>}
 */
export function createDataTools() {
  return [
    {
      name: 'data_inspect',
      category: 'read',
      requiredScope: 'folder:read',
      description:
        'Inspect schema, inferred column types, sheet names (.xlsx), row count, and bounded sample rows for local .csv, .tsv, .jsonl, .xlsx, or .parquet files inside a mounted root.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name (defaults to primary mount).' },
          path: { type: 'string', description: 'Relative path to a .csv, .tsv, .jsonl, .xlsx, or .parquet file.' },
          sheet: { type: 'string', description: 'Optional worksheet name for .xlsx files (defaults to first sheet).' },
          delimiter: { type: 'string', description: 'Optional custom delimiter for .csv/.tsv files.' },
          sampleRows: {
            type: 'integer',
            minimum: 0,
            maximum: 50,
            description: 'Number of sample rows to include (default 10, max 50).',
          },
        },
        required: ['path'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1),
        sheet: z.string().optional(),
        delimiter: z.string().max(4).optional(),
        sampleRows: z.number().int().min(0).max(50).optional(),
      }),
      handler: async (args, ctx) => {
        const loaded = await loadValidatedTabularFile(ctx, {
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path),
        });
        const u8 = toTransferableUint8Array(loaded.buffer);
        const result = await runDataWorker(
          'dataInspect',
          {
            buffer: u8,
            format: loaded.format,
            sheet: typeof args.sheet === 'string' ? args.sheet : undefined,
            delimiter: typeof args.delimiter === 'string' ? args.delimiter : undefined,
            sampleRows: args.sampleRows !== undefined ? Number(args.sampleRows) : 10,
          },
          [/** @type {ArrayBuffer} */ (u8.buffer)],
          ctx?.signal
        );
        return {
          mount: loaded.mountName,
          path: loaded.relPath,
          sizeBytes: loaded.size,
          ...result,
        };
      },
    },
    {
      name: 'data_query',
      category: 'read',
      requiredScope: 'folder:read',
      description:
        'Execute a read-only SQL query (SELECT / WITH only, single statement, capped rows and 64 KiB output) over one or more local .csv, .tsv, .jsonl, .xlsx, or .parquet files inside mounted roots.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name for single-file queries.' },
          path: {
            type: 'string',
            description: 'Relative path to a single file (bound as SQL table "data"). Omit when using "tables".',
          },
          sheet: { type: 'string', description: 'Optional worksheet name when querying a single .xlsx file.' },
          delimiter: { type: 'string', description: 'Optional delimiter when querying a single .csv/.tsv file.' },
          tables: {
            type: 'array',
            maxItems: 5,
            description: 'Optional list of up to 5 files to bind as named SQL tables for JOIN queries.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'SQL table identifier (letters, digits, underscores).' },
                mount: { type: 'string' },
                path: { type: 'string' },
                sheet: { type: 'string' },
                delimiter: { type: 'string' },
              },
              required: ['name', 'path'],
            },
          },
          sql: {
            type: 'string',
            description: 'Read-only SQL SELECT/WITH query (e.g. "SELECT * FROM data WHERE amount > 100 LIMIT 50").',
          },
          maxRows: {
            type: 'integer',
            minimum: 1,
            maximum: 1000,
            description: 'Maximum rows to return (default 200, max 1000).',
          },
        },
        required: ['sql'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1).optional(),
        sheet: z.string().optional(),
        delimiter: z.string().max(4).optional(),
        tables: z
          .array(
            z.object({
              name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
              mount: z.string().optional(),
              path: z.string().min(1),
              sheet: z.string().optional(),
              delimiter: z.string().max(4).optional(),
            })
          )
          .min(1)
          .max(5)
          .optional(),
        sql: z.string().min(1),
        maxRows: z.number().int().min(1).max(1000).optional(),
      }),
      handler: async (args, ctx) => {
        const sqlCheck = validateReadOnlySql(String(args.sql || ''), { allowExplain: false });
        if (!sqlCheck.ok) {
          throw new Error(sqlCheck.reason);
        }

        /** @type {Array<{ name: string, mount?: string, path: string, sheet?: string, delimiter?: string }>} */
        const specs =
          Array.isArray(args.tables) && args.tables.length > 0
            ? args.tables
            : typeof args.path === 'string' && args.path.trim()
              ? [
                  {
                    name: 'data',
                    mount: typeof args.mount === 'string' ? args.mount : undefined,
                    path: args.path,
                    sheet: typeof args.sheet === 'string' ? args.sheet : undefined,
                    delimiter: typeof args.delimiter === 'string' ? args.delimiter : undefined,
                  },
                ]
              : [];

        if (specs.length === 0) {
          throw new Error('Provide either "path" (bound as table "data") or a non-empty "tables" array.');
        }

        let totalBytes = 0;
        /** @type {Array<{ name: string, buffer: Uint8Array, format: 'csv' | 'tsv' | 'jsonl' | 'xlsx' | 'parquet', sheet?: string, delimiter?: string }>} */
        const workerTables = [];
        /** @type {ArrayBuffer[]} */
        const transferList = [];

        for (const spec of specs) {
          const loaded = await loadValidatedTabularFile(ctx, { mount: spec.mount, path: spec.path });
          totalBytes += loaded.size;
          if (totalBytes > MAX_TOTAL_QUERY_BYTES) {
            throw new Error(`Combined input files exceed ${MAX_TOTAL_QUERY_BYTES} byte limit.`);
          }
          const u8 = toTransferableUint8Array(loaded.buffer);
          transferList.push(/** @type {ArrayBuffer} */ (u8.buffer));
          workerTables.push({
            name: spec.name,
            buffer: u8,
            format: loaded.format,
            sheet: spec.sheet,
            delimiter: spec.delimiter,
          });
        }

        return await runDataWorker(
          'dataQuery',
          {
            tables: workerTables,
            sql: sqlCheck.sql,
            maxRows: args.maxRows !== undefined ? Number(args.maxRows) : 200,
          },
          transferList,
          ctx?.signal
        );
      },
    },
  ];
}
