// @ts-check
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
/** @type {Promise<typeof import('sharp')> | null} */
let _sharpPromise = null;
/** @type {Promise<typeof import('diff')> | null} */
let _diffPromise = null;
/** @type {Promise<typeof import('./data-worker-tasks.js')> | null} */
let _dataTasksPromise = null;
/** @type {Promise<typeof import('./pdf-worker-tasks.js')> | null} */
let _pdfTasksPromise = null;

function loadSharp() {
  return (_sharpPromise ??= import('sharp'));
}
function loadDiff() {
  return (_diffPromise ??= import('diff'));
}
function loadDataTasks() {
  return (_dataTasksPromise ??= import('./data-worker-tasks.js'));
}
function loadPdfTasks() {
  return (_pdfTasksPromise ??= import('./pdf-worker-tasks.js'));
}

/**
 * Resizes and compresses an image buffer using `sharp` inside a worker thread.
 *
 * @param {{
 *   buffer: Uint8Array | ArrayBuffer,
 *   maxWidth?: number,
 *   quality?: number,
 *   format?: 'jpeg' | 'webp' | 'png',
 * }} payload
 * @returns {Promise<{ buffer: Uint8Array, mimeType: string, width: number, height: number }>}
 */
async function sharpOptimize(payload) {
  const input =
    payload.buffer instanceof ArrayBuffer
      ? Buffer.from(payload.buffer)
      : Buffer.from(payload.buffer.buffer, payload.buffer.byteOffset, payload.buffer.byteLength);
  const maxWidth = Number.isFinite(payload.maxWidth) && Number(payload.maxWidth) > 0 ? Number(payload.maxWidth) : 1280;
  const quality = Number.isFinite(payload.quality) ? Math.min(100, Math.max(10, Number(payload.quality))) : 80;
  const format = payload.format ?? 'webp';

  const { default: sharp } = await loadSharp();
  let pipeline = sharp(input, { failOn: 'none' }).resize({
    width: maxWidth,
    withoutEnlargement: true,
  });

  /** @type {string} */
  let mimeType;
  if (format === 'jpeg') {
    pipeline = pipeline.jpeg({ quality, mozjpeg: true });
    mimeType = 'image/jpeg';
  } else if (format === 'png') {
    pipeline = pipeline.png({ compressionLevel: 9 });
    mimeType = 'image/png';
  } else {
    pipeline = pipeline.webp({ quality });
    mimeType = 'image/webp';
  }

  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
  return {
    buffer: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    mimeType,
    width: info.width ?? 0,
    height: info.height ?? 0,
  };
}

/**
 * Computes a unified diff patch in a worker thread.
 *
 * @param {{ fileName: string, oldText: string, newText: string, context?: number }} payload
 * @returns {Promise<string>}
 */
async function computeDiff(payload) {
  const { createPatch } = await loadDiff();
  return createPatch(payload.fileName, payload.oldText, payload.newText, '', '', {
    context: payload.context ?? 3,
  });
}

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
 * Extracts text or Markdown and metadata from a PDF (`unpdf`, with optional `tesseract.js` OCR fallback)
 * or Office document (`officeparser`) in a worker thread.
 *
 * @param {{
 *   kind: 'pdf' | 'office',
 *   buffer: Uint8Array | ArrayBuffer,
 *   pageStart?: number,
 *   pageEnd?: number,
 *   maxChars: number,
 *   format?: 'text' | 'markdown',
 *   ocr?: boolean,
 * }} payload
 * @returns {Promise<{
 *   totalPages: number,
 *   pageRange?: [number, number],
 *   metadata: Record<string, unknown>,
 *   truncated: boolean,
 *   text: string,
 *   outputFormat: 'text' | 'markdown',
 *   ocrAttempted?: boolean,
 *   ocrUsed?: boolean,
 *   ocrError?: string,
 * }>}
 */
