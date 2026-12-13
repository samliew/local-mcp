// @ts-check
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { rgPath } from '@vscode/ripgrep';
import ts from 'typescript';
import { LruCache } from '../../shared/perf.js';
import { checkSecretGuard } from '../secret-guard.js';

const OUTLINE_CACHE = new LruCache(256, 5 * 60_000);

/** Clears the cached AST/outline entries (called after workspace edits). */
export function invalidateCodeIntelCache() {
  OUTLINE_CACHE.clear();
}

const TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const MD_EXTS = new Set(['.md', '.mdx', '.markdown']);

/**
 * @typedef {Object} SymbolOutlineEntry
 * @property {number} line
 * @property {number} endLine
 * @property {string} kind
 * @property {string} name
 * @property {string} text
 */

/**
 * @typedef {Object} RipgrepSearchHit
 * @property {string} path
 * @property {number} line
 * @property {string} text
 * @property {string[]} [context]
 */

/**
 * Searches files under `searchRoot` using `@vscode/ripgrep` (`rg --json`), enforcing
 * `.gitignore` (even outside git repos via `--no-require-git`), Secret Guard, and mount containment.
 * Returns `null` if the `rg` binary is unavailable or fails to start so callers can fall back cleanly.
 *
 * @param {{
 *   mountRoot: string,
 *   searchRoot: string,
 *   query: string,
 *   isRegex: boolean,
 *   caseSensitive: boolean,
 *   contextLines: number,
 *   maxResults: number,
 *   secretGuardEnabled: boolean,
 *   ignoredDirs?: Iterable<string>,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<RipgrepSearchHit[] | null>}
 */
export async function searchWithRipgrep(opts) {
  if (!rgPath || !existsSync(rgPath)) return null;

  const args = [
    '--json',
    '--no-config',
    '--no-require-git',
    '--hidden',
    '--max-filesize',
    '512K',
    '--max-columns',
    '16384',
  ];
  if (!opts.isRegex) args.push('-F');
  if (!opts.caseSensitive) args.push('-i');
  if (opts.contextLines > 0) args.push('-C', String(opts.contextLines));
  for (const dir of opts.ignoredDirs || [
    'node_modules',
    '.git',
    'dist',
    'build',
    '.next',
    'coverage',
    '__pycache__',
    '.venv',
  ]) {
    args.push('--glob', `!**/${dir}/**`);
  }
  if (opts.secretGuardEnabled !== false) {
    for (const pat of [
      '!**/.ssh/**',
      '!**/.aws/credentials',
      '!**/.aws/config',
      '!**/*.pem',
      '!**/*.key',
      '!**/*.pfx',
      '!**/*.p12',
      '!**/*.kdbx',
      '!**/*.jks',
      '!**/id_rsa',
      '!**/id_ed25519',
      '!**/id_ecdsa',
      '!**/id_dsa',
      '!**/.npmrc',
      '!**/.netrc',
      '!**/.pypirc',
      '!**/.env',
      '!**/.env.*',
    ]) {
      args.push('--glob', pat);
    }
  }
  args.push('--', opts.query, '.');

  return await new Promise((resolve, reject) => {
    let settled = false;
    /** @param {RipgrepSearchHit[] | null} val */
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const child = spawn(rgPath, args, {
      cwd: opts.searchRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    const timeoutMs = opts.timeoutMs ?? 5_000;
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill failures on already-exited child.
      }
    }, timeoutMs);

    let stdoutBuf = '';
    let stderrBuf = '';
    /** @type {Array<{ rel: string, type: 'match' | 'context', line: number, text: string }>} */
    const events = [];
    let matchCount = 0;

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nlIdx = stdoutBuf.indexOf('\n');
      while (nlIdx !== -1) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        nlIdx = stdoutBuf.indexOf('\n');
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'match' || msg.type === 'context') {
            const rawRel = String(msg.data?.path?.text || '')
              .replace(/\\/g, '/')
              .replace(/^\.\//, '');
            const lineNum = Number(msg.data?.line_number) || 0;
            const text = String(msg.data?.lines?.text || '').replace(/\r?\n$/, '');
            if (rawRel && lineNum > 0) {
              events.push({ rel: rawRel, type: msg.type, line: lineNum, text });
              if (msg.type === 'match') {
                matchCount += 1;
                if (matchCount >= opts.maxResults) {
                  try {
                    child.kill();
                  } catch {
                    // Ignore kill error.
                  }
                }
              }
            }
          }
        } catch {
          // Ignore malformed JSON lines.
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 2048) stderrBuf += chunk.toString('utf8');
    });

    child.on('error', () => finish(null));

    child.on('close', async (code) => {
      clearTimeout(timer);
      if (settled) return;
      if (code === 2 && events.length === 0) {
        if (/regex parse error/i.test(stderrBuf)) {
          settled = true;
          reject(new Error(`Invalid regex: ${stderrBuf.trim()}`));
          return;
        }
        finish(null);
        return;
      }

      // Group events per file to build hits with optional context lines and enforce Secret Guard + containment.
      /** @type {Map<string, Array<{ type: 'match' | 'context', line: number, text: string }>>} */
      const byFile = new Map();
      for (const ev of events) {
        const list = byFile.get(ev.rel) || [];
        list.push({ type: ev.type, line: ev.line, text: ev.text });
        byFile.set(ev.rel, list);
      }

      /** @type {RipgrepSearchHit[]} */
      const hits = [];
      for (const [relFromSearch, fileEvents] of byFile.entries()) {
        if (hits.length >= opts.maxResults) break;
        const absFile = path.resolve(opts.searchRoot, relFromSearch);
        /** @type {string} */
        let canonicalRel;
        try {
          const realFile = await realpath(absFile);
          const relToMount = path.relative(opts.mountRoot, realFile);
          if (relToMount === '..' || relToMount.startsWith(`..${path.sep}`) || path.isAbsolute(relToMount)) {
            continue;
          }
          canonicalRel = relToMount.split(path.sep).join('/');
        } catch {
          continue;
        }
        if (checkSecretGuard(canonicalRel, { enabled: opts.secretGuardEnabled }).blocked) continue;

        for (let i = 0; i < fileEvents.length && hits.length < opts.maxResults; i++) {
          const ev = fileEvents[i];
          if (ev.type !== 'match') continue;
          /** @type {RipgrepSearchHit} */
          const hit = {
            path: canonicalRel,
            line: ev.line,
            text: ev.text.trim().slice(0, 160),
          };
          if (opts.contextLines > 0) {
            const ctxLines = fileEvents
              .filter((other) => other.line >= ev.line - opts.contextLines && other.line <= ev.line + opts.contextLines)
              .sort((a, b) => a.line - b.line)
              .map((other) => other.text.slice(0, 160));
            hit.context = ctxLines;
          }
          hits.push(hit);
        }
      }
      finish(hits);
    });
  });
}

