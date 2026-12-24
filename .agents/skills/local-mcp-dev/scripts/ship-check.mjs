// @ts-check
/**
 * Compact one-shot verification runner for agents.
 * Collapses format, build, invariants, lint, typecheck, and optional tests into a concise summary
 * to avoid dumping hundreds of lines of Prettier/TAP noise into agent context.
 *
 * Usage:
 *   node .agents/skills/local-mcp-dev/scripts/ship-check.mjs [--check-only] [--test <path>] [--full-ci]
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const args = process.argv.slice(2);
const checkOnly = args.includes('--check-only');
const fullCi = args.includes('--full-ci');
const testIdx = args.indexOf('--test');
const singleTest = testIdx >= 0 ? args[testIdx + 1] : null;
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/**
 * @param {string} label
 * @param {string} cmd
 * @param {string[]} cmdArgs
 */
function runStep(label, cmd, cmdArgs) {
  const start = Date.now();
  const res = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    shell: false,
  });
  const ms = Date.now() - start;
  if (res.status !== 0) {
    console.error(`FAIL ${label} (${ms}ms)`);
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
    const tail = combined.split(/\r?\n/).slice(-40).join('\n');
    console.error(tail);
    process.exit(res.status ?? 1);
  }
  console.log(`PASS ${label} (${ms}ms)`);
  return res.stdout ?? '';
}

runStep(checkOnly ? 'format:check' : 'format', npmCmd, ['run', checkOnly ? 'format:check' : 'format']);
runStep(checkOnly ? 'build:check' : 'build', npmCmd, ['run', checkOnly ? 'build:check' : 'build']);
runStep('check:invariants', npmCmd, ['run', 'check:invariants']);
runStep('lint', npmCmd, ['run', 'lint']);
runStep('typecheck', npmCmd, ['run', 'typecheck']);

if (singleTest) {
  runStep(`test:${singleTest}`, process.execPath, ['--test', singleTest]);
} else if (fullCi) {
  const out = runStep('test:coverage:ci', npmCmd, ['run', 'test:coverage:ci']);
  const summary = out.split(/\r?\n/).filter((l) => /^# (tests |pass |fail |skipped |all files)/.test(l));
  if (summary.length > 0) {
    console.log(summary.join('\n'));
  }
}

console.log('ALL CHECKS PASSED');