async function extractDocument(payload) {
  const maxChars = Number.isFinite(payload.maxChars) ? Math.max(200, Number(payload.maxChars)) : 30_000;
  const outputFormat = payload.format === 'markdown' ? 'markdown' : 'text';
  const u8 =
    payload.buffer instanceof ArrayBuffer
      ? new Uint8Array(payload.buffer)
      : new Uint8Array(payload.buffer.buffer, payload.buffer.byteOffset, payload.buffer.byteLength);

  if (payload.kind === 'office') {
    const { parseOffice } = await import('officeparser');
    const buf = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
    const ast = await parseOffice(buf);
    /** @type {'text' | 'markdown'} */
    let usedFormat = 'text';
    /** @type {any} */
    let rendered;
    if (outputFormat === 'markdown' && typeof ast?.to === 'function') {
      try {
        rendered = await ast.to('markdown');
        usedFormat = 'markdown';
      } catch {
        rendered = await ast.to('text');
        usedFormat = 'text';
      }
    } else {
      rendered = await ast.to('text');
    }
    const rawExtracted = String(rendered?.value ?? rendered ?? '')
      .replace(/\r\n/g, '\n')
      .trimEnd();
    const truncated = rawExtracted.length > maxChars;
    return {
      totalPages: 1,
      metadata: pickOfficeMetadata(ast?.metadata),
      truncated,
      outputFormat: usedFormat,
      text: rawExtracted.slice(0, maxChars),
    };
  }

  const unpdf = await import('unpdf');
  const pdf = await unpdf.getDocumentProxy(u8);
  const totalPages = pdf.numPages || 0;
  const pStart = Math.max(1, Number(payload.pageStart ?? 1));
  const pEnd = Math.min(totalPages || 1, Number(payload.pageEnd ?? totalPages));
  /** @type {Record<string, unknown>} */
  let metadata;
  /** @type {string[]} */
  const pageTexts = [];

  try {
    if (payload.pageStart !== undefined && payload.pageEnd !== undefined && pStart > pEnd) {
      throw new Error(`Invalid page range: pageStart (${pStart}) > pageEnd (${pEnd}).`);
    }
    const metaRes = await pdf.getMetadata().catch(() => ({ info: {} }));
    metadata = /** @type {Record<string, unknown>} */ (metaRes?.info ?? {});

    for (let pageNum = pStart; pageNum <= pEnd; pageNum += 1) {
      const page = await pdf.getPage(pageNum);
      try {
        const content = await page.getTextContent();
        const items = Array.isArray(content?.items) ? content.items : [];
        const parts = [];
        for (const item of items) {
          if (item && typeof item === 'object' && 'str' in item) {
            parts.push(String(item.str));
            if ('hasEOL' in item && item.hasEOL) {
              parts.push('\n');
            } else {
              parts.push(' ');
            }
          }
        }
        pageTexts.push(
          parts
            .join('')
            .replace(/[ \t]+\n/g, '\n')
            .trim()
        );
      } finally {
        page.cleanup?.();
      }
    }
  } finally {
    await /** @type {any} */ (pdf).destroy?.().catch(() => {});
  }

  let rawBodyLen = pageTexts.reduce((sum, s) => sum + s.trim().length, 0);
  let ocrAttempted = false;
  let ocrUsed = false;
  /** @type {string | undefined} */
  let ocrError;

  if (payload.ocr === true && rawBodyLen < 20 && totalPages > 0) {
    ocrAttempted = true;
    /** @type {any} */
    let worker = null;
    try {
      const tesseract = await import('tesseract.js');
      const createWorker = tesseract.createWorker ?? tesseract.default?.createWorker;
      if (typeof createWorker !== 'function') {
        throw new Error('tesseract.js createWorker is unavailable.');
      }
      let canvasMod;
      try {
        canvasMod = await import('@napi-rs/canvas');
      } catch {
        throw new Error(
          'Optional dependency "@napi-rs/canvas" is not installed; PDF page rasterization for OCR requires it.'
        );
      }
      worker = await createWorker('eng', 1, { cachePath: tmpdir() });
      for (let i = 0; i < pageTexts.length; i += 1) {
        const pageNum = pStart + i;
        const imgBuf = await unpdf.renderPageAsImage(u8, pageNum, {
          canvasImport: async () => canvasMod,
          scale: 2,
        });
        const rec = await worker.recognize(Buffer.from(imgBuf));
        const ocrText = String(rec?.data?.text ?? '').trim();
        if (ocrText) {
          pageTexts[i] = ocrText;
          ocrUsed = true;
        }
      }
      rawBodyLen = pageTexts.reduce((sum, s) => sum + s.trim().length, 0);
    } catch (err) {
      ocrError = err instanceof Error ? err.message : String(err);
    } finally {
      await worker?.terminate?.().catch(() => {});
    }
  }

  const joined = pageTexts
    .map((pageText, idx) => {
      const header = outputFormat === 'markdown' ? `## Page ${pStart + idx}` : `--- Page ${pStart + idx} ---`;
      return `${header}\n${String(pageText || '').trim()}`;
    })
    .join('\n\n');
  const truncated = joined.length > maxChars;

  return {
    totalPages,
    pageRange: [pStart, pEnd],
    metadata,
    truncated,
    outputFormat,
    ...(ocrAttempted ? { ocrAttempted, ocrUsed } : {}),
    ...(ocrError ? { ocrError } : {}),
    text: joined.slice(0, maxChars),
  };
}

