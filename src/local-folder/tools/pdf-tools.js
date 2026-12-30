// @ts-check
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, mkdir, open, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { z } from 'zod';
import { runCpuTask } from '../../shared/worker-pool.js';
import { checkSecretGuard } from '../secret-guard.js';

const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MiB
const WORKER_TIMEOUT_MS = 15_000;
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * Runs a PDF worker task with a 15 s timeout and caller `AbortSignal` forwarding.
 *
 * @template T
 * @param {'pdfInspectForm' | 'pdfFillForm' | 'pdfMerge' | 'pdfStamp'} task
 * @param {unknown} payload
 * @param {Array<ArrayBuffer>} transferList
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
async function runPdfWorker(task, payload, transferList, signal) {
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
 * Atomically writes binary bytes to `targetPath` via a sibling temporary file + rename.
 *
 * @param {string} targetPath
 * @param {Uint8Array} bytes
 * @returns {Promise<void>}
 */
async function writeBytesAtomically(targetPath, bytes) {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.lmcp-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmpPath, bytes);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Validates a source PDF inside a mounted root (actual bytes are read inside the worker after realpath verification).
 *
 * @param {Record<string, any>} ctx
 * @param {{ mount?: string, path: string }} spec
 * @returns {Promise<{ mountName: string, mountRoot: string, relPath: string, absPath: string, size: number }>}
 */
async function loadValidatedPdf(ctx, spec) {
  const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
    mount: typeof spec.mount === 'string' && spec.mount ? spec.mount : undefined,
    path: String(spec.path || ''),
  });
  const sec = typeof ctx.getSecurity === 'function' ? ctx.getSecurity() : {};
  const guard = checkSecretGuard(relPath, { enabled: sec.secretGuardEnabled !== false });
  if (guard.blocked) {
    throw new Error(`Access blocked by Secret Guard: ${guard.reason || relPath}`);
  }
  if (path.extname(absPath).toLowerCase() !== '.pdf') {
    throw new Error(`Expected a .pdf file: ${relPath}`);
  }
  const info = await stat(absPath);
  if (!info.isFile()) {
    throw new Error(`Path is not a file: ${relPath}`);
  }
  if (info.size > MAX_PDF_BYTES) {
    throw new Error(`PDF exceeds ${MAX_PDF_BYTES} byte limit (${info.size} bytes).`);
  }
  return { mountName: mount.name, mountRoot: mount.rootPath, relPath, absPath, size: info.size };
}

/**
 * Validates a writable PDF destination path against Read-Only mode, mount confinement, and Secret Guard.
 *
 * @param {Record<string, any>} ctx
 * @param {{ mount?: string, path: string }} spec
 * @returns {Promise<{
 *   mount: { name: string, readOnly?: boolean },
 *   absPath: string,
 *   relPath: string,
 *   sec: Record<string, any>,
 *   existedBefore: boolean,
 * }>}
 */
async function validatePdfDestination(ctx, spec) {
  const sec = typeof ctx.getSecurity === 'function' ? ctx.getSecurity() : {};
  if (sec.readOnly) {
    throw new Error('Local Folder is in Read-Only mode.');
  }
  const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
    mount: typeof spec.mount === 'string' && spec.mount ? spec.mount : undefined,
    path: String(spec.path || ''),
  });
  if (mount.readOnly) {
    throw new Error(`Mount "${mount.name}" is read-only.`);
  }
  const guard = checkSecretGuard(relPath, {
    isWrite: true,
    shellEnabled: sec.shellEnabled,
    enabled: sec.secretGuardEnabled !== false,
  });
  if (guard.blocked) {
    throw new Error(guard.reason || `Write blocked by Secret Guard: ${relPath}`);
  }
  if (path.extname(absPath).toLowerCase() !== '.pdf') {
    throw new Error(`Destination must have a .pdf extension: ${relPath}`);
  }
  let existedBefore;
  try {
    await access(absPath);
    existedBefore = true;
  } catch {
    existedBefore = false;
  }
  return { mount, absPath, relPath, sec, existedBefore };
}

/**
 * Requests operator approval with a structured preview when `requireWriteApproval` is enabled.
 *
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} sec
 * @param {string} toolName
 * @param {string} mountName
 * @param {string} relPath
 * @param {string} title
 * @param {Record<string, string>} fields
 */