/**
 * Extracts a TypeScript/JavaScript AST outline with exact start/end lines.
 *
 * @param {string} content
 * @param {string} filePath
 * @returns {SymbolOutlineEntry[]}
 */
function extractTsJsOutline(content, filePath) {
  const sf = ts.createSourceFile(filePath || 'file.ts', content, ts.ScriptTarget.Latest, true);
  /** @type {SymbolOutlineEntry[]} */
  const entries = [];
  const lines = content.split(/\r?\n/);

  /**
   * @param {ts.Node} node
   * @param {string} kind
   * @param {string} name
   */
  const pushNode = (node, kind, name) => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    const firstLine = (lines[start - 1] || '').trim().slice(0, 120);
    entries.push({ line: start, endLine: end, kind, name, text: firstLine });
  };

  /** @param {ts.Node} node @param {string} [classPrefix] */
  const visit = (node, classPrefix = '') => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      pushNode(node, 'function', node.name.text);
      return;
    }
    if (ts.isClassDeclaration(node) && node.name) {
      const className = node.name.text;
      pushNode(node, 'class', className);
      for (const member of node.members) {
        if (
          (ts.isMethodDeclaration(member) ||
            ts.isGetAccessorDeclaration(member) ||
            ts.isSetAccessorDeclaration(member)) &&
          member.name
        ) {
          const mName = ts.isIdentifier(member.name) ? member.name.text : member.name.getText(sf);
          pushNode(member, 'method', `${className}.${mName}`);
        }
      }
      return;
    }
    if (ts.isInterfaceDeclaration(node)) {
      pushNode(node, 'interface', node.name.text);
      return;
    }
    if (ts.isTypeAliasDeclaration(node)) {
      pushNode(node, 'type', node.name.text);
      return;
    }
    if (ts.isEnumDeclaration(node)) {
      pushNode(node, 'enum', node.name.text);
      return;
    }
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const init = decl.initializer;
        const isFn = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
        const isExported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (isFn || isExported) {
          pushNode(
            node,
            isFn ? 'function' : 'variable',
            classPrefix ? `${classPrefix}.${decl.name.text}` : decl.name.text
          );
        }
      }
      return;
    }
    ts.forEachChild(node, (child) => visit(child, classPrefix));
  };

  for (const stmt of sf.statements) {
    visit(stmt);
  }
  return entries;
}