/**
 * Extracts a verified `.zip` archive into a staging directory inside a worker thread.
 *
 * @param {{ archivePath: string, stagingDir: string, maxTotalBytes: number }} payload
 * @returns {Promise<{ ok: true }>}
 */
async function extractZip(payload) {
  const { extractZipToStaging } = await import('../../local-download/archive.js');
  await extractZipToStaging(payload.archivePath, payload.stagingDir, payload.maxTotalBytes);
  return { ok: true };
}

/**
 * Runs batch `@ast-grep/napi` structural search or replacement computation over pre-validated files.
 *
 * @param {{
 *   files: Array<{ absPath: string, relPath: string, langKey: 'javascript' | 'typescript' | 'tsx' | 'html' | 'css' }>,
 *   pattern: string,
 *   replacement?: string,
 *   maxResults?: number,
 * }} payload
 * @returns {Promise<{
 *   matches?: Array<{ path: string, line: number, endLine: number, text: string }>,
 *   edits?: Array<{ absPath: string, relPath: string, beforeContent: string, afterContent: string, replacements: number }>,
 * }>}
 */
async function astScanFiles(payload) {
  const { Lang, parse: astParse } = await import('@ast-grep/napi');
  const langMap = {
    javascript: Lang.JavaScript,
    typescript: Lang.TypeScript,
    tsx: Lang.Tsx,
    html: Lang.Html,
    css: Lang.Css,
  };
  const pattern = String(payload.pattern);

  if (payload.replacement === undefined) {
    const maxResults = Number(payload.maxResults ?? 50);
    /** @type {Array<{ path: string, line: number, endLine: number, text: string }>} */
    const matches = [];
    for (const file of payload.files) {
      if (matches.length >= maxResults) break;
      const lang = langMap[file.langKey];
      if (!lang) continue;
      const content = await readFile(file.absPath, 'utf8').catch(() => null);
      if (content === null) continue;
      const root = astParse(lang, content).root();
      const found = root.findAll(pattern);
      for (const node of found) {
        if (matches.length >= maxResults) break;
        const r = node.range();
        matches.push({
          path: file.relPath,
          line: r.start.line + 1,
          endLine: r.end.line + 1,
          text: node.text().slice(0, 400),
        });
      }
    }
    return { matches };
  }

  const replacement = String(payload.replacement);
  /** @type {Array<{ absPath: string, relPath: string, beforeContent: string, afterContent: string, replacements: number }>} */
  const editsOut = [];
  for (const file of payload.files) {
    const lang = langMap[file.langKey];
    if (!lang) continue;
    const content = await readFile(file.absPath, 'utf8').catch(() => null);
    if (content === null) continue;
    const root = astParse(lang, content).root();
    const nodes = root.findAll(pattern);
    if (nodes.length === 0) continue;
    const edits = nodes.map((n) => {
      const filled = replacement.replace(/\$\$\$([A-Z0-9_]+)|\$([A-Z0-9_]+)/g, (m, multi, single) => {
        if (multi) {
          const matched = n.getMultipleMatches(multi);
          return matched.length > 0 ? matched.map((x) => x.text()).join('') : m;
        }
        return n.getMatch(single)?.text() ?? m;
      });
      return n.replace(filled);
    });
    const updated = root.commitEdits(edits);
    if (updated !== content) {
      editsOut.push({
        absPath: file.absPath,
        relPath: file.relPath,
        beforeContent: content,
        afterContent: updated,
        replacements: nodes.length,
      });
    }
  }
  return { edits: editsOut };
}

