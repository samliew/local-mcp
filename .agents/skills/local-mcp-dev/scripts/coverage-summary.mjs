// @ts-check
/**
 * Compact V8 coverage summary script.
 * Runs `npm run test:coverage:ci` (or reads a captured log file) and prints only the aggregate
 * coverage row plus the lowest-branch and lowest-function files instead of a 350-line table.
 *
 * Usage:
 *   node .agents/skills/local-mcp-dev/scripts/coverage-summary.mjs [--from-file /tmp/cov.txt] [--top 10]
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const args = process.argv.slice(2);
const fromIdx = args.indexOf('--from-file');
const fromFile = fromIdx >= 0 ? args[fromIdx + 1] : null;
const topIdx = args.indexOf('--top');
const topN = topIdx >= 0 ? Math.max(1, Number(args[topIdx + 1]) || 10) : 10;
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

let raw;
if (fromFile) {
  raw = readFileSync(fromFile, 'utf8');
} else {
  const res = spawnSync(npmCmd, ['run', 'test:coverage:ci'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
  });
  raw = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  if (res.status !== 0) {
    console.error(raw.split(/\r?\n/).slice(-35).join('\n'));
    process.exit(res.status ?? 1);
  }
}

/** @type {Array<{ file: string, line: number, branch: number, func: number }>} */
const rows = [];
let allFilesLine = '';
const totals = [];

for (const line of raw.split(/\r?\n/)) {
  if (/^# (tests |pass |fail |skipped )/.test(line)) {
    totals.push(line.replace(/^#\s*/, ''));
  }
  if (/^#\s+all files\s+\|/.test(line)) {
    allFilesLine = line.replace(/^#\s*/, '');
    continue;
  }
  const m = line.match(/^#\s+([\w./-]+)\s+\|\s+([\d.]+)\s+\|\s+([\d.]+)\s+\|\s+([\d.]+)\s+\|/);
  if (m && m[1].endsWith('.js')) {
    rows.push({ file: m[1], line: Number(m[2]), branch: Number(m[3]), func: Number(m[4]) });
  }
}

console.log(totals.join(' | '));
if (allFilesLine) console.log(allFilesLine);

console.log(`\nLowest ${topN} Branch %:`);
for (const r of [...rows].sort((a, b) => a.branch - b.branch).slice(0, topN)) {
  console.log(
    `  ${r.file.padEnd(32)} L:${r.line.toFixed(2).padStart(6)}  B:${r.branch.toFixed(2).padStart(6)}  F:${r.func.toFixed(2).padStart(6)}`
  );
}

console.log(`\nLowest ${topN} Func %:`);
for (const r of [...rows].sort((a, b) => a.func - b.func).slice(0, topN)) {
  console.log(
    `  ${r.file.padEnd(32)} L:${r.line.toFixed(2).padStart(6)}  B:${r.branch.toFixed(2).padStart(6)}  F:${r.func.toFixed(2).padStart(6)}`
  );
}
