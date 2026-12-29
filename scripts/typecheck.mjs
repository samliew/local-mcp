// @ts-check
/**
 * Repository-wide static `// @ts-check`, ES module specifier, and JSDoc type-reference
 * verifier. Adapted from ../puzzles/scripts/typecheck.mjs with zero dependencies.
 *
 *   node scripts/typecheck.mjs
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_DIRS = ['bin', 'src', 'scripts', 'tests'];

/**
 * @typedef {Object} TypecheckIssue
 * @property {string} file - Repo-relative file path.
 * @property {number} line - 1-based line number.
 * @property {string} message - Diagnostic description.
 */

/**
 * Recursively collects `.js` and `.mjs` files under `dir`.
 *
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function collectJsFiles(dir) {
  /** @type {string[]} */
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'node_modules' || entry.name === 'client') continue;
      out.push(...(await collectJsFiles(full)));
    } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Extracts exported symbol names and JSDoc `@typedef` names from a source file.
 *
 * @param {string} source
 * @returns {{ symbols: Set<string>, reexportFiles: string[] }}
 */
export function extractDefinedTypesAndExports(source) {
  /** @type {Set<string>} */
  const symbols = new Set();
  /** @type {string[]} */
  const reexportFiles = [];

  const typedefTagRegex = /@typedef\s+/g;
  /** @type {RegExpExecArray | null} */
  let match;
  while ((match = typedefTagRegex.exec(source)) !== null) {
    let cursor = match.index + match[0].length;
    if (source[cursor] === '{') {
      let depth = 0;
      let closeIdx = -1;
      for (let i = cursor; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
          depth--;
          if (depth === 0) {
            closeIdx = i;
            break;
          }
        }
      }
      if (closeIdx === -1) continue;
      cursor = closeIdx + 1;
    }
    const rest = source.slice(cursor);
    const nameMatch = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(rest);
    if (nameMatch) {
      symbols.add(nameMatch[1]);
    }
  }

  const declRegex = /\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  while ((match = declRegex.exec(source)) !== null) {
    symbols.add(match[1]);
  }

  const namedExportRegex = /\bexport\s*\{([^}]+)\}(?:\s*from\s*['"]([^'"]+)['"])?/g;
  while ((match = namedExportRegex.exec(source)) !== null) {
    const list = match[1].split(',');
    for (const rawItem of list) {
      const cleaned = rawItem
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .trim();
      if (!cleaned) continue;
      const parts = cleaned.split(/\s+as\s+/);
      const exportedName = (parts[1] || parts[0]).trim();
      if (exportedName) symbols.add(exportedName);
    }
    if (match[2]) {
      reexportFiles.push(match[2]);
    }
  }

  const starExportRegex = /\bexport\s+\*\s+from\s+['"]([^'"]+)['"]/g;
  while ((match = starExportRegex.exec(source)) !== null) {
    reexportFiles.push(match[1]);
  }

  return { symbols, reexportFiles };
}

/**
 * Checks whether a brace expression starting at `openIdx` (`{`) has balanced `{}` braces.
 *
 * @param {string} text
 * @param {number} openIdx
 * @returns {{ closed: boolean, content: string }}
 */
export function parseBalancedBraces(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return { closed: true, content: text.slice(openIdx + 1, i).trim() };
      }
    }
  }
  return { closed: false, content: '' };
}

/**
 * Verifies `// @ts-check` headers, relative module specifiers, JSDoc brace balance,
 * and JSDoc `import('...').Symbol` references across the repository.
 *
 * @param {string} [repoRoot]
 * @returns {Promise<{ filesChecked: number, issues: TypecheckIssue[] }>}
 */
