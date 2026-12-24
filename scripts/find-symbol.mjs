// @ts-check
/**
 * Zero-dependency symbol, method, route, and MCP tool locator.
 * Helps agents jump straight to exact line spans in large files instead of reading whole files.
 *
 * Usage:
 *   node scripts/find-symbol.mjs <file> [query]
 *   node scripts/find-symbol.mjs src/shared/dashboard-server.js /api/download
 *   node scripts/find-symbol.mjs src/shared/orchestrator.js applySettings
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Computes approximate end line for a brace-delimited block starting at `startIdx`.
 *
 * @param {string[]} lines
 * @param {number} startIdx
 * @returns {number}
 */
function findBlockEnd(lines, startIdx) {
  let depth = 0;
  let seenOpen = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (ch === '{') {
        depth += 1;
        seenOpen = true;
      } else if (ch === '}') {
        depth -= 1;
        if (seenOpen && depth <= 0) {
          return i + 1;
        }
      }
    }
  }
  return Math.min(lines.length, startIdx + 1);
}

/**
 * Extracts classes, functions, methods, `/api/*` routes, and MCP tool names from a JS file.
 *
 * @param {string} filePath
 * @param {string} [query]
 * @returns {Promise<Array<{ kind: string, name: string, start: number, end: number }>>}
 */
export async function findSymbols(filePath, query = '') {
  const abs = path.resolve(filePath);
  const content = await readFile(abs, 'utf8');
  const lines = content.split(/\r?\n/);
  const needle = query.trim().toLowerCase();

  /** @type {Array<{ kind: string, name: string, start: number, end: number }>} */
  const results = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
      continue;
    }

    let kind = '';
    let name = '';

    const classMatch = trimmed.match(/^(?:export\s+)?class\s+([A-Za-z0-9_$]+)/);
    const fnMatch = trimmed.match(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/);
    const methodMatch = line.match(/^ {2}(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{/);
    const routeMatch = trimmed.match(/pathname\s*(?:===|\.startsWith\()\s*['"`](\/api\/[^'"`]+)['"`]/);
    const toolMatch = trimmed.match(/^name:\s*['"`]([a-z0-9_]+)['"`],?$/);

    if (classMatch) {
      kind = 'class';
      name = classMatch[1];
    } else if (fnMatch) {
      kind = 'function';
      name = fnMatch[1];
    } else if (methodMatch && !['if', 'for', 'while', 'switch', 'catch', 'return'].includes(methodMatch[1])) {
      kind = 'method';
      name = methodMatch[1];
    } else if (routeMatch) {
      kind = 'route';
      name = routeMatch[1];
    } else if (toolMatch) {
      const nextChunk = lines.slice(i, i + 12).join('\n');
      if (nextChunk.includes('inputSchema') || nextChunk.includes('description:')) {
        kind = 'tool';
        name = toolMatch[1];
      }
    }

    if (!kind) continue;
    if (needle && !name.toLowerCase().includes(needle) && !kind.includes(needle)) continue;

    const end = findBlockEnd(lines, i);
    results.push({ kind, name, start: i + 1, end });
  }

  return results;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const [, , fileArg, queryArg = ''] = process.argv;
  if (!fileArg) {
    console.error('Usage: node scripts/find-symbol.mjs <file> [query]');
    process.exit(2);
  }
  const matches = await findSymbols(fileArg, queryArg);
  if (matches.length === 0) {
    console.log(`No symbols matching "${queryArg}" in ${fileArg}.`);
    process.exit(0);
  }
  for (const m of matches) {
    console.log(`${m.kind.padEnd(8)} ${m.name.padEnd(42)} L${m.start}-${m.end}`);
  }
}
