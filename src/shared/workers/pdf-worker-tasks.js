// @ts-check
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Converts a `Uint8Array` or `ArrayBuffer` into a `Uint8Array`.
 *
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {Uint8Array}
 */
/**
 * Reads a file inside the worker thread after re-verifying `realpath` containment within `mountRoot`.
 *
 * @param {string} filePath
 * @param {string} mountRoot
 * @param {number} [maxBytes=26214400]
 * @returns {Promise<Uint8Array>}
 */
async function readVerifiedFileInWorker(filePath, mountRoot, maxBytes = 25 * 1024 * 1024) {
  const [realRoot, realFile] = await Promise.all([realpath(mountRoot), realpath(filePath)]);
  const rel = path.relative(realRoot, realFile);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('File path escaped mounted root during worker verification.');
  }
  const info = await stat(realFile);
  if (!info.isFile()) {
    throw new Error('Target path is not a regular file.');
  }
  if (info.size > maxBytes) {
    throw new Error(`File exceeds ${maxBytes} byte limit (${info.size} bytes).`);
  }
  const buf = await readFile(realFile);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Resolves a worker PDF input buffer or verified file path to a `Uint8Array`.
 *
 * @param {{ buffer?: Uint8Array | ArrayBuffer, filePath?: string, mountRoot?: string, maxBytes?: number }} input
 * @returns {Promise<Uint8Array>}
 */
async function resolvePdfBytes(input) {
  if (input.buffer) {
    return toUint8Array(input.buffer);
  }
  if (input.filePath && input.mountRoot) {
    return readVerifiedFileInWorker(input.filePath, input.mountRoot, input.maxBytes);
  }
  throw new Error('PDF worker task requires either buffer or filePath + mountRoot.');
}

/**
 * Converts a `Uint8Array` or `ArrayBuffer` into a `Uint8Array`.
 *
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {Uint8Array}
 */
