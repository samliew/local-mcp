// @ts-check
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runCpuTask } from '../../shared/worker-pool.js';
import { checkSecretGuard } from '../secret-guard.js';

const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MiB
const WORKER_TIMEOUT_MS = 15_000;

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
 * Validates and reads a source PDF inside a mounted root.
 *
 * @param {Record<string, any>} ctx
 * @param {{ mount?: string, path: string }} spec
 * @returns {Promise<{ mountName: string, relPath: string, absPath: string, buffer: Buffer, size: number }>}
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
  const buffer = await readFile(absPath);
  return { mountName: mount.name, relPath, absPath, buffer, size: info.size };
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
  return { mount, absPath, relPath, sec, existedBefore: existsSync(absPath) };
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
        const u8 = toTransferableUint8Array(loaded.buffer);
        const inspected = await runPdfWorker(
          'pdfInspectForm',
          { buffer: u8 },
          [/** @type {ArrayBuffer} */ (u8.buffer)],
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

        const u8 = toTransferableUint8Array(loaded.buffer);
        const result =
          /** @type {{ buffer: Uint8Array, filledFields: string[], skippedFields: string[], flattened: boolean }} */ (
            await runPdfWorker(
              'pdfFillForm',
              { buffer: u8, fields, flatten },
              [/** @type {ArrayBuffer} */ (u8.buffer)],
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
        /** @type {Array<{ buffer: Uint8Array, pageStart?: number, pageEnd?: number }>} */
        const workerInputs = [];
        /** @type {ArrayBuffer[]} */
        const transferList = [];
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
          const u8 = toTransferableUint8Array(loaded.buffer);
          transferList.push(/** @type {ArrayBuffer} */ (u8.buffer));
          workerInputs.push({
            buffer: u8,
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
          await runPdfWorker('pdfMerge', { inputs: workerInputs }, transferList, ctx?.signal)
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

        const u8 = toTransferableUint8Array(loaded.buffer);
        const result = /** @type {{ buffer: Uint8Array, stampedPages: number, totalPages: number }} */ (
          await runPdfWorker(
            'pdfStamp',
            {
              buffer: u8,
              text: stampText,
              position,
              pages: Array.isArray(args.pages) ? args.pages : undefined,
              fontSize: args.fontSize !== undefined ? Number(args.fontSize) : undefined,
              opacity: args.opacity !== undefined ? Number(args.opacity) : undefined,
              rotation: args.rotation !== undefined ? Number(args.rotation) : undefined,
            },
            [/** @type {ArrayBuffer} */ (u8.buffer)],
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
  ];
}