/**
 * Extracts Markdown heading sections with accurate end lines (ignoring fenced code blocks).
 *
 * @param {string} content
 * @returns {SymbolOutlineEntry[]}
 */
function extractMarkdownOutline(content) {
  const lines = content.split(/\r?\n/);
  /** @type {Array<{ line: number, level: number, name: string, text: string }>} */
  const headings = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (m) {
      headings.push({ line: i + 1, level: m[1].length, name: m[2].trim(), text: trimmed.slice(0, 120) });
    }
  }
  return headings.map((h, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) {
        endLine = headings[j].line - 1;
        break;
      }
    }
    return { line: h.line, endLine: Math.max(h.line, endLine), kind: `h${h.level}`, name: h.name, text: h.text };
  });
}

/**
 * Extracts a structural outline (AST for JS/TS, headings for Markdown, fallback regex for Python/Go/Rust/JSON).
 *
 * @param {string} content
 * @param {string} [filePath]
 * @returns {SymbolOutlineEntry[]}
 */
export function extractAstOutline(content, filePath = '') {
  const ext = path.extname(filePath).toLowerCase();
  const cacheKey = `${ext}:${crypto.createHash('sha1').update(content).digest('hex')}`;
  const cached = OUTLINE_CACHE.get(cacheKey);
  if (cached) return cached;

  /** @type {SymbolOutlineEntry[]} */
  let result;
  if (TS_EXTS.has(ext)) {
    result = extractTsJsOutline(content, filePath);
  } else if (MD_EXTS.has(ext)) {
    result = extractMarkdownOutline(content);
  } else {
    const lines = content.split(/\r?\n/);
    /** @type {SymbolOutlineEntry[]} */
    const out = [];
    const isJson = ext === '.json';
    const symbolRe =
      /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:def\s+(\w+)|func\s+(?:\([^)]*\)\s*)?(\w+)|(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+(\w+))/;
    const jsonKeyRe = /^\s{0,2}"([^"]{1,80})"\s*:/;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (isJson) {
        const m = line.match(jsonKeyRe);
        if (m) out.push({ line: i + 1, endLine: i + 1, kind: 'key', name: m[1], text: line.trim().slice(0, 120) });
      } else {
        const m = line.match(symbolRe);
        if (m) {
          const name = m[1] || m[2] || m[3] || line.trim().slice(0, 40);
          out.push({ line: i + 1, endLine: i + 1, kind: 'symbol', name, text: line.trim().slice(0, 120) });
        }
      }
    }
    for (let idx = 0; idx < out.length; idx++) {
      const nextStart = idx + 1 < out.length ? out[idx + 1].line - 1 : lines.length;
      out[idx].endLine = Math.max(out[idx].line, nextStart);
    }
    result = out;
  }
  OUTLINE_CACHE.set(cacheKey, result);
  return result;
}

/**
 * Extracts the exact source code of a named symbol (function, class, method, type, or heading) from a file.
 *
 * @param {string} content
 * @param {string} filePath
 * @param {string} symbolName
 * @returns {Array<{ name: string, kind: string, startLine: number, endLine: number, content: string }>}
 */
export function extractSymbolBodies(content, filePath, symbolName) {
  const outline = extractAstOutline(content, filePath);
  const needle = symbolName.trim();
  if (!needle) return [];

  let matched = outline.filter((s) => s.name === needle);
  if (matched.length === 0) {
    const lower = needle.toLowerCase();
    matched = outline.filter((s) => s.name.toLowerCase() === lower || s.name.toLowerCase().endsWith(`.${lower}`));
  }
  if (matched.length === 0) return [];

  const lines = content.split(/\r?\n/);
  return matched.map((s) => ({
    name: s.name,
    kind: s.kind,
    startLine: s.line,
    endLine: s.endLine,
    content: lines.slice(s.line - 1, s.endLine).join('\n'),
  }));
}