/**
 * Dispatches CPU-intensive tasks inside the Piscina worker thread.
 *
 * @param {{ task: import('../worker-pool.js').CpuWorkerTaskName, payload: unknown }} input
 * @returns {Promise<unknown>}
 */
/**
 * Computes top-K dot-product similarity scores over a contiguous unit-normalised Float32Array matrix.
 *
 * @param {{ query: Float32Array, matrix: Float32Array, dims: number, topK: number }} payload
 * @returns {{ indices: number[], scores: number[] }}
 */
function scoreVectors(payload) {
  const { query, matrix, dims, topK } = payload;
  if (!query || !matrix || !dims || dims <= 0) return { indices: [], scores: [] };
  const count = Math.floor(matrix.length / dims);
  const k = Math.max(1, Math.min(count, Number(topK) || 40));
  /** @type {Array<{ idx: number, sim: number }>} */
  const hits = [];
  for (let i = 0; i < count; i += 1) {
    const base = i * dims;
    let dot = 0;
    for (let j = 0; j < dims; j += 1) {
      dot += query[j] * matrix[base + j];
    }
    if (dot > 0) {
      hits.push({ idx: i, sim: dot });
    }
  }
  hits.sort((a, b) => b.sim - a.sim);
  const sliced = hits.slice(0, k);
  return {
    indices: sliced.map((h) => h.idx),
    scores: sliced.map((h) => h.sim),
  };
}

/**
 * @param {{ task: string, payload: unknown }} input
 */
export default async function runWorkerTask(input) {
  switch (input.task) {
    case 'sharpOptimize':
      return await sharpOptimize(/** @type {Parameters<typeof sharpOptimize>[0]} */ (input.payload));
    case 'scoreVectors':
      return scoreVectors(/** @type {any} */ (input.payload));
    case 'computeDiff':
      return computeDiff(/** @type {Parameters<typeof computeDiff>[0]} */ (input.payload));
    case 'extractDocument':
      return await extractDocument(/** @type {Parameters<typeof extractDocument>[0]} */ (input.payload));
    case 'extractZip':
      return await extractZip(/** @type {Parameters<typeof extractZip>[0]} */ (input.payload));
    case 'astScanFiles':
      return await astScanFiles(/** @type {Parameters<typeof astScanFiles>[0]} */ (input.payload));
    case 'dataInspect':
      return await (await loadDataTasks()).dataInspect(/** @type {any} */ (input.payload));
    case 'dataQuery':
      return await (await loadDataTasks()).dataQuery(/** @type {any} */ (input.payload));
    case 'pdfInspectForm':
      return await (await loadPdfTasks()).pdfInspectForm(/** @type {any} */ (input.payload));
    case 'pdfFillForm':
      return await (await loadPdfTasks()).pdfFillForm(/** @type {any} */ (input.payload));
    case 'pdfMerge':
      return await (await loadPdfTasks()).pdfMerge(/** @type {any} */ (input.payload));
    case 'pdfStamp':
      return await (await loadPdfTasks()).pdfStamp(/** @type {any} */ (input.payload));
    case 'pdfSplit':
      return await (await loadPdfTasks()).pdfSplit(/** @type {any} */ (input.payload));
    default:
      throw new Error(`Unknown CPU worker task: ${String(input.task)}`);
  }
}
