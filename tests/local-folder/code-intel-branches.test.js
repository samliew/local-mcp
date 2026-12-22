// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractAstOutline,
  extractSymbolBodies,
  invalidateCodeIntelCache,
} from '../../src/local-folder/tools/code-intel.js';

describe('code-intel AST outline and symbol extraction branch coverage', () => {
  it('extracts outlines and symbol bodies across JS, TS, Markdown, HTML, CSS, Python, and fallback languages', () => {
    invalidateCodeIntelCache();

    const jsSrc = [
      'import fs from "node:fs";',
      'export class Greeter {',
      '  hello(name) {',
      '    return `hi ${name}`;',
      '  }',
      '}',
      'export async function compute(x) {',
      '  return x * 2;',
      '}',
      'const arrowFn = (a) => {',
      '  return a + 1;',
      '};',
    ].join('\n');

    const jsOutline = extractAstOutline(jsSrc, 'app.js');
    assert.ok(jsOutline.length >= 2);
    // Second call hits OUTLINE_CACHE
    assert.equal(extractAstOutline(jsSrc, 'app.js'), jsOutline);

    const jsBodies = extractSymbolBodies(jsSrc, 'app.js', 'compute');
    assert.ok(jsBodies.length >= 1);
    assert.match(jsBodies[0].content, /return x \* 2/);

    // Case-insensitive match & empty needle
    assert.ok(extractSymbolBodies(jsSrc, 'app.js', 'COMPUTE').length >= 1);
    assert.deepEqual(extractSymbolBodies(jsSrc, 'app.js', '   '), []);
    assert.deepEqual(extractSymbolBodies(jsSrc, 'app.js', 'nonExistentSymbol'), []);

    const tsSrc = [
      'export interface User { id: string; }',
      'export type UserId = string;',
      'export enum Role { Admin, Guest }',
      'export function getUser(id: UserId): User { return { id }; }',
    ].join('\n');
    const tsOutline = extractAstOutline(tsSrc, 'types.ts');
    assert.ok(tsOutline.length >= 3);
    assert.ok(extractSymbolBodies(tsSrc, 'types.ts', 'getUser').length >= 1);

    const mdOutline = extractAstOutline('# Heading 1\n\nSome text\n\n## Section 2\n', 'README.md');
    assert.ok(mdOutline.length >= 2);

    const htmlOutline = extractAstOutline('<section id="hero"><h1>Title</h1></section>', 'index.html');
    assert.ok(htmlOutline.length >= 1);

    const cssOutline = extractAstOutline('.card { color: red; }\n#main { padding: 4px; }\n', 'styles.css');
    assert.ok(cssOutline.length >= 2);

    const pySrc = [
      'class Worker:',
      '    def run(self):',
      '        return 1',
      '',
      'async def fetch_data(url):',
      '    return url',
    ].join('\n');
    const pyOutline = extractAstOutline(pySrc, 'worker.py');
    assert.ok(pyOutline.length >= 2);
    assert.ok(extractSymbolBodies(pySrc, 'worker.py', 'fetch_data').length >= 1);

    const txtOutline = extractAstOutline('plain text only', 'notes.txt');
    assert.ok(Array.isArray(txtOutline));
  });
});
