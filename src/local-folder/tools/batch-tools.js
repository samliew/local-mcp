// @ts-check
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { checkSecretGuard } from '../secret-guard.js';
import { createFsTools } from './fs-tools.js';

const MAX_SAFE_READ_BYTES = 5 * 1024 * 1024;
const READ_FILES_TOTAL_BUDGET = 1024 * 1024;
const DEFAULT_BATCH_SEARCH_CHARS = 8500;
const HARD_MAX_BATCH_SEARCH_CHARS = 32768;
const BATCH_SEARCH_CONCURRENCY = 4;

/**
 * Runs an async worker over items with bounded concurrency, preserving output order.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await worker(items[idx], idx);
      }
    })
  );
  return results;
}

/**
 * Parses a `"path:start-end,s2-e2"` lineRanges specification string.
 *
 * @param {string} spec
 * @returns {{ path: string, ranges: Array<[number, number]> } | null}
 */
function parseLineRangeSpec(spec) {
  const trimmed = spec.trim();
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx <= 0) return null;
  const filePath = trimmed.slice(0, colonIdx).trim();
  const rangePart = trimmed.slice(colonIdx + 1).trim();
  if (!filePath || !rangePart) return null;
  /** @type {Array<[number, number]>} */
  const ranges = [];
  for (const token of rangePart.split(',')) {
    const m = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(token);
    if (!m) return null;
    const start = Math.max(1, Number(m[1]));
    const end = m[2] ? Math.max(start, Number(m[2])) : start;
    ranges.push([start, end]);
  }
  return ranges.length > 0 ? { path: filePath, ranges } : null;
}

/**
 * Creates tools that collapse many round trips into one call.
 *
 * @returns {import('./fs-tools.js').FolderToolDefinition[]}
 */
