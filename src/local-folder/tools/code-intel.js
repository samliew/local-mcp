// @ts-check
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createRequire } from 'node:module';
import { rgPath } from '@vscode/ripgrep';
import pLimit from 'p-limit';
import { glob } from 'tinyglobby';

const _require = createRequire(import.meta.url);
/** @type {typeof import('@ast-grep/napi') | null} */
let _astGrepMod = null;
/** @type {typeof import('typescript') | null | undefined} */
let _tsMod = undefined;

/** @returns {typeof import('@ast-grep/napi')} */
function getAstGrep() {
  if (!_astGrepMod) {
    _astGrepMod = _require('@ast-grep/napi');
  }
  return /** @type {typeof import('@ast-grep/napi')} */ (_astGrepMod);
}

/** @returns {typeof import('typescript') | null} */
function getTypeScript() {
  if (_tsMod === undefined) {
    try {
      _tsMod = _require('typescript');
    } catch {
      _tsMod = null;
    }
  }
  return _tsMod ?? null;
}
import { z } from 'zod';
import { LruCache } from '../../shared/perf.js';
import { processRegistry } from '../../shared/process-registry.js';
import { runCpuTask } from '../../shared/worker-pool.js';
import { checkSecretGuard } from '../secret-guard.js';

const AST_WORKER_MIN_FILES = 6;
const AST_WORKER_CHUNK_SIZE = 25;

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
      '!**/.gnupg/**',
      '!**/.kube/config',
      '!**/.docker/config.json',
      '!**/.aws/credentials',
      '!**/.aws/config',
      '!**/*.pem',
      '!**/*.key',
      '!**/*.pfx',
      '!**/*.p12',
      '!**/*.kdbx',
      '!**/*.jks',
      '!**/*.ppk',
      '!**/*.p8',
      '!**/*.ovpn',
      '!**/*.der',
      '!**/id_rsa',
      '!**/id_ed25519',
      '!**/id_ecdsa',
      '!**/id_dsa',
      '!**/.npmrc',
      '!**/.netrc',
      '!**/.pypirc',
      '!**/.git-credentials',
      '!**/.envrc',
      '!**/.htpasswd',
      '!**/.env',
      '!**/.env.*',
    ]) {
      args.push('--iglob', pat);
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
    processRegistry.registerChild(child, { name: rgPath, label: 'ripgrep' });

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
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    /** @type {Array<{ rel: string, type: 'match' | 'context', line: number, text: string }>} */
    const events = [];
    let matchCount = 0;

    const MAX_LINE_BUF = 64 * 1024;
    const MAX_BUFFERED_EVENTS = Math.max(200, opts.maxResults * 12);
    const processStdoutText = (/** @type {string} */ chunkStr, /** @type {boolean} */ flush) => {
      stdoutBuf += chunkStr;
      let offset = 0;
      let nlIdx = stdoutBuf.indexOf('\n', offset);
      while (nlIdx !== -1) {
        const line = stdoutBuf.slice(offset, nlIdx).trim();
        offset = nlIdx + 1;
        nlIdx = stdoutBuf.indexOf('\n', offset);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'match' || msg.type === 'context') {
            const rawRel = String(msg.data?.path?.text || '')
              .replace(/\\/g, '/')
              .replace(/^\.\//, '');
            const lineNum = Number(msg.data?.line_number) || 0;
            const text = String(msg.data?.lines?.text || '').replace(/\r?\n$/, '');
            if (rawRel && lineNum > 0 && events.length < MAX_BUFFERED_EVENTS) {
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
      if (offset > 0) {
        stdoutBuf = stdoutBuf.slice(offset);
      }
      if (!flush && stdoutBuf.length > MAX_LINE_BUF) {
        stdoutBuf = stdoutBuf.slice(-1024);
      }
      if (flush && stdoutBuf.trim()) {
        const line = stdoutBuf.trim();
        stdoutBuf = '';
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'match' || msg.type === 'context') {
            const rawRel = String(msg.data?.path?.text || '')
              .replace(/\\/g, '/')
              .replace(/^\.\//, '');
            const lineNum = Number(msg.data?.line_number) || 0;
            const text = String(msg.data?.lines?.text || '').replace(/\r?\n$/, '');
            if (rawRel && lineNum > 0) {
              if (msg.type === 'match') {
                if (matchCount >= opts.maxResults) return;
                matchCount += 1;
              }
              events.push({ rel: rawRel, type: msg.type, line: lineNum, text });
            }
          }
        } catch {
          // Ignore malformed JSON lines.
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      processStdoutText(Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk), false);
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 2048) {
        stderrBuf += Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
      }
    });

    child.on('error', () => finish(null));

    child.on('close', async (code) => {
      clearTimeout(timer);
      processStdoutText(stdoutDecoder.end(), true);
      if (stderrBuf.length < 2048) stderrBuf += stderrDecoder.end();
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
      const realMountRoot = await realpath(opts.mountRoot).catch(() => path.resolve(opts.mountRoot));
      for (const [relFromSearch, fileEvents] of byFile.entries()) {
        if (hits.length >= opts.maxResults) break;
        const absFile = path.resolve(opts.searchRoot, relFromSearch);
        /** @type {string} */
        let canonicalRel;
        try {
          const realFile = await realpath(absFile);
          const relToMount = path.relative(realMountRoot, realFile);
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
  const ts = getTypeScript();
  if (!ts) {
    const { Lang, parse: astParse } = getAstGrep();
    const ext = path.extname(filePath || '').toLowerCase();
    const lang =
      ext === '.tsx' ? Lang.Tsx : ext === '.ts' || ext === '.mts' || ext === '.cts' ? Lang.TypeScript : Lang.JavaScript;
    const tree = astParse(lang, content);
    const root = tree.root();
    const kinds = [
      'function_declaration',
      'class_declaration',
      'method_definition',
      'interface_declaration',
      'type_alias_declaration',
    ];
    /** @type {SymbolOutlineEntry[]} */
    const entries = [];
    for (const kind of kinds) {
      for (const node of root.findAll({ rule: { kind } })) {
        const r = node.range();
        const text = node.text().split(/\r?\n/)[0].trim().slice(0, 120);
        const nameNode = node.field('name');
        const name = nameNode ? nameNode.text() : text.slice(0, 60);
        entries.push({
          line: r.start.line + 1,
          endLine: r.end.line + 1,
          kind: kind.replace(/_declaration|_definition/g, ''),
          name,
          text,
        });
      }
    }
    entries.sort((a, b) => a.line - b.line);
    return entries.slice(0, 200);
  }
  const sf = ts.createSourceFile(filePath || 'file.ts', content, ts.ScriptTarget.Latest, true);
  /** @type {SymbolOutlineEntry[]} */
  const entries = [];
  const lines = content.split(/\r?\n/);

  /**
   * @param {import('typescript').Node} node
   * @param {string} kind
   * @param {string} name
   */
  const pushNode = (node, kind, name) => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    const firstLine = (lines[start - 1] || '').trim().slice(0, 120);
    entries.push({ line: start, endLine: end, kind, name, text: firstLine });
  };

  /** @param {import('typescript').Node} node @param {string} [classPrefix] */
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
 * @param {{ absPath?: string, mtimeMs?: number, size?: number }} [statMeta]
 * @returns {SymbolOutlineEntry[]}
 */
export function extractAstOutline(content, filePath = '', statMeta = undefined) {
  const ext = path.extname(filePath).toLowerCase();
  const cacheKey =
    statMeta?.absPath && Number.isFinite(statMeta.mtimeMs) && Number.isFinite(statMeta.size)
      ? `stat:${ext}:${statMeta.absPath}|${statMeta.mtimeMs}|${statMeta.size}`
      : `${ext}:${crypto.createHash('sha1').update(content).digest('hex')}`;
  const cached = OUTLINE_CACHE.get(cacheKey);
  if (cached) return cached;

  /** @type {SymbolOutlineEntry[]} */
  let result;
  if (TS_EXTS.has(ext)) {
    result = extractTsJsOutline(content, filePath);
  } else if (MD_EXTS.has(ext)) {
    result = extractMarkdownOutline(content);
  } else if (ext === '.html' || ext === '.htm' || ext === '.css') {
    const { Lang, parse: astParse } = getAstGrep();
    const lang = ext === '.css' ? Lang.Css : Lang.Html;
    const tree = astParse(lang, content);
    const root = tree.root();
    const kind = ext === '.css' ? 'rule_set' : 'element';
    const nodes = root.findAll({ rule: { kind } });
    result = nodes.slice(0, 200).map((node) => {
      const r = node.range();
      const text = node.text().split(/\r?\n/)[0].trim().slice(0, 120);
      return {
        line: r.start.line + 1,
        endLine: r.end.line + 1,
        kind: ext === '.css' ? 'css_rule' : 'html_element',
        name: text.slice(0, 60),
        text,
      };
    });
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
 * @param {{ absPath?: string, mtimeMs?: number, size?: number }} [statMeta]
 * @returns {Array<{ name: string, kind: string, startLine: number, endLine: number, content: string }>}
 */
export function extractSymbolBodies(content, filePath, symbolName, statMeta = undefined) {
  const outline = extractAstOutline(content, filePath, statMeta);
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

/**
 * Resolves a serialisable language key for `@ast-grep/napi` from an explicit language name or file extension.
 *
 * @param {string} [langName]
 * @param {string} [filePath]
 * @returns {'javascript' | 'typescript' | 'tsx' | 'html' | 'css' | null}
 */
function resolveAstLangKey(langName, filePath = '') {
  const key = (langName || path.extname(filePath).replace(/^\./, '')).toLowerCase();
  switch (key) {
    case 'js':
    case 'mjs':
    case 'cjs':
    case 'jsx':
    case 'javascript':
      return 'javascript';
    case 'ts':
    case 'mts':
    case 'cts':
    case 'typescript':
      return 'typescript';
    case 'tsx':
      return 'tsx';
    case 'html':
    case 'htm':
      return 'html';
    case 'css':
      return 'css';
    default:
      return null;
  }
}

/**
 * Resolves `@ast-grep/napi` `Lang` from a language key.
 *
 * @param {'javascript' | 'typescript' | 'tsx' | 'html' | 'css' | null} langKey
 * @returns {import('@ast-grep/napi').Lang | null}
 */
function langFromKey(langKey) {
  const { Lang } = getAstGrep();
  switch (langKey) {
    case 'javascript':
      return Lang.JavaScript;
    case 'typescript':
      return Lang.TypeScript;
    case 'tsx':
      return Lang.Tsx;
    case 'html':
      return Lang.Html;
    case 'css':
      return Lang.Css;
    default:
      return null;
  }
}

/**
 * Creates `ast_search` and `ast_replace` structural code-intelligence tools powered by `@ast-grep/napi`.
 *
 * @returns {Array<import('../../shared/mcp-service-base.js').McpToolEntry>}
 */
export function createAstTools() {
  return [
    {
      name: 'ast_search',
      category: 'read',
      requiredScope: 'folder:read',
      description:
        'Structural AST pattern search across JS, TS, TSX, HTML, and CSS files using ast-grep patterns (e.g. "console.log($$$ARGS)").',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name.' },
          path: { type: 'string', description: 'Optional relative directory or file (defaults to mount root).' },
          pattern: { type: 'string', description: 'ast-grep structural pattern.' },
          language: {
            type: 'string',
            enum: ['javascript', 'typescript', 'tsx', 'html', 'css'],
            description: 'Optional language override (otherwise inferred from file extension).',
          },
          maxResults: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum matches to return.' },
        },
        required: ['pattern'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().optional(),
        pattern: z.string().min(1),
        language: z.enum(['javascript', 'typescript', 'tsx', 'html', 'css']).optional(),
        maxResults: z.number().int().min(1).max(200).optional(),
      }),
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.path || ''),
        });
        const sec = ctx.getSecurity?.() ?? { readOnly: false, secretGuardEnabled: true, shellEnabled: false };
        const st = await stat(absPath);
        const files = st.isFile()
          ? [absPath]
          : await glob(['**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx,html,htm,css}'], {
              cwd: absPath,
              absolute: true,
              followSymbolicLinks: false,
              ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**'],
            });
        const maxResults = Number(args.maxResults ?? 50);
        const pattern = String(args.pattern);
        const realRoot = await realpath(mount.rootPath);
        /** @type {Array<{ absPath: string, relPath: string, langKey: 'javascript' | 'typescript' | 'tsx' | 'html' | 'css' }>} */
        const candidates = [];

        const statLimit = pLimit(8);
        const resolvedCandidates = await Promise.all(
          files.map((file) =>
            statLimit(async () => {
              if (ctx.signal?.aborted) throw new Error('Operation aborted.');
              const lst = await lstat(file).catch(() => null);
              if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size > 2 * 1024 * 1024) return null;
              const realFile = await realpath(file).catch(() => null);
              if (!realFile) return null;
              const relCheck = path.relative(realRoot, realFile);
              if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;
              const rel = relCheck.replace(/\\/g, '/');
              if (checkSecretGuard(rel, { enabled: sec.secretGuardEnabled !== false }).blocked) return null;
              const langKey = resolveAstLangKey(args.language ? String(args.language) : undefined, realFile);
              if (!langKey) return null;
              return { absPath: realFile, relPath: rel, langKey };
            })
          )
        );
        for (const c of resolvedCandidates) {
          if (c) candidates.push(c);
        }

        /** @type {Array<{ path: string, line: number, endLine: number, text: string }>} */
        const matches = [];
        if (candidates.length >= AST_WORKER_MIN_FILES) {
          const chunks = [];
          for (let i = 0; i < candidates.length; i += AST_WORKER_CHUNK_SIZE) {
            chunks.push(candidates.slice(i, i + AST_WORKER_CHUNK_SIZE));
          }
          const workerLimit = pLimit(4);
          const chunkResults = await Promise.all(
            chunks.map((chunk) =>
              workerLimit(async () => {
                if (ctx.signal?.aborted) throw new Error('Operation aborted.');
                return /** @type {{ matches?: Array<{ path: string, line: number, endLine: number, text: string }> }} */ (
                  await runCpuTask('astScanFiles', { files: chunk, pattern, maxResults }, { signal: ctx.signal })
                );
              })
            )
          );
          for (const res of chunkResults) {
            for (const m of res.matches ?? []) {
              if (matches.length >= maxResults) break;
              matches.push(m);
            }
            if (matches.length >= maxResults) break;
          }
        } else {
          for (const file of candidates) {
            if (ctx.signal?.aborted) throw new Error('Operation aborted.');
            if (matches.length >= maxResults) break;
            const lang = langFromKey(file.langKey);
            if (!lang) continue;
            const content = await readFile(file.absPath, 'utf8').catch(() => null);
            if (content === null) continue;
            const root = getAstGrep().parse(lang, content).root();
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
        }

        return { mount: mount.name, count: matches.length, matches };
      },
    },
    {
      name: 'ast_replace',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Structural AST search-and-replace across JS, TS, TSX, HTML, or CSS files using ast-grep patterns, with pre-edit snapshots.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Optional mount name.' },
          path: { type: 'string', description: 'Relative file or directory path.' },
          pattern: { type: 'string', description: 'ast-grep pattern to match.' },
          replacement: { type: 'string', description: 'Replacement template (e.g. using captured $NAME vars).' },
          language: { type: 'string', enum: ['javascript', 'typescript', 'tsx', 'html', 'css'] },
          dryRun: { type: 'boolean', description: 'Preview changes without writing files.' },
        },
        required: ['path', 'pattern', 'replacement'],
      },
      zodSchema: z.object({
        mount: z.string().optional(),
        path: z.string().min(1),
        pattern: z.string().min(1),
        replacement: z.string(),
        language: z.enum(['javascript', 'typescript', 'tsx', 'html', 'css']).optional(),
        dryRun: z.boolean().optional(),
      }),
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity?.() ?? { readOnly: false, secretGuardEnabled: true, shellEnabled: false };
        const dryRun = args.dryRun === true;
        if (!dryRun && sec.readOnly) {
          throw new Error('Write operation "ast_replace" is blocked in Read-Only mode.');
        }
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: String(args.mount || ''),
          path: String(args.path || ''),
        });
        if (!dryRun && mount.readOnly) {
          throw new Error(`Mount "${mount.name}" is Read-Only.`);
        }
        const st = await stat(absPath);
        const files = st.isFile()
          ? [absPath]
          : await glob(['**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx,html,htm,css}'], {
              cwd: absPath,
              absolute: true,
              followSymbolicLinks: false,
              ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**'],
            });
        const pattern = String(args.pattern);
        const replacement = String(args.replacement);
        const changedFiles = [];
        const realRoot = await realpath(mount.rootPath);
        /** @type {Array<{ absPath: string, relPath: string, langKey: 'javascript' | 'typescript' | 'tsx' | 'html' | 'css' }>} */
        const candidates = [];

        const statLimit = pLimit(8);
        const resolvedCandidates = await Promise.all(
          files.map((file) =>
            statLimit(async () => {
              if (ctx.signal?.aborted) throw new Error('Operation aborted.');
              const lst = await lstat(file).catch(() => null);
              if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size > 2 * 1024 * 1024) return null;
              const realFile = await realpath(file).catch(() => null);
              if (!realFile) return null;
              const relCheck = path.relative(realRoot, realFile);
              if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;
              const rel = relCheck.replace(/\\/g, '/');
              if (
                checkSecretGuard(rel, {
                  enabled: sec.secretGuardEnabled !== false,
                  isWrite: true,
                  shellEnabled: Boolean(sec.shellEnabled),
                }).blocked
              ) {
                return null;
              }
              const langKey = resolveAstLangKey(args.language ? String(args.language) : undefined, realFile);
              if (!langKey) return null;
              return { absPath: realFile, relPath: rel, langKey };
            })
          )
        );
        for (const c of resolvedCandidates) {
          if (c) candidates.push(c);
        }

        /** @type {Array<{ absPath: string, relPath: string, beforeContent: string, afterContent: string, replacements: number }>} */
        const computedEdits = [];
        if (candidates.length >= AST_WORKER_MIN_FILES) {
          const chunks = [];
          for (let i = 0; i < candidates.length; i += AST_WORKER_CHUNK_SIZE) {
            chunks.push(candidates.slice(i, i + AST_WORKER_CHUNK_SIZE));
          }
          const workerLimit = pLimit(4);
          const chunkResults = await Promise.all(
            chunks.map((chunk) =>
              workerLimit(async () => {
                if (ctx.signal?.aborted) throw new Error('Operation aborted.');
                return /** @type {{ edits?: Array<{ absPath: string, relPath: string, beforeContent: string, afterContent: string, replacements: number }> }} */ (
                  await runCpuTask('astScanFiles', { files: chunk, pattern, replacement }, { signal: ctx.signal })
                );
              })
            )
          );
          for (const res of chunkResults) {
            for (const ed of res.edits ?? []) {
              computedEdits.push(ed);
            }
          }
        } else {
          for (const file of candidates) {
            if (ctx.signal?.aborted) throw new Error('Operation aborted.');
            const lang = langFromKey(file.langKey);
            if (!lang) continue;
            const content = await readFile(file.absPath, 'utf8').catch(() => null);
            if (content === null) continue;
            const root = getAstGrep().parse(lang, content).root();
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
              computedEdits.push({
                absPath: file.absPath,
                relPath: file.relPath,
                beforeContent: content,
                afterContent: updated,
                replacements: nodes.length,
              });
            }
          }
        }

        if (!dryRun && computedEdits.length > 0 && sec.requireWriteApproval) {
          if (typeof ctx.requestApproval !== 'function') {
            throw new Error(
              'Write operation "ast_replace" requires operator approval, but approval queue is unavailable.'
            );
          }
          const summary = computedEdits.map((e) => e.relPath).join(', ');
          const decision = await ctx.requestApproval(
            'ast_replace',
            `${mount.name}: ${computedEdits.length} file(s) (${summary.slice(0, 140)})`,
            { grantable: false }
          );
          if (!decision.approved) {
            throw new Error(`Operator denied ast_replace: ${decision.reason}`);
          }
          const liveSec = ctx.getSecurity?.() ?? sec;
          if (liveSec.readOnly) {
            throw new Error('Local Folder entered Read-Only mode while awaiting approval; ast_replace aborted.');
          }
          const liveMount = ctx.mounts.getMount?.(mount.name);
          if (!liveMount || liveMount.readOnly) {
            throw new Error(`Mount "${mount.name}" became read-only or unmounted while awaiting approval.`);
          }
          for (const edit of computedEdits) {
            const liveGuard = checkSecretGuard(edit.relPath, {
              enabled: liveSec.secretGuardEnabled !== false,
              isWrite: true,
              shellEnabled: Boolean(liveSec.shellEnabled),
            });
            if (liveGuard.blocked) {
              throw new Error(liveGuard.reason || `Secret Guard blocked ${edit.relPath} after approval.`);
            }
            if (typeof ctx.mounts.verifyWithinMount === 'function') {
              await ctx.mounts.verifyWithinMount(edit.absPath, liveMount.name);
            }
          }
        }

        for (const edit of computedEdits) {
          if (!dryRun) {
            const tmpPath = `${edit.absPath}.lmcp-ast-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
            try {
              await writeFile(tmpPath, edit.afterContent, 'utf8');
              await rename(tmpPath, edit.absPath);
            } catch (err) {
              await unlink(tmpPath).catch(() => {});
              throw err;
            }
            ctx.snapshots?.record?.({
              tool: 'ast_replace',
              mountName: mount.name,
              relPath: edit.relPath || relPath,
              absPath: edit.absPath,
              existedBefore: true,
              beforeContent: edit.beforeContent,
              afterContent: edit.afterContent,
            });
          }
          changedFiles.push({ path: edit.relPath || relPath, replacements: edit.replacements });
        }

        if (!dryRun && changedFiles.length > 0) {
          invalidateCodeIntelCache();
        }
        return { mount: mount.name, dryRun, filesChanged: changedFiles.length, changedFiles };
      },
    },
  ];
}
