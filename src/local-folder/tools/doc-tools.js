// @ts-check
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runCpuTask } from '../../shared/worker-pool.js';
import { checkSecretGuard } from '../secret-guard.js';

const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024; // 25 MiB
const DOCUMENT_TIMEOUT_MS = 15_000;
const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp', '.rtf']);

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
 * Runs PDF or Office document extraction on the shared `Piscina` worker pool with a 15s timeout
 * and `AbortSignal` cancellation.
 *
 * @param {{
 *   kind: 'pdf' | 'office',
 *   buffer: Buffer,
 *   pageStart?: number,
 *   pageEnd?: number,
 *   maxChars: number,
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<{
 *   totalPages: number,
 *   pageRange?: [number, number],
 *   metadata: Record<string, unknown>,
 *   truncated: boolean,
 *   text: string,
 * }>}
 */
async function extractDocumentInWorker(opts) {
  if (opts.signal?.aborted) {
    throw new Error('Request cancelled.');
  }
  const taskAc = new AbortController();
  let timedOut = false;
  let cancelled = false;
  const timer = setTimeout(() => {
    timedOut = true;
    taskAc.abort();
  }, DOCUMENT_TIMEOUT_MS);
  timer.unref?.();

  const onCallerAbort = () => {
    cancelled = true;
    taskAc.abort();
  };
  opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const u8 = toTransferableUint8Array(opts.buffer);
  try {
    return await runCpuTask(
      'extractDocument',
      {
        kind: opts.kind,
        buffer: u8,
        pageStart: opts.pageStart,
        pageEnd: opts.pageEnd,
        maxChars: opts.maxChars,
      },
      {
        signal: taskAc.signal,
        transferList: [/** @type {ArrayBuffer} */ (u8.buffer)],
      }
    );
  } catch (err) {
    if (cancelled || opts.signal?.aborted) {
      throw new Error('Request cancelled.');
    }
    if (timedOut) {
      throw new Error(
        opts.kind === 'office'
          ? 'Office document extraction timed out after 15s.'
          : 'PDF extraction timed out after 15s.'
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Extracts text and metadata from a local PDF, Office document (`.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods`, `.odp`, `.rtf`),
 * or plain-text/Markdown document inside a mounted root.
 *
 * @returns {Array<import('../../shared/mcp-service-base.js').McpToolEntry>}
 */
export function createDocTools() {
  return [
    {
      name: 'read_document',
      category: 'read',
      requiredScope: 'folder:read',
      description:
        'Extract text and metadata from a local PDF, Office document (.docx, .xlsx, .pptx, .odt, .ods, .odp, .rtf), or text document under a mounted root, with optional page range and maxChars pagination.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name (defaults to primary mount).' },
          path: { type: 'string', description: 'Relative path to the PDF, Office, or text document.' },
          pageStart: { type: 'integer', minimum: 1, description: 'First 1-based page to return (PDF).' },
          pageEnd: { type: 'integer', minimum: 1, description: 'Last 1-based page to return (PDF).' },
          maxChars: { type: 'integer', minimum: 200, maximum: 200000, description: 'Maximum characters to return.' },
        },
        required: ['path'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1),
        pageStart: z.number().int().min(1).optional(),
        pageEnd: z.number().int().min(1).optional(),
        maxChars: z.number().int().min(200).max(200_000).optional(),
      }),
      handler: async (args, ctx) => {
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.path || ''),
        });
        const sec = typeof ctx.getSecurity === 'function' ? ctx.getSecurity() : {};
        if (sec.secretGuardEnabled !== false) {
          const guard = checkSecretGuard(relPath);
          if (guard.blocked) {
            throw new Error(`Access blocked by Secret Guard: ${guard.reason || relPath}`);
          }
        }
        const info = await stat(absPath);
        if (!info.isFile()) {
          throw new Error(`Path is not a file: ${relPath}`);
        }
        if (info.size > MAX_DOCUMENT_BYTES) {
          throw new Error(`Document exceeds ${MAX_DOCUMENT_BYTES} byte limit (${info.size} bytes).`);
        }

        const maxChars = Number(args.maxChars ?? 30_000);
        const ext = path.extname(absPath).toLowerCase();

        if (OFFICE_EXTENSIONS.has(ext)) {
          if (ctx?.signal?.aborted) {
            throw new Error('Request cancelled.');
          }
          const buf = await readFile(absPath);
          const extracted = await extractDocumentInWorker({
            kind: 'office',
            buffer: buf,
            maxChars,
            signal: ctx?.signal,
          });
          return {
            mount: mount.name,
            path: relPath,
            format: ext.slice(1),
            totalPages: extracted.totalPages,
            metadata: extracted.metadata,
            truncated: extracted.truncated,
            text: extracted.text,
          };
        }

        if (ext !== '.pdf') {
          const rawBuf = await readFile(absPath);
          if (rawBuf.includes(0)) {
            throw new Error(`Binary file detected: ${relPath}`);
          }
          const raw = rawBuf.toString('utf8');
          const truncated = raw.length > maxChars;
          return {
            mount: mount.name,
            path: relPath,
            format: ext.replace(/^\./, '') || 'text',
            totalPages: 1,
            truncated,
            text: raw.slice(0, maxChars),
          };
        }

        if (ctx?.signal?.aborted) {
          throw new Error('Request cancelled.');
        }
        const buf = await readFile(absPath);
        const extracted = await extractDocumentInWorker({
          kind: 'pdf',
          buffer: buf,
          pageStart: args.pageStart !== undefined ? Number(args.pageStart) : undefined,
          pageEnd: args.pageEnd !== undefined ? Number(args.pageEnd) : undefined,
          maxChars,
          signal: ctx?.signal,
        });

        return {
          mount: mount.name,
          path: relPath,
          format: 'pdf',
          totalPages: extracted.totalPages,
          pageRange: extracted.pageRange,
          metadata: extracted.metadata,
          truncated: extracted.truncated,
          text: extracted.text,
        };
      },
    },
  ];
}