export function createBatchTools() {
  const fsTools = createFsTools();
  const findTool = (/** @type {string} */ name) => {
    const tool = fsTools.find((t) => t.name === name);
    if (!tool) throw new Error(`${name} tool is required by batch-tools.`);
    return tool;
  };
  const editTool = findTool('edit_file');
  const findFilesTool = findTool('find_files');
  const searchFilesTool = findTool('search_files');
  const outlineTool = findTool('file_outline');
  const readSymbolTool = findTool('read_symbol');
  const listDirTool = findTool('list_directory');
  const mkdirTool = findTool('create_directory');
  const moveTool = findTool('move_file');
  const deleteTool = findTool('delete_file');

  return [
    {
      name: 'batch_edit',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Apply edit_file operations to many files in one call (each file gets its own Undo snapshot). Stops at the first failure unless continueOnError is true.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          continue_on_error: { type: 'boolean' },
          files: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              description: 'Same arguments as edit_file (mount, path, oldText/newText, edits[], startLine/endLine).',
              properties: { mount: { type: 'string' }, path: { type: 'string' } },
              required: ['path'],
            },
          },
        },
        required: ['files'],
      },
      handler: async (args, ctx) => {
        const files = Array.isArray(args.files) ? args.files : [];
        if (files.length === 0) throw new Error('files must be a non-empty array.');
        if (files.length > 50) throw new Error('batch_edit supports at most 50 files per call.');
        const continueOnError = args.continue_on_error === true;
        /** @type {Array<{ path: string, ok: boolean, error?: string, result?: unknown }>} */
        const results = [];
        let failed = 0;
        for (const [i, raw] of files.entries()) {
          if (ctx.signal?.aborted) throw new Error('Request cancelled.');
          const item = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
          const itemPath = String(item.path ?? '');
          try {
            const result = await editTool.handler(item, ctx);
            results.push({ path: itemPath, ok: true, result });
          } catch (err) {
            failed += 1;
            results.push({ path: itemPath, ok: false, error: err instanceof Error ? err.message : String(err) });
            if (!continueOnError) break;
          }
          ctx.reportProgress?.(i + 1, files.length, `Edited ${itemPath}`);
        }
        return { ok: failed === 0, applied: results.length - failed, failed, results };
      },
    },
    {
      name: 'batch_search',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Run up to 20 text, regex, or glob queries concurrently with a shared character budget.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          max_chars: { type: 'number', description: 'Shared character budget (default: 8500, max: 32768).' },
          queries: {
            type: 'array',
            maxItems: 20,
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['text', 'regex', 'glob'] },
                pattern: { type: 'string' },
                mount: { type: 'string' },
                path: { type: 'string', description: 'Subdirectory filter (supported for type="glob").' },
                max_results: { type: 'number' },
                case_sensitive: { type: 'boolean' },
                context_lines: { type: 'number' },
              },
              required: ['type', 'pattern'],
            },
          },
        },
        required: ['queries'],
      },
      handler: async (args, ctx) => {
        const queries = Array.isArray(args.queries) ? args.queries : [];
        if (queries.length === 0) throw new Error('queries must be a non-empty array.');
        if (queries.length > 20) throw new Error('batch_search supports at most 20 queries per call.');
        const defaultMount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined;
        const maxChars = Math.min(
          HARD_MAX_BATCH_SEARCH_CHARS,
          Math.max(200, Number(args.max_chars) || DEFAULT_BATCH_SEARCH_CHARS)
        );

        const rawResults = await mapWithConcurrency(queries, BATCH_SEARCH_CONCURRENCY, async (raw) => {
          if (ctx.signal?.aborted) throw new Error('Request cancelled.');
          const q = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
          const type = String(q.type || 'text');
          const pattern = String(q.pattern ?? '');
          const mount = typeof q.mount === 'string' && q.mount.trim() ? q.mount.trim() : defaultMount;
          try {
            if (type === 'glob') {
              const res = await findFilesTool.handler(
                {
                  ...(mount ? { mount } : {}),
                  ...(typeof q.path === 'string' ? { path: q.path } : {}),
                  pattern,
                  ...(typeof q.max_results === 'number' ? { max_results: q.max_results } : {}),
                },
                ctx
              );
              return { type, pattern, mount, ok: true, result: res };
            }
            if (type === 'text' || type === 'regex') {
              if (q.glob !== undefined) {
                return {
                  type,
                  pattern,
                  mount,
                  ok: false,
                  error: 'Unsupported option "glob" for text/regex queries in batch_search.',
                };
              }
              if (typeof q.path === 'string' && q.path.trim()) {
                return {
                  type,
                  pattern,
                  mount,
                  ok: false,
                  error: 'Unsupported option "path" for text/regex queries in batch_search.',
                };
              }
              const res = await searchFilesTool.handler(
                {
                  ...(mount ? { mount } : {}),
                  query: pattern,
                  is_regex: type === 'regex',
                  ...(typeof q.case_sensitive === 'boolean' ? { case_sensitive: q.case_sensitive } : {}),
                  ...(typeof q.context_lines === 'number' ? { context_lines: q.context_lines } : {}),
                  ...(typeof q.max_results === 'number' ? { max_results: q.max_results } : {}),
                },
                ctx
              );
              return { type, pattern, mount, ok: true, result: res };
            }
            return { type, pattern, mount, ok: false, error: `Unsupported query type "${type}".` };
          } catch (err) {
            return { type, pattern, mount, ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        });

        let usedChars = 0;
        let truncated = false;
        /** @type {Array<Record<string, unknown>>} */
        const results = [];
        for (const item of rawResults) {
          const serialized = JSON.stringify(item);
          if (usedChars + serialized.length > maxChars && results.length > 0) {
            truncated = true;
            break;
          }
          usedChars += serialized.length;
          results.push(item);
        }

        return { ok: true, count: results.length, totalQueries: queries.length, truncated, maxChars, results };
      },
    },
    {
      name: 'read_slices',
      category: 'read',
      requiredScope: 'folder:read',
      description:
        'Fetch AST outlines, disjoint line ranges (slices or lineRanges strings), and named symbols in one call with a shared byte budget.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          outlines: { type: 'array', items: { type: 'string' } },
          slices: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                mount: { type: 'string' },
                path: { type: 'string' },
                ranges: {
                  type: 'array',
                  items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
                },
              },
              required: ['path', 'ranges'],
            },
          },
          line_ranges: {
            type: 'array',
            items: { type: 'string' },
            description: 'Shorthand slice specs like "path/to/file.js:1-20,40-60".',
          },
          symbols: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                mount: { type: 'string' },
                path: { type: 'string' },
                symbol: { type: 'string' },
              },
              required: ['path', 'symbol'],
            },
          },
          max_bytes: { type: 'number' },
        },
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const defaultMount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined;
        const maxBytes = Math.min(
          READ_FILES_TOTAL_BUDGET,
          Math.max(1024, Number(args.max_bytes) || READ_FILES_TOTAL_BUDGET)
        );
        let usedBytes = 0;
        let budgetExceeded = false;

        /** @param {unknown} payload */
        const consumeBudget = (payload) => {
          const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
          if (usedBytes + bytes > maxBytes) {
            budgetExceeded = true;
            return false;
          }
          usedBytes += bytes;
          return true;
        };

        const MAX_READ_SLICES_ITEMS = 50;
        const outlines = Array.isArray(args.outlines) ? args.outlines : [];
        const totalRequestedItems =
          outlines.length +
          (Array.isArray(args.slices) ? args.slices.length : 0) +
          (Array.isArray(args.line_ranges) ? args.line_ranges.length : 0) +
          (Array.isArray(args.symbols) ? args.symbols.length : 0);
        if (totalRequestedItems > MAX_READ_SLICES_ITEMS) {
          throw new Error(
            `read_slices accepts at most ${MAX_READ_SLICES_ITEMS} combined items (received ${totalRequestedItems}).`
          );
        }
        /** @type {Array<Record<string, unknown>>} */
        const outlinesOut = [];
        const rawOutlines = await mapWithConcurrency(outlines, BATCH_SEARCH_CONCURRENCY, async (rawPath) => {
          const p = String(rawPath || '');
          try {
            const res = await outlineTool.handler({ ...(defaultMount ? { mount: defaultMount } : {}), path: p }, ctx);
            return { path: p, ok: true, result: res };
          } catch (err) {
            return { path: p, ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        });
        for (const item of rawOutlines) {
          if (budgetExceeded) break;
          if (item.ok && !consumeBudget(item.result)) break;
          outlinesOut.push(item);
        }

        /** @type {Array<{ mount?: string, path: string, ranges: Array<[number, number]> }>} */
        const allSlices = [];
        if (Array.isArray(args.slices)) {
          for (const s of args.slices) {
            if (!s || typeof s !== 'object') continue;
            const item = /** @type {Record<string, unknown>} */ (s);
            const ranges = Array.isArray(item.ranges)
              ? item.ranges
                  .filter((r) => Array.isArray(r) && r.length >= 2)
                  .map(
                    (r) =>
                      /** @type {[number, number]} */ ([Math.max(1, Number(r[0]) || 1), Math.max(1, Number(r[1]) || 1)])
                  )
              : [];
            allSlices.push({
              mount: typeof item.mount === 'string' && item.mount.trim() ? item.mount.trim() : defaultMount,
              path: String(item.path || ''),
              ranges,
            });
          }
        }
        if (Array.isArray(args.line_ranges)) {
          for (const spec of args.line_ranges) {
            const parsed = parseLineRangeSpec(String(spec || ''));
            if (parsed) {
              allSlices.push({ mount: defaultMount, path: parsed.path, ranges: parsed.ranges });
            } else {
              allSlices.push({ mount: defaultMount, path: String(spec || ''), ranges: [] });
            }
          }
        }

        /** @type {Array<Record<string, unknown>>} */
        const slicesOut = [];
        if (!budgetExceeded && allSlices.length > 0) {
          const rawSlices = await mapWithConcurrency(allSlices, BATCH_SEARCH_CONCURRENCY, async (s) => {
            if (s.ranges.length === 0) {
              return { path: s.path, ok: false, error: `Invalid line range specification "${s.path}".` };
            }
            try {
              const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
                mount: s.mount,
                path: s.path,
                mustExist: true,
              });
              const guard = checkSecretGuard(relPath, { enabled: sgEnabled });
              if (guard.blocked) throw new Error(guard.reason);
              const st = await stat(absPath);
              if (!st.isFile()) throw new Error(`Path "${relPath}" is not a file.`);
              if (st.size > MAX_SAFE_READ_BYTES) {
                throw new Error(`File exceeds maximum safe read size (${MAX_SAFE_READ_BYTES} bytes).`);
              }
              // Fast binary probe on the first 8 KiB before streaming lines
              const fh = await open(absPath, 'r');
              try {
                const probe = Buffer.alloc(Math.min(8192, st.size));
                if (probe.length > 0) {
                  const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
                  if (probe.subarray(0, bytesRead).includes(0)) {
                    throw new Error(`Binary file "${relPath}" cannot be read as text.`);
                  }
                }
              } finally {
                await fh.close();
              }
              const maxNeededLine = Math.max(...s.ranges.map(([, endRaw]) => Math.max(1, endRaw)));
              /** @type {string[][]} */
              const collected = s.ranges.map(() => []);
              let lineNo = 0;
              let stoppedEarly = false;
              const stream = createReadStream(absPath, { encoding: 'utf8' });
              const rl = createInterface({ input: stream, crlfDelay: Infinity });
              try {
                for await (const line of rl) {
                  lineNo += 1;
                  if (line.includes('\0')) {
                    throw new Error(`Binary file "${relPath}" cannot be read as text.`);
                  }
                  for (let idx = 0; idx < s.ranges.length; idx += 1) {
                    const [startRaw, endRaw] = s.ranges[idx];
                    const startLine = Math.max(1, startRaw);
                    const endLine = Math.max(startLine, endRaw);
                    if (lineNo >= startLine && lineNo <= endLine) {
                      collected[idx].push(line);
                    }
                  }
                  if (lineNo >= maxNeededLine) {
                    stoppedEarly = true;
                    break;
                  }
                }
              } finally {
                rl.close();
                stream.destroy();
              }
              const effectiveLines = Math.max(1, lineNo);
              const excerpts = s.ranges.map(([startRaw, endRaw], idx) => {
                const startLine = Math.min(Math.max(1, startRaw), effectiveLines);
                const endLine = Math.min(Math.max(startLine, endRaw), lineNo);
                return {
                  startLine,
                  endLine,
                  content: collected[idx].join('\n'),
                };
              });
              return {
                mount: mount.name,
                path: relPath,
                ...(stoppedEarly ? {} : { totalLines: lineNo }),
                ok: true,
                excerpts,
              };
            } catch (err) {
              return { path: s.path, ok: false, error: err instanceof Error ? err.message : String(err) };
            }
          });
          for (const entry of rawSlices) {
            if (budgetExceeded) break;
            if (entry.ok && !consumeBudget(entry)) break;
            slicesOut.push(entry);
          }
        }

        /** @type {Array<Record<string, unknown>>} */
        const symbolsOut = [];
        const symbols = Array.isArray(args.symbols) ? args.symbols.filter((s) => s && typeof s === 'object') : [];
        if (!budgetExceeded && symbols.length > 0) {
          const rawSymbols = await mapWithConcurrency(symbols, BATCH_SEARCH_CONCURRENCY, async (rawSym) => {
            const item = /** @type {Record<string, unknown>} */ (rawSym);
            const mount = typeof item.mount === 'string' && item.mount.trim() ? item.mount.trim() : defaultMount;
            const p = String(item.path || '');
            const symbol = String(item.symbol || '');
            try {
              const res = await readSymbolTool.handler({ ...(mount ? { mount } : {}), path: p, symbol }, ctx);
              return { path: p, symbol, ok: true, result: res };
            } catch (err) {
              return { path: p, symbol, ok: false, error: err instanceof Error ? err.message : String(err) };
            }
          });
          for (const item of rawSymbols) {
            if (budgetExceeded) break;
            if (item.ok && !consumeBudget(item.result)) break;
            symbolsOut.push(item);
          }
        }

        return {
          outlines: outlinesOut,
          slices: slicesOut,
          symbols: symbolsOut,
          usedBytes,
          maxBytes,
          budgetExceeded,
        };
      },
    },
    {
      name: 'batch_stat',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Stat up to 50 paths in one call (existence, type, size, mtimeMs, and Secret Guard status).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          paths: { type: 'array', maxItems: 50, items: { type: 'string' } },
        },
        required: ['paths'],
      },
      handler: async (args, ctx) => {
        const paths = Array.isArray(args.paths) ? args.paths : [];
        if (paths.length === 0) throw new Error('paths must be a non-empty array.');
        if (paths.length > 50) throw new Error('batch_stat supports at most 50 paths per call.');
        const sec = ctx.getSecurity();
        const sgEnabled = sec.secretGuardEnabled !== false;
        const defaultMount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined;

        const entries = await Promise.all(
          paths.map(async (rawPath) => {
            const p = String(rawPath || '');
            try {
              const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
                mount: defaultMount,
                path: p,
                mustExist: false,
              });
              const guard = checkSecretGuard(relPath, { enabled: sgEnabled });
              if (guard.blocked) {
                return { mount: mount.name, path: relPath, exists: false, secretBlocked: true };
              }
              try {
                const st = await stat(absPath);
                return {
                  mount: mount.name,
                  path: relPath,
                  exists: true,
                  type: st.isDirectory() ? 'dir' : 'file',
                  size: st.size,
                  mtimeMs: st.mtimeMs,
                };
              } catch {
                return { mount: mount.name, path: relPath, exists: false };
              }
            } catch (err) {
              return { path: p, exists: false, error: err instanceof Error ? err.message : String(err) };
            }
          })
        );

        return { entries };
      },
    },
    {
      name: 'list_directories',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'List up to 20 directories in one call with a per-directory entry cap.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          paths: { type: 'array', maxItems: 20, items: { type: 'string' } },
          max_entries_per_dir: {
            type: 'number',
            description: 'Optional max entries returned per directory (default: 100).',
          },
        },
        required: ['paths'],
      },
      handler: async (args, ctx) => {
        const paths = Array.isArray(args.paths) ? args.paths : [];
        if (paths.length === 0) throw new Error('paths must be a non-empty array.');
        if (paths.length > 20) throw new Error('list_directories supports at most 20 directories per call.');
        const defaultMount = typeof args.mount === 'string' && args.mount.trim() ? args.mount.trim() : undefined;
        const maxEntries = Math.min(500, Math.max(1, Number(args.max_entries_per_dir) || 100));

        const directories = await Promise.all(
          paths.map(async (rawPath) => {
            const p = String(rawPath ?? '');
            try {
              const res = /** @type {{ mount: string, path: string, items: Array<{ name: string, type: string }> }} */ (
                await listDirTool.handler({ ...(defaultMount ? { mount: defaultMount } : {}), path: p }, ctx)
              );
              const truncated = res.items.length > maxEntries;
              const entries = truncated ? res.items.slice(0, maxEntries) : res.items;
              return { mount: res.mount, path: res.path, entries, truncated };
            } catch (err) {
              return { path: p, error: err instanceof Error ? err.message : String(err) };
            }
          })
        );

        return { directories };
      },
    },
    {
      name: 'batch_file_ops',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Execute sequential mkdir, move, or non-recursive delete file operations (up to 50 ops) with per-op Undo snapshots. Stops on first error unless continueOnError is true.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          continue_on_error: { type: 'boolean' },
          ops: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                op: { type: 'string', enum: ['mkdir', 'move', 'delete'] },
                mount: { type: 'string' },
                path: { type: 'string' },
                destination: { type: 'string' },
              },
              required: ['op', 'path'],
            },
          },
        },
        required: ['ops'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('batch_file_ops is blocked in Read-Only mode.');
        const ops = Array.isArray(args.ops) ? args.ops : [];
        if (ops.length === 0) throw new Error('ops must be a non-empty array.');
        if (ops.length > 50) throw new Error('batch_file_ops supports at most 50 operations per call.');
        if (sec.requireWriteApproval) {
          if (typeof ctx.requestApproval !== 'function') {
            throw new Error(
              'Write operation "batch_file_ops" requires operator approval, but approval queue is unavailable.'
            );
          }
          const summary = ops.map((o) => `${String(o?.op || '?')}:${String(o?.path || '')}`).join(', ');
          const decision = await ctx.requestApproval(
            'batch_file_ops',
            `${ops.length} op(s): ${summary.slice(0, 160)}`,
            { grantable: false }
          );
          if (!decision.approved) {
            throw new Error(`Operator denied batch_file_ops: ${decision.reason}`);
          }
          if (ctx.getSecurity().readOnly) {
            throw new Error('batch_file_ops blocked: Local Folder entered Read-Only mode while awaiting approval.');
          }
        }
        const innerCtx = {
          ...ctx,
          getSecurity: () => ({ ...ctx.getSecurity(), requireWriteApproval: false }),
          requestApproval: undefined,
        };
        const continueOnError = args.continue_on_error === true;
        /** @type {Array<{ op: string, path: string, ok: boolean, result?: unknown, error?: string }>} */
        const results = [];
        let failed = 0;

        for (const [i, raw] of ops.entries()) {
          if (ctx.signal?.aborted) throw new Error('Request cancelled.');
          const item = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {});
          const op = String(item.op || '');
          const itemPath = String(item.path ?? '');
          const mount = typeof item.mount === 'string' && item.mount.trim() ? item.mount.trim() : undefined;
          try {
            /** @type {unknown} */
            let result;
            if (op === 'mkdir') {
              result = await mkdirTool.handler({ ...(mount ? { mount } : {}), path: itemPath }, innerCtx);
            } else if (op === 'move') {
              const destination = String(item.destination ?? '');
              if (!destination) throw new Error('destination is required for move operations.');
              result = await moveTool.handler(
                { ...(mount ? { mount } : {}), from: itemPath, to: destination },
                innerCtx
              );
            } else if (op === 'delete') {
              result = await deleteTool.handler({ ...(mount ? { mount } : {}), path: itemPath }, innerCtx);
            } else {
              throw new Error(`Unsupported file operation "${op}".`);
            }
            results.push({ op, path: itemPath, ok: true, result });
          } catch (err) {
            failed += 1;
            results.push({ op, path: itemPath, ok: false, error: err instanceof Error ? err.message : String(err) });
            if (!continueOnError) break;
          }
          ctx.reportProgress?.(i + 1, ops.length, `${op} ${itemPath}`);
        }

        return { ok: failed === 0, applied: results.length - failed, failed, results };
      },
    },
  ];
}