async function maybeApprovePdfWrite(ctx, sec, toolName, mountName, relPath, title, fields) {
  if (!sec.requireWriteApproval) return;
  if (typeof ctx.requestApproval !== 'function') {
    throw new Error(`Write operation "${toolName}" requires operator approval, but approval queue is unavailable.`);
  }
  const decision = await ctx.requestApproval(toolName, `${mountName}:${relPath}`, {
    scopeKey: `folder:${mountName}:${relPath}`,
    preview: {
      kind: 'structured',
      title,
      filePath: `${mountName}/${relPath}`,
      fields,
    },
  });
  if (!decision.approved) {
    throw new Error(`Operator denied ${toolName}: ${decision.reason}`);
  }
  // Re-check live security policy after approval resolves (TOCTOU protection)
  const liveSec = typeof ctx.getSecurity === 'function' ? ctx.getSecurity() : {};
  if (liveSec.readOnly) {
    throw new Error('Local Folder switched to Read-Only mode while awaiting approval; write aborted.');
  }
  const liveMount = ctx.mounts?.getMount?.(mountName);
  if (!liveMount || liveMount.readOnly) {
    throw new Error(`Mount "${mountName}" is read-only or no longer mounted; write aborted.`);
  }
  const liveGuard = checkSecretGuard(relPath, {
    isWrite: true,
    shellEnabled: liveSec.shellEnabled,
    enabled: liveSec.secretGuardEnabled !== false,
  });
  if (liveGuard.blocked) {
    throw new Error(liveGuard.reason || `Write blocked by Secret Guard after approval: ${relPath}`);
  }
  if (typeof ctx.mounts?.resolvePath === 'function') {
    const resolved = await ctx.mounts.resolvePath({ mount: mountName, path: relPath });
    if (typeof ctx.mounts?.verifyWithinMount === 'function') {
      await ctx.mounts.verifyWithinMount(resolved.absPath, resolved.mount.name);
    }
  }
}

/**
 * Builds PDF form inspection, filling, merging, and stamping tools for `local-folder`.
 *
 * @returns {Array<import('../../shared/mcp-service-base.js').McpToolEntry>}
 */
