// @ts-check
/**
 * Cross-platform unit test runner that recursively discovers `tests/**\/*.test.js`
 * (excluding `tests/integration/`, `tests/replay/`, and `tests/helpers/`) and forwards
 * any CLI flags (such as `--test-timeout`, `--test-concurrency`, `--test-shard`) to `node --test`.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * @param {string} dir
 * @param {string[]} out
 */
function collectTests(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'integration' || entry.name === 'replay' || entry.name === 'helpers') continue;
      collectTests(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      out.push(path.relative(process.cwd(), full));
    }
  }
}

/** @type {string[]} */
const files = [];
collectTests(path.resolve(process.cwd(), 'tests'), files);
files.sort();

const extraArgs = process.argv.slice(2);
const hasExplicitTimeout = extraArgs.some((arg) => arg === '--test-timeout' || arg.startsWith('--test-timeout='));
const baseArgs = hasExplicitTimeout ? ['--test'] : ['--test', '--test-timeout=30000'];

const res = spawnSync(process.execPath, [...baseArgs, ...extraArgs, ...files], {
  stdio: 'inherit',
});
process.exit(res.status ?? 1);