function toUint8Array(input) {
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

/**
 * Inspects a PDF's pages, metadata, and AcroForm fields using `pdf-lib`.
 *
 * @param {{ buffer?: Uint8Array | ArrayBuffer, filePath?: string, mountRoot?: string, maxBytes?: number }} payload
 * @returns {Promise<{
 *   pageCount: number,
 *   pages: Array<{ index: number, width: number, height: number }>,
 *   metadata: { title: string | null, author: string | null, subject: string | null, creator: string | null },
 *   fields: Array<{
 *     name: string,
 *     type: string,
 *     readOnly: boolean,
 *     required: boolean,
 *     value: string | boolean | string[] | null,
 *     options?: string[],
 *   }>,
 * }>}
 */
export async function pdfInspectForm(payload) {
  const { PDFDocument, PDFTextField, PDFCheckBox, PDFDropdown, PDFRadioGroup, PDFOptionList } = await import('pdf-lib');
  const u8 = await resolvePdfBytes(payload);
  const doc = await PDFDocument.load(u8, { ignoreEncryption: false });

  const pages = doc.getPages().map((page, idx) => {
    const { width, height } = page.getSize();
    return {
      index: idx + 1,
      width: Math.round(width * 100) / 100,
      height: Math.round(height * 100) / 100,
    };
  });

  const form = doc.getForm();
  const fields = form.getFields().map((field) => {
    const name = field.getName();
    const readOnly = field.isReadOnly();
    const required = field.isRequired();

    if (field instanceof PDFTextField) {
      return { name, type: 'text', readOnly, required, value: field.getText() ?? null };
    }
    if (field instanceof PDFCheckBox) {
      return { name, type: 'checkbox', readOnly, required, value: field.isChecked() };
    }
    if (field instanceof PDFDropdown) {
      return {
        name,
        type: 'dropdown',
        readOnly,
        required,
        value: field.getSelected(),
        options: field.getOptions(),
      };
    }
    if (field instanceof PDFRadioGroup) {
      return {
        name,
        type: 'radio',
        readOnly,
        required,
        value: field.getSelected() ?? null,
        options: field.getOptions(),
      };
    }
    if (field instanceof PDFOptionList) {
      return {
        name,
        type: 'option_list',
        readOnly,
        required,
        value: field.getSelected(),
        options: field.getOptions(),
      };
    }
    return { name, type: field.constructor?.name || 'unknown', readOnly, required, value: null };
  });

  return {
    pageCount: pages.length,
    pages,
    metadata: {
      title: doc.getTitle() ?? null,
      author: doc.getAuthor() ?? null,
      subject: doc.getSubject() ?? null,
      creator: doc.getCreator() ?? null,
    },
    fields,
  };
}

/**
 * Fills AcroForm fields in a PDF using `pdf-lib` and returns the serialised PDF bytes.
 *
 * @param {{
 *   buffer?: Uint8Array | ArrayBuffer,
 *   filePath?: string,
 *   mountRoot?: string,
 *   maxBytes?: number,
 *   fields: Record<string, string | boolean | string[]>,
 *   flatten?: boolean,
 * }} payload
 * @returns {Promise<{
 *   buffer: Uint8Array,
 *   filledFields: string[],
 *   skippedFields: string[],
 *   flattened: boolean,
 * }>}
 */
export async function pdfFillForm(payload) {
  const { PDFDocument, PDFTextField, PDFCheckBox, PDFDropdown, PDFRadioGroup, PDFOptionList } = await import('pdf-lib');
  const u8 = await resolvePdfBytes(payload);
  const doc = await PDFDocument.load(u8, { ignoreEncryption: false });
  const form = doc.getForm();

  /** @type {string[]} */
  const filledFields = [];
  /** @type {string[]} */
  const skippedFields = [];

  for (const [name, rawValue] of Object.entries(payload.fields || {})) {
    let field;
    try {
      field = form.getField(name);
    } catch {
      skippedFields.push(name);
      continue;
    }

    if (field instanceof PDFTextField) {
      field.setText(String(rawValue ?? ''));
      filledFields.push(name);
    } else if (field instanceof PDFCheckBox) {
      if (rawValue === true || rawValue === 'true' || rawValue === 'yes' || rawValue === '1') {
        field.check();
      } else {
        field.uncheck();
      }
      filledFields.push(name);
    } else if (field instanceof PDFDropdown) {
      if (Array.isArray(rawValue)) {
        field.select(rawValue.map(String));
      } else {
        field.select(String(rawValue));
      }
      filledFields.push(name);
    } else if (field instanceof PDFRadioGroup) {
      field.select(String(rawValue));
      filledFields.push(name);
    } else if (field instanceof PDFOptionList) {
      if (Array.isArray(rawValue)) {
        field.select(rawValue.map(String));
      } else {
        field.select(String(rawValue));
      }
      filledFields.push(name);
    } else {
      skippedFields.push(name);
    }
  }

  const flatten = Boolean(payload.flatten);
  if (flatten) {
    form.flatten();
  }

  const bytes = await doc.save();
  return {
    buffer: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    filledFields,
    skippedFields,
    flattened: flatten,
  };
}

/**
 * Merges two or more PDF buffers (with optional 1-based page ranges) into a single PDF.
 *
 * @param {{
 *   inputs: Array<{
 *     buffer?: Uint8Array | ArrayBuffer,
 *     filePath?: string,
 *     mountRoot?: string,
 *     maxBytes?: number,
 *     pageStart?: number,
 *     pageEnd?: number,
 *   }>,
 * }} payload
 * @returns {Promise<{
 *   buffer: Uint8Array,
 *   totalPages: number,
 *   sourcePages: number[],
 * }>}
 */
export async function pdfMerge(payload) {
  const { PDFDocument } = await import('pdf-lib');
  if (!Array.isArray(payload.inputs) || payload.inputs.length < 2) {
    throw new Error('pdf_merge requires at least 2 input PDFs.');
  }

  const merged = await PDFDocument.create();
  /** @type {number[]} */
  const sourcePages = [];

  for (const item of payload.inputs) {
    const src = await PDFDocument.load(await resolvePdfBytes(item), { ignoreEncryption: false });
    const count = src.getPageCount();
    const start = Math.max(1, Number(item.pageStart ?? 1));
    const end = Math.min(count, Number(item.pageEnd ?? count));
    if (start > end || count === 0) {
      sourcePages.push(0);
      continue;
    }
    /** @type {number[]} */
    const indices = [];
    for (let p = start; p <= end; p += 1) {
      indices.push(p - 1);
    }
    const copied = await merged.copyPages(src, indices);
    for (const page of copied) {
      merged.addPage(page);
    }
    sourcePages.push(copied.length);
  }

  const bytes = await merged.save();
  return {
    buffer: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    totalPages: merged.getPageCount(),
    sourcePages,
  };
}

/**
 * Stamps text onto selected or all pages of a PDF using `pdf-lib`.
 *
 * @param {{
 *   buffer?: Uint8Array | ArrayBuffer,
 *   filePath?: string,
 *   mountRoot?: string,
 *   maxBytes?: number,
 *   text: string,
 *   position?: 'center' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right',
 *   pages?: number[],
 *   fontSize?: number,
 *   opacity?: number,
 *   rotation?: number,
 * }} payload
 * @returns {Promise<{
 *   buffer: Uint8Array,
 *   stampedPages: number,
 *   totalPages: number,
 * }>}
 */
export async function pdfStamp(payload) {
  const { PDFDocument, StandardFonts, rgb, degrees } = await import('pdf-lib');
  const doc = await PDFDocument.load(await resolvePdfBytes(payload), { ignoreEncryption: false });
  const font = await doc.embedFont(StandardFonts.HelveticaBold);

  const text = String(payload.text ?? '').trim();
  if (!text) {
    throw new Error('Stamp text must not be empty.');
  }
  const position = payload.position ?? 'center';
  const fontSize = Math.min(72, Math.max(8, Number(payload.fontSize ?? (position === 'center' ? 36 : 12))));
  const opacity = Math.min(1, Math.max(0.05, Number(payload.opacity ?? (position === 'center' ? 0.25 : 0.7))));
  const rotationDeg = payload.rotation !== undefined ? Number(payload.rotation) : position === 'center' ? 45 : 0;

  const allPages = doc.getPages();
  const targetSet =
    Array.isArray(payload.pages) && payload.pages.length > 0 ? new Set(payload.pages.map(Number)) : null;

  let stampedPages = 0;
  const textWidth = font.widthOfTextAtSize(text, fontSize);
  const textHeight = font.heightAtSize(fontSize);
  const margin = 28;

  for (let i = 0; i < allPages.length; i += 1) {
    const pageNo = i + 1;
    if (targetSet && !targetSet.has(pageNo)) continue;
    const page = allPages[i];
    const { width, height } = page.getSize();

    let x = (width - textWidth) / 2;
    let y = (height - textHeight) / 2;

    if (position === 'top-left') {
      x = margin;
      y = height - margin - textHeight;
    } else if (position === 'top-right') {
      x = Math.max(margin, width - margin - textWidth);
      y = height - margin - textHeight;
    } else if (position === 'bottom-left') {
      x = margin;
      y = margin;
    } else if (position === 'bottom-right') {
      x = Math.max(margin, width - margin - textWidth);
      y = margin;
    }

    page.drawText(text, {
      x,
      y,
      size: fontSize,
      font,
      color: rgb(0.45, 0.45, 0.45),
      opacity,
      rotate: degrees(rotationDeg),
    });
    stampedPages += 1;
  }

  const bytes = await doc.save();
  return {
    buffer: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    stampedPages,
    totalPages: allPages.length,
  };
}

/**
 * Extracts selected 1-based page ranges from a PDF inside a worker thread using `pdf-lib`.
 *
 * @param {{
 *   buffer?: Uint8Array | ArrayBuffer,
 *   filePath?: string,
 *   mountRoot?: string,
 *   maxBytes?: number,
 *   pages?: string,
 *   startPage?: number,
 *   endPage?: number,
 * }} payload
 * @returns {Promise<{
 *   buffer: Uint8Array,
 *   sourcePages: number,
 *   pageCount: number,
 *   pages: number[],
 * }>}
 */
export async function pdfSplit(payload) {
  const { PDFDocument } = await import('pdf-lib');
  const u8 = await resolvePdfBytes(payload);
  const srcDoc = await PDFDocument.load(u8, { ignoreEncryption: false });
  const totalPages = srcDoc.getPageCount();
  /** @type {number[]} */
  const selectedPages = [];

  const pagesArg = typeof payload.pages === 'string' ? payload.pages.trim() : '';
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
    const start = payload.startPage ?? 1;
    const end = payload.endPage ?? totalPages;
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
  const bytes = await outDoc.save();
  return {
    buffer: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    sourcePages: totalPages,
    pageCount: selectedPages.length,
    pages: selectedPages,
  };
}