export function createPdfTools() {
  return [
    {
      name: 'pdf_inspect_form',
      category: 'read',
      requiredScope: 'folder:read',
      description:
        'Inspect a local PDF inside a mounted root to list page count, page dimensions, document metadata, and AcroForm fields (names, types, current values, and options).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name (defaults to primary mount).' },
          path: { type: 'string', description: 'Relative path to the PDF file.' },
        },
        required: ['path'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1),
      }),
      handler: async (args, ctx) => {
        const loaded = await loadValidatedPdf(ctx, {
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path),
        });
        const inspected = await runPdfWorker(
          'pdfInspectForm',
          { filePath: loaded.absPath, mountRoot: loaded.mountRoot, maxBytes: MAX_PDF_BYTES },
          [],
          ctx?.signal
        );
        return {
          mount: loaded.mountName,
          path: loaded.relPath,
          sizeBytes: loaded.size,
          ...inspected,
        };
      },
    },
    {
      name: 'pdf_fill_form',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Fill AcroForm fields (text, checkbox, dropdown, radio, option list) in a local PDF and write the result atomically to outputPath inside a mounted root.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name (defaults to primary mount).' },
          path: { type: 'string', description: 'Relative path to the source PDF.' },
          outputPath: { type: 'string', description: 'Relative destination path for the filled PDF.' },
          fields: {
            type: 'object',
            description: 'Map of AcroForm field names to values (string, boolean, or string[]).',
            additionalProperties: true,
          },
          flatten: { type: 'boolean', description: 'If true, flattens form fields into static page content.' },
        },
        required: ['path', 'outputPath', 'fields'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1),
        outputPath: z.string().min(1),
        fields: z.record(z.string(), z.union([z.string(), z.boolean(), z.array(z.string())])),
        flatten: z.boolean().optional(),
      }),
      handler: async (args, ctx) => {
        const mountArg = typeof args.mount === 'string' ? args.mount : undefined;
        const dest = await validatePdfDestination(ctx, { mount: mountArg, path: String(args.outputPath) });
        const loaded = await loadValidatedPdf(ctx, { mount: mountArg, path: String(args.path) });
        const fields = /** @type {Record<string, string | boolean | string[]>} */ (args.fields);
        const flatten = Boolean(args.flatten);

        await maybeApprovePdfWrite(
          ctx,
          dest.sec,
          'pdf_fill_form',
          dest.mount.name,
          dest.relPath,
          `${dest.existedBefore ? 'Overwrite' : 'Create'} filled PDF ${dest.relPath}`,
          {
            Source: `${loaded.mountName}/${loaded.relPath}`,
            Destination: `${dest.mount.name}/${dest.relPath}`,
            Fields: Object.keys(fields).join(', ') || '(none)',
            Flatten: flatten ? 'yes' : 'no',
          }
        );

        const result =
          /** @type {{ buffer: Uint8Array, filledFields: string[], skippedFields: string[], flattened: boolean }} */ (
            await runPdfWorker(
              'pdfFillForm',
              { filePath: loaded.absPath, mountRoot: loaded.mountRoot, maxBytes: MAX_PDF_BYTES, fields, flatten },
              [],
              ctx?.signal
            )
          );

        await writeBytesAtomically(dest.absPath, result.buffer);
        return {
          ok: true,
          mount: dest.mount.name,
          path: dest.relPath,
          sizeBytes: result.buffer.byteLength,
          filledFields: result.filledFields,
          skippedFields: result.skippedFields,
          flattened: result.flattened,
        };
      },
    },
    {
      name: 'pdf_merge',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Merge 2 to 20 local PDFs (with optional 1-based pageStart/pageEnd ranges) into a single PDF written atomically to outputPath.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional default mount name for outputPath and inputs.' },
          inputs: {
            type: 'array',
            minItems: 2,
            maxItems: 20,
            items: {
              type: 'object',
              properties: {
                mount: { type: 'string' },
                path: { type: 'string' },
                pageStart: { type: 'integer', minimum: 1 },
                pageEnd: { type: 'integer', minimum: 1 },
              },
              required: ['path'],
            },
          },
          outputPath: { type: 'string', description: 'Relative destination path for the merged PDF.' },
        },
        required: ['inputs', 'outputPath'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        inputs: z
          .array(
            z.object({
              mount: z.string().optional(),
              path: z.string().min(1),
              pageStart: z.number().int().min(1).optional(),
              pageEnd: z.number().int().min(1).optional(),
            })
          )
          .min(2)
          .max(20),
        outputPath: z.string().min(1),
      }),
      handler: async (args, ctx) => {
        const defaultMount = typeof args.mount === 'string' ? args.mount : undefined;
        const dest = await validatePdfDestination(ctx, { mount: defaultMount, path: String(args.outputPath) });
        const inputSpecs =
          /** @type {Array<{ mount?: string, path: string, pageStart?: number, pageEnd?: number }>} */ (args.inputs);

        let totalBytes = 0;
        /** @type {Array<{ filePath: string, mountRoot: string, maxBytes: number, pageStart?: number, pageEnd?: number }>} */
        const workerInputs = [];
        /** @type {string[]} */
        const sourceLabels = [];

        for (const item of inputSpecs) {
          const loaded = await loadValidatedPdf(ctx, {
            mount: item.mount ?? defaultMount,
            path: item.path,
          });
          totalBytes += loaded.size;
          if (totalBytes > MAX_PDF_BYTES) {
            throw new Error(`Combined input PDFs exceed ${MAX_PDF_BYTES} byte limit.`);
          }
          workerInputs.push({
            filePath: loaded.absPath,
            mountRoot: loaded.mountRoot,
            maxBytes: MAX_PDF_BYTES,
            pageStart: item.pageStart,
            pageEnd: item.pageEnd,
          });
          sourceLabels.push(`${loaded.mountName}/${loaded.relPath}`);
        }

        await maybeApprovePdfWrite(
          ctx,
          dest.sec,
          'pdf_merge',
          dest.mount.name,
          dest.relPath,
          `${dest.existedBefore ? 'Overwrite' : 'Create'} merged PDF ${dest.relPath}`,
          {
            Sources: sourceLabels.join(', '),
            Destination: `${dest.mount.name}/${dest.relPath}`,
            InputCount: String(workerInputs.length),
          }
        );

        const result = /** @type {{ buffer: Uint8Array, totalPages: number, sourcePages: number[] }} */ (
          await runPdfWorker('pdfMerge', { inputs: workerInputs }, [], ctx?.signal)
        );

        await writeBytesAtomically(dest.absPath, result.buffer);
        return {
          ok: true,
          mount: dest.mount.name,
          path: dest.relPath,
          sizeBytes: result.buffer.byteLength,
          totalPages: result.totalPages,
          sourcePages: result.sourcePages,
        };
      },
    },
    {
      name: 'pdf_stamp',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Stamp watermark, header, or footer text onto all or selected 1-based pages of a local PDF and write the result atomically to outputPath.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name (defaults to primary mount).' },
          path: { type: 'string', description: 'Relative path to the source PDF.' },
          outputPath: { type: 'string', description: 'Relative destination path for the stamped PDF.' },
          text: { type: 'string', description: 'Stamp or watermark text.' },
          position: {
            type: 'string',
            enum: ['center', 'top-left', 'top-right', 'bottom-left', 'bottom-right'],
            description: 'Stamp placement (default "center").',
          },
          pages: {
            type: 'array',
            items: { type: 'integer', minimum: 1 },
            description: 'Optional 1-based page numbers to stamp (defaults to all pages).',
          },
          fontSize: { type: 'number', minimum: 8, maximum: 72 },
          opacity: { type: 'number', minimum: 0.05, maximum: 1 },
          rotation: { type: 'number', minimum: -180, maximum: 180 },
        },
        required: ['path', 'outputPath', 'text'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1),
        outputPath: z.string().min(1),
        text: z.string().min(1).max(200),
        position: z.enum(['center', 'top-left', 'top-right', 'bottom-left', 'bottom-right']).optional(),
        pages: z.array(z.number().int().min(1)).optional(),
        fontSize: z.number().min(8).max(72).optional(),
        opacity: z.number().min(0.05).max(1).optional(),
        rotation: z.number().min(-180).max(180).optional(),
      }),
      handler: async (args, ctx) => {
        const mountArg = typeof args.mount === 'string' ? args.mount : undefined;
        const dest = await validatePdfDestination(ctx, { mount: mountArg, path: String(args.outputPath) });
        const loaded = await loadValidatedPdf(ctx, { mount: mountArg, path: String(args.path) });
        const stampText = String(args.text);
        const position = /** @type {'center' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'} */ (
          args.position ?? 'center'
        );

        await maybeApprovePdfWrite(
          ctx,
          dest.sec,
          'pdf_stamp',
          dest.mount.name,
          dest.relPath,
          `${dest.existedBefore ? 'Overwrite' : 'Create'} stamped PDF ${dest.relPath}`,
          {
            Source: `${loaded.mountName}/${loaded.relPath}`,
            Destination: `${dest.mount.name}/${dest.relPath}`,
            Text: stampText,
            Position: position,
          }
        );

        const result = /** @type {{ buffer: Uint8Array, stampedPages: number, totalPages: number }} */ (
          await runPdfWorker(
            'pdfStamp',
            {
              filePath: loaded.absPath,
              mountRoot: loaded.mountRoot,
              maxBytes: MAX_PDF_BYTES,
              text: stampText,
              position,
              pages: Array.isArray(args.pages) ? args.pages : undefined,
              fontSize: args.fontSize !== undefined ? Number(args.fontSize) : undefined,
              opacity: args.opacity !== undefined ? Number(args.opacity) : undefined,
              rotation: args.rotation !== undefined ? Number(args.rotation) : undefined,
            },
            [],
            ctx?.signal
          )
        );

        await writeBytesAtomically(dest.absPath, result.buffer);
        return {
          ok: true,
          mount: dest.mount.name,
          path: dest.relPath,
          sizeBytes: result.buffer.byteLength,
          stampedPages: result.stampedPages,
          totalPages: result.totalPages,
        };
      },
    },
    {
      name: 'pdf_split',
      category: 'write',
      requiredScope: 'folder:write',
      readOnlyAllowed: false,
      description:
        'Split a page range (e.g. pages: "1-3" or "1,3,5-7", or startPage/endPage) from a local PDF into a new PDF written atomically to outputPath inside a mounted root.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name (defaults to primary mount).' },
          path: { type: 'string', description: 'Relative path to the source PDF.' },
          outputPath: { type: 'string', description: 'Relative destination path for the split PDF.' },
          pages: {
            type: 'string',
            description: 'Optional 1-based page selection string (e.g. "1-3" or "1,3,5-7").',
          },
          startPage: { type: 'integer', minimum: 1, description: 'Optional 1-based inclusive start page.' },
          endPage: { type: 'integer', minimum: 1, description: 'Optional 1-based inclusive end page.' },
        },
        required: ['path', 'outputPath'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1),
        outputPath: z.string().min(1),
        pages: z.string().min(1).optional(),
        startPage: z.number().int().min(1).optional(),
        endPage: z.number().int().min(1).optional(),
      }),
      handler: async (args, ctx) => {
        const mountArg = typeof args.mount === 'string' ? args.mount : undefined;
        const dest = await validatePdfDestination(ctx, { mount: mountArg, path: String(args.outputPath) });
        const loaded = await loadValidatedPdf(ctx, { mount: mountArg, path: String(args.path) });
        const pagesArg = typeof args.pages === 'string' ? args.pages.trim() : undefined;
        const startPageArg = typeof args.startPage === 'number' ? args.startPage : undefined;
        const endPageArg = typeof args.endPage === 'number' ? args.endPage : undefined;
        if (!pagesArg && startPageArg === undefined && endPageArg === undefined) {
          throw new Error('Provide either pages (e.g. "1-3") or startPage/endPage.');
        }

        const rangeSummary =
          pagesArg ||
          `${startPageArg !== undefined ? startPageArg : 1}-${endPageArg !== undefined ? endPageArg : 'end'}`;

        await maybeApprovePdfWrite(
          ctx,
          dest.sec,
          'pdf_split',
          dest.mount.name,
          dest.relPath,
          `${dest.existedBefore ? 'Overwrite' : 'Create'} split PDF ${dest.relPath}`,
          {
            Source: `${loaded.mountName}/${loaded.relPath}`,
            Destination: `${dest.mount.name}/${dest.relPath}`,
            Pages: rangeSummary,
          }
        );

        if (loaded.mountRoot) {
          const rawCandidate = path.resolve(loaded.mountRoot, String(args.path));
          const rawLst = await lstat(rawCandidate).catch(() => null);
          if (rawLst?.isSymbolicLink()) {
            throw new Error(`Source PDF must not be a symlink: ${loaded.relPath}`);
          }
        }
        const fh = await open(loaded.absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
        let srcBytes;
        try {
          const st = await fh.stat();
          if (!st.isFile()) {
            throw new Error(`Path is not a regular file: ${loaded.relPath}`);
          }
          if (st.size > MAX_PDF_BYTES) {
            throw new Error(`PDF exceeds ${MAX_PDF_BYTES} byte limit (${st.size} bytes).`);
          }
          srcBytes = await fh.readFile();
        } finally {
          await fh.close();
        }

        const srcDoc = await PDFDocument.load(srcBytes, { ignoreEncryption: false });
        const totalPages = srcDoc.getPageCount();
        /** @type {number[]} */
        const selectedPages = [];

        if (pagesArg) {
          for (const rawPart of pagesArg.split(',')) {
            const part = rawPart.trim();
            if (!part) continue;
            const rangeMatch = /^(\d+)-(\d+)$/.exec(part);
            if (rangeMatch) {
              const a = Number(rangeMatch[1]);
              const b = Number(rangeMatch[2]);
              if (a < 1 || b < a || b > totalPages) {
                throw new Error(`Invalid page range "${part}" for PDF with ${totalPages} page(s).`);
              }
              for (let p = a; p <= b; p++) selectedPages.push(p);
            } else if (/^\d+$/.test(part)) {
              const p = Number(part);
              if (p < 1 || p > totalPages) {
                throw new Error(`Page ${p} is out of range for PDF with ${totalPages} page(s).`);
              }
              selectedPages.push(p);
            } else {
              throw new Error(`Invalid page specification "${part}". Use formats like "1-3" or "1,3,5-7".`);
            }
          }
        } else {
          const start = startPageArg ?? 1;
          const end = endPageArg ?? totalPages;
          if (start < 1 || end < start || end > totalPages) {
            throw new Error(`Invalid page range ${start}-${end} for PDF with ${totalPages} page(s).`);
          }
          for (let p = start; p <= end; p++) selectedPages.push(p);
        }

        if (selectedPages.length === 0) {
          throw new Error('No pages selected to split.');
        }

        const outDoc = await PDFDocument.create();
        const copied = await outDoc.copyPages(
          srcDoc,
          selectedPages.map((p) => p - 1)
        );
        for (const page of copied) {
          outDoc.addPage(page);
        }
        const outBytes = await outDoc.save();
        await writeBytesAtomically(dest.absPath, outBytes);

        return {
          ok: true,
          mount: dest.mount.name,
          path: dest.relPath,
          sizeBytes: outBytes.byteLength,
          sourcePages: totalPages,
          pageCount: selectedPages.length,
          pages: selectedPages,
        };
      },
    },
  ];
}
