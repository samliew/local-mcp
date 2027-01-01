// @ts-check
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createTempDir } from '../helpers/test-utils.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

/**
 * Runs ESLint against an inline snippet using `--stdin-filename` so repo globs apply.
 *
 * @param {string} code
 * @param {string} virtualFilename
 * @returns {Promise<{ exitCode: number | null, output: string }>}
 */
function lintStdinWithEslint(code, virtualFilename) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        path.join(REPO_ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js'),
        '--config',
        path.join(REPO_ROOT, 'eslint.config.mjs'),
        '--stdin',
        '--stdin-filename',
        virtualFilename,
      ],
      { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    /** @type {Buffer[]} */
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => chunks.push(c));
    child.on('error', reject);
    child.on('close', (exitCode) => {
      resolve({ exitCode, output: Buffer.concat(chunks).toString('utf8') });
    });
    child.stdin.end(code, 'utf8');
  });
}

describe('Oxlint & ESLint anti-slop rules', () => {
  it('oxlint flags oxc/no-accumulating-spread', async (t) => {
    const tmpDir = await createTempDir('oxlint-test-', t);
    const sample = path.join(tmpDir, 'bad-spread.js');
    await writeFile(
      sample,
      [
        'export function mergeAll(items) {',
        '  let acc = {};',
        '  for (const item of items) {',
        '    acc = { ...acc, ...item };',
        '  }',
        '  return acc;',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );

    let failed = false;
    let output = '';
    try {
      await execFileAsync(
        process.execPath,
        [
          path.join(REPO_ROOT, 'node_modules', 'oxlint', 'bin', 'oxlint'),
          '--config',
          path.join(REPO_ROOT, '.oxlintrc.json'),
          sample,
        ],
        { cwd: REPO_ROOT, windowsHide: true }
      );
    } catch (err) {
      failed = true;
      const e = /** @type {{ stdout?: string, stderr?: string }} */ (err);
      output = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
    }

    assert.equal(failed, true, 'expected oxlint to exit non-zero on accumulating spread');
    assert.match(output, /no-accumulating-spread/);
  });

  it('eslint flags Reflect.get', async () => {
    const code = ['export function readProp(obj, key) {', '  return Reflect.get(obj, key);', '}', ''].join('\n');
    const result = await lintStdinWithEslint(code, 'src/shared/reflect-get-probe.js');
    assert.notEqual(result.exitCode, 0, 'expected eslint to exit non-zero on Reflect.get');
    assert.match(result.output, /Reflect\.get/);
  });
});