export async function typecheckRepository(repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')) {
  /** @type {TypecheckIssue[]} */
  const issues = [];
  /** @type {string[]} */
  const allFiles = [];

  for (const relDir of SOURCE_DIRS) {
    const absDir = path.join(repoRoot, relDir);
    if (existsSync(absDir)) {
      allFiles.push(...(await collectJsFiles(absDir)));
    }
  }

  /** @type {Map<string, { source: string, symbols: Set<string>, reexportFiles: string[] }>} */
  const fileCache = new Map();

  /**
   * @param {string} absPath
   * @returns {Promise<{ source: string, symbols: Set<string>, reexportFiles: string[] } | null>}
   */
  async function getFileMeta(absPath) {
    const existing = fileCache.get(absPath);
    if (existing) return existing;
    if (!existsSync(absPath)) return null;
    const source = await readFile(absPath, 'utf8');
    const parsed = extractDefinedTypesAndExports(source);
    const meta = { source, symbols: parsed.symbols, reexportFiles: parsed.reexportFiles };
    fileCache.set(absPath, meta);
    return meta;
  }

  /**
   * @param {string} absPath
   * @param {string} symbolName
   * @param {Set<string>} [visited]
   * @returns {Promise<boolean>}
   */
  async function hasSymbolInFile(absPath, symbolName, visited = new Set()) {
    if (visited.has(absPath)) return false;
    visited.add(absPath);
    const meta = await getFileMeta(absPath);
    if (!meta) return false;
    if (meta.symbols.has(symbolName)) return true;
    for (const relSpec of meta.reexportFiles) {
      if (!relSpec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(absPath), relSpec);
      if (await hasSymbolInFile(target, symbolName, visited)) return true;
    }
    return false;
  }

  for (const absFile of allFiles) {
    const relFile = path.relative(repoRoot, absFile).split(path.sep).join('/');
    const meta = await getFileMeta(absFile);
    if (!meta) continue;
    const { source } = meta;
    const lines = source.split(/\r?\n/);

    const firstIdx = lines[0]?.startsWith('#!') ? 1 : 0;
    const headerLine = (lines[firstIdx] || '').replace(/^\uFEFF/, '').trim();
    if (headerLine !== '// @ts-check') {
      issues.push({
        file: relFile,
        line: firstIdx + 1,
        message: `Missing "// @ts-check" on line ${firstIdx + 1} (found: ${JSON.stringify(headerLine)})`,
      });
    }

    const codeWithoutTemplates = source.replace(/`(?:\\[\s\S]|[^`\\])*`/g, (m) => m.replace(/[^\r\n]/g, ' '));
    const staticSpecRegex = /(?:^|\n)\s*(?:import|export)\s+(?:[^;]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
    /** @type {RegExpExecArray | null} */
    let specMatch;
    while ((specMatch = staticSpecRegex.exec(codeWithoutTemplates)) !== null) {
      const specifier = specMatch[1];
      const resolved = path.resolve(path.dirname(absFile), specifier);
      if (!existsSync(resolved)) {
        const line = source.slice(0, specMatch.index).split(/\r?\n/).length;
        issues.push({
          file: relFile,
          line,
          message: `Unresolved relative module specifier "${specifier}"`,
        });
      }
    }

    const commentRegex = /\/\*\*[\s\S]*?\*\//g;
    /** @type {RegExpExecArray | null} */
    let commentMatch;
    while ((commentMatch = commentRegex.exec(source)) !== null) {
      const block = commentMatch[0];
      const jsdocImportRegex =
        /@(?:param|returns|return|type|typedef|property)\b[\s\S]*?import\(\s*['"]([^'"]+)['"]\s*\)\.([A-Za-z_$][A-Za-z0-9_$]*)/g;
      /** @type {RegExpExecArray | null} */
      let impMatch;
      while ((impMatch = jsdocImportRegex.exec(block)) !== null) {
        const specifier = impMatch[1];
        const symbolName = impMatch[2];
        if (!specifier.startsWith('.') || specifier === '...') continue;
        const resolved = path.resolve(path.dirname(absFile), specifier);
        const line = source.slice(0, commentMatch.index + impMatch.index).split(/\r?\n/).length;
        if (!existsSync(resolved)) {
          issues.push({
            file: relFile,
            line,
            message: `Unresolved JSDoc import("${specifier}").${symbolName}`,
          });
          continue;
        }
        const found = await hasSymbolInFile(resolved, symbolName);
        if (!found) {
          issues.push({
            file: relFile,
            line,
            message: `Symbol "${symbolName}" is not exported or @typedef-defined in "${specifier}"`,
          });
        }
      }

      const tagRegex = /@(param|returns|return|type|typedef|property)\s+\{/g;
      /** @type {RegExpExecArray | null} */
      let tagMatch;
      while ((tagMatch = tagRegex.exec(block)) !== null) {
        const braceIdx = tagMatch.index + tagMatch[0].length - 1;
        const parsed = parseBalancedBraces(block, braceIdx);
        const line = source.slice(0, commentMatch.index + tagMatch.index).split(/\r?\n/).length;
        if (!parsed.closed || !parsed.content) {
          issues.push({
            file: relFile,
            line,
            message: `Malformed or empty JSDoc @${tagMatch[1]} type annotation`,
          });
        }
      }
    }
  }

  return { filesChecked: allFiles.length, issues };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { filesChecked, issues } = await typecheckRepository();
  if (issues.length > 0) {
    console.error(`Typecheck found ${issues.length} issue(s) across ${filesChecked} files:`);
    for (const issue of issues) {
      console.error(`  ${issue.file}:${issue.line} — ${issue.message}`);
    }
    process.exit(1);
  }
  console.log(`Typecheck passed (${filesChecked} files verified with // @ts-check and JSDoc contracts).`);
}
