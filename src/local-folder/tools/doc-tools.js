// @ts-check
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseOffice } from 'officeparser';
import { extractText, getMeta } from 'unpdf';
import { z } from 'zod';
import { checkSecretGuard } from '../secret-guard.js';

const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024; // 25 MiB
const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp', '.rtf']);

/**
 * Picks safe string metadata fields from an OfficeParser metadata object.
 *
 * @param {unknown} rawMeta
 * @returns {Record<string, string>}
 */
function pickOfficeMetadata(rawMeta) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!rawMeta || typeof rawMeta !== 'object') return out;
  const meta = /** @type {Record<string, unknown>} */ (rawMeta);
  for (const key of ['title', 'author', 'subject', 'creator', 'description']) {
    if (typeof meta[key] === 'string' && meta[key].trim()) {
      out[key] = meta[key].trim().slice(0, 500);
    }
  }
  return out;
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
          const OFFICE_TIMEOUT_MS = 15_000;
          /** @type {NodeJS.Timeout | undefined} */
          let officeTimer;
          /** @type {(() => void) | undefined} */
          let onOfficeAbort;
          const { text: rawExtracted, metadata } = await Promise.race([
            (async () => {
              const ast = await parseOffice(buf);
              const rendered = await ast.to('text');
              return {
                text: String(rendered?.value ?? '')
                  .replace(/\r\n/g, '\n')
                  .trimEnd(),
                metadata: pickOfficeMetadata(ast?.metadata),
              };
            })(),
            new Promise((_, reject) => {
              officeTimer = setTimeout(
                () => reject(new Error('Office document extraction timed out after 15s.')),
                OFFICE_TIMEOUT_MS
              );
              officeTimer.unref?.();
              if (ctx?.signal) {
                if (ctx.signal.aborted) reject(new Error('Request cancelled.'));
                else {
                  onOfficeAbort = () => reject(new Error('Request cancelled.'));
                  ctx.signal.addEventListener('abort', onOfficeAbort, { once: true });
                }
              }
            }),
          ]).finally(() => {
            if (officeTimer) clearTimeout(officeTimer);
            if (onOfficeAbort) ctx?.signal?.removeEventListener('abort', onOfficeAbort);
          });

          const truncated = rawExtracted.length > maxChars;
          return {
            mount: mount.name,
            path: relPath,
            format: ext.slice(1),
            totalPages: 1,
            metadata,
            truncated,
            text: rawExtracted.slice(0, maxChars),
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

        const buf = await readFile(absPath);
        const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const PDF_TIMEOUT_MS = 15_000;
        /** @type {NodeJS.Timeout | undefined} */
        let pdfTimer;
        /** @type {(() => void) | undefined} */
        let onPdfAbort;
        const [{ totalPages, text: pages }, metaRes] = await Promise.race([
          Promise.all([
            extractText(data, { mergePages: false }),
            getMeta(data).catch(() => ({ info: {}, metadata: null })),
          ]),
          new Promise((_, reject) => {
            pdfTimer = setTimeout(() => reject(new Error('PDF extraction timed out after 15s.')), PDF_TIMEOUT_MS);
            pdfTimer.unref?.();
            if (ctx?.signal) {
              if (ctx.signal.aborted) reject(new Error('Request cancelled.'));
              else {
                onPdfAbort = () => reject(new Error('Request cancelled.'));
                ctx.signal.addEventListener('abort', onPdfAbort, { once: true });
              }
            }
          }),
        ]).finally(() => {
          if (pdfTimer) clearTimeout(pdfTimer);
          if (onPdfAbort) ctx?.signal?.removeEventListener('abort', onPdfAbort);
        });

        const pageList = Array.isArray(pages) ? pages : [String(pages || '')];
        const pStart = Math.max(1, Number(args.pageStart ?? 1));
        const pEnd = Math.min(totalPages || pageList.length, Number(args.pageEnd ?? pageList.length));
        if (args.pageStart !== undefined && args.pageEnd !== undefined && pStart > pEnd) {
          throw new Error(`Invalid page range: pageStart (${pStart}) > pageEnd (${pEnd}).`);
        }
        const selected = pageList.slice(pStart - 1, Math.max(pStart - 1, pEnd));
        const joined = selected
          .map((pageText, idx) => `--- Page ${pStart + idx} ---\n${String(pageText || '').trim()}`)
          .join('\n\n');
        const truncated = joined.length > maxChars;

        return {
          mount: mount.name,
          path: relPath,
          format: 'pdf',
          totalPages: totalPages || pageList.length,
          pageRange: [pStart, pEnd],
          metadata: metaRes?.info ?? {},
          truncated,
          text: joined.slice(0, maxChars),
        };
      },
    },
  ];
}
