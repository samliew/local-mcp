// @ts-check
import { constants as fsConstants } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runCpuTask } from '../../shared/worker-pool.js';
import { checkSecretGuard } from '../secret-guard.js';

const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024; // 25 MiB
const DOCUMENT_TIMEOUT_MS = 15_000;
const PLAIN_TEXT_READ_SLACK_BYTES = 4096;
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp', '.rtf']);

/**
 * Trims an incomplete trailing multi-byte UTF-8 sequence from a byte-truncated slice.
 *
 * @param {Buffer} slice
 * @returns {Buffer}
 */
function trimIncompleteUtf8Tail(slice) {
  let i = slice.length - 1;
  let cont = 0;
  while (i >= 0 && cont < 3 && (slice[i] & 0xc0) === 0x80) {
    i -= 1;
    cont += 1;
  }
  if (i < 0) return slice;
  const lead = slice[i];
  let expectedLen = 1;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  return cont + 1 < expectedLen ? slice.subarray(0, i) : slice;
}

/**
 * Reads at most `maxChars * 4 + slack` bytes from a plain-text file using a bounded `O_NOFOLLOW` FD read,
 * avoiding loading an entire 25 MiB file into memory when `maxChars` is small.
 *
 * @param {string} absPath
 * @param {number} fileSize
 * @param {number} maxChars
 * @returns {Promise<{ text: string, truncated: boolean, isBinary: boolean }>}
 */
async function readBoundedPlainText(absPath, fileSize, maxChars) {
  const byteBudget = Math.min(fileSize, maxChars * 4 + PLAIN_TEXT_READ_SLACK_BYTES);
  if (byteBudget === 0) {
    return { text: '', truncated: false, isBinary: false };
  }
  const fh = await open(absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Path is not a regular file: ${absPath}`);
    }
    const buf = Buffer.allocUnsafe(byteBudget);
    let totalRead = 0;
    while (totalRead < byteBudget) {
      const { bytesRead } = await fh.read(buf, totalRead, byteBudget - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    const rawSlice = buf.subarray(0, totalRead);
    if (rawSlice.includes(0)) {
      return { text: '', truncated: false, isBinary: true };
    }
    const slice = totalRead < fileSize ? trimIncompleteUtf8Tail(rawSlice) : rawSlice;
    const decoded = slice.toString('utf8');
    const truncated = totalRead < fileSize || decoded.length > maxChars;
    return {
      text: decoded.slice(0, maxChars),
      truncated,
      isBinary: false,
    };
  } finally {
    await fh.close();
  }
}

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
 *   format?: 'text' | 'markdown',
 *   ocr?: boolean,
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<{
 *   totalPages: number,
 *   pageRange?: [number, number],
 *   metadata: Record<string, unknown>,
 *   truncated: boolean,
 *   text: string,
 *   outputFormat?: 'text' | 'markdown',
 *   ocrAttempted?: boolean,
 *   ocrUsed?: boolean,
 *   ocrError?: string,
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
        format: opts.format,
        ocr: opts.ocr,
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
        'Extract text or Markdown and metadata from a local PDF, Office document (.docx, .xlsx, .pptx, .odt, .ods, .odp, .rtf), or text document under a mounted root, with bounded reads, PDF page range slicing, maxChars pagination, and optional OCR fallback for scanned PDFs.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name (defaults to primary mount).' },
          path: { type: 'string', description: 'Relative path to the PDF, Office, or text document.' },
          pageStart: { type: 'integer', minimum: 1, description: 'First 1-based page to return (PDF).' },
          pageEnd: { type: 'integer', minimum: 1, description: 'Last 1-based page to return (PDF).' },
          maxChars: { type: 'integer', minimum: 200, maximum: 200000, description: 'Maximum characters to return.' },
          format: {
            type: 'string',
            enum: ['text', 'markdown'],
            description: 'Output format: "text" (default) or "markdown" (uses AST conversion for Office docs).',
          },
          ocr: {
            type: 'boolean',
            description: 'Optional OCR fallback via tesseract.js when a PDF yields empty or near-empty text.',
          },
        },
        required: ['path'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1),
        pageStart: z.number().int().min(1).optional(),
        pageEnd: z.number().int().min(1).optional(),
        maxChars: z.number().int().min(200).max(200_000).optional(),
        format: z.enum(['text', 'markdown']).optional(),
        ocr: z.boolean().optional(),
      }),
      handler: async (args, ctx) => {
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.path || ''),
        });
        const sec = typeof ctx.getSecurity === 'function' ? ctx.getSecurity() : {};
        const guard = checkSecretGuard(relPath, { enabled: sec.secretGuardEnabled !== false });
        if (guard.blocked) {
          throw new Error(`Access blocked by Secret Guard: ${guard.reason || relPath}`);
        }
        const info = await stat(absPath);
        if (!info.isFile()) {
          throw new Error(`Path is not a file: ${relPath}`);
        }
        if (info.size > MAX_DOCUMENT_BYTES) {
          throw new Error(`Document exceeds ${MAX_DOCUMENT_BYTES} byte limit (${info.size} bytes).`);
        }

        const maxChars = Number(args.maxChars ?? 30_000);
        const outputFormat = args.format === 'markdown' ? 'markdown' : 'text';
        const ocr = args.ocr === true;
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
            format: outputFormat,
            signal: ctx?.signal,
          });
          return {
            mount: mount.name,
            path: relPath,
            format: ext.slice(1),
            outputFormat: extracted.outputFormat ?? outputFormat,
            totalPages: extracted.totalPages,
            metadata: extracted.metadata,
            truncated: extracted.truncated,
            text: extracted.text,
          };
        }

        if (ext !== '.pdf') {
          const bounded = await readBoundedPlainText(absPath, info.size, maxChars);
          if (bounded.isBinary) {
            throw new Error(`Binary file detected: ${relPath}`);
          }
          return {
            mount: mount.name,
            path: relPath,
            format: ext.replace(/^\./, '') || 'text',
            outputFormat,
            totalPages: 1,
            truncated: bounded.truncated,
            text: bounded.text,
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
          format: outputFormat,
          ocr,
          signal: ctx?.signal,
        });

        return {
          mount: mount.name,
          path: relPath,
          format: 'pdf',
          outputFormat: extracted.outputFormat ?? outputFormat,
          totalPages: extracted.totalPages,
          pageRange: extracted.pageRange,
          metadata: extracted.metadata,
          truncated: extracted.truncated,
          ...(extracted.ocrAttempted ? { ocrAttempted: true, ocrUsed: Boolean(extracted.ocrUsed) } : {}),
          ...(extracted.ocrError ? { ocrError: extracted.ocrError } : {}),
          text: extracted.text,
        };
      },
    },
  ];
}
