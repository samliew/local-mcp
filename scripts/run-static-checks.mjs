// @ts-check
/**
 * Runs independent static verification gates concurrently.
 *
 * Flags:
 *   --skip-build-check  Skip `build:check` (used in CI after `npm run build`).
 *   --no-cache          Disable tool caches (`.cache/`) for clean CI runs.
 */
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @typedef {Object} CheckCommand
 * @property {string} cmd - Executable path.
 * @property {string[]} args - Command arguments.
 */

/**
 * @typedef {Object} StaticCheckSpec
 * @property {string} name - Human-readable gate name.
 * @property {CheckCommand[]} commands - Commands run sequentially for this gate.
 */

/**
 * @typedef {Object} StaticCheckResult
 * @property {string} name - Gate name.
 * @property {boolean} ok - True if all commands exited with code 0.
 * @property {number} durationMs - Total elapsed wall time in milliseconds.
 * @property {string} output - Combined stdout/stderr output.
 * @property {string} [errorMessage] - Optional failure summary.
 */

/**
 * Builds the list of static check specifications based on CLI flags.
 *
 * @param {{ skipBuildCheck: boolean, noCache: boolean }} options
 * @returns {StaticCheckSpec[]}
 */
export function buildStaticCheckSpecs({ skipBuildCheck, noCache }) {
  /** @type {StaticCheckSpec[]} */
  const specs = [];

  if (!skipBuildCheck) {
    specs.push({
      name: 'build:check',
      commands: [{ cmd: process.execPath, args: ['scripts/build-assets.mjs', '--check'] }],
    });
  }

  specs.push(
    {
      name: 'check:invariants',
      commands: [{ cmd: process.execPath, args: ['scripts/check-invariants.mjs'] }],
    },
    {
      name: 'lint',
      commands: [
        {
          cmd: process.execPath,
          args: noCache
            ? ['node_modules/eslint/bin/eslint.js', '.']
            : ['node_modules/eslint/bin/eslint.js', '--cache', '--cache-location', '.cache/eslint', '.'],
        },
      ],
    },
    {
      name: 'lint:ox',
      commands: [
        {
          cmd: process.execPath,
          args: ['node_modules/oxlint/bin/oxlint'],
        },
      ],
    },
    {
      name: 'lint:schemas',
      commands: [
        {
          cmd: process.execPath,
          args: ['scripts/lint-schemas.mjs'],
        },
      ],
    },
    {
      name: 'format:check',
      commands: [
        {
          cmd: process.execPath,
          args: noCache
            ? ['node_modules/prettier/bin/prettier.cjs', '--check', '.']
            : [
                'node_modules/prettier/bin/prettier.cjs',
                '--cache',
                '--cache-location',
                '.cache/prettier',
                '--check',
                '.',
              ],
        },
      ],
    },
    {
      name: 'typecheck',
      commands: [
        { cmd: process.execPath, args: ['scripts/typecheck.mjs'] },
        {
          cmd: process.execPath,
          args: noCache
            ? ['node_modules/typescript/bin/tsc', '--noEmit', '--incremental', 'false']
            : ['node_modules/typescript/bin/tsc', '--noEmit'],
        },
      ],
    }
  );

  return specs;
}

/**
 * Runs a single child command and captures its combined output.
 *
 * @param {CheckCommand} command
 * @param {string} cwd
 * @returns {Promise<{ ok: boolean, code: number | null, output: string }>}
 */
function runCommand(command, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command.cmd, command.args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    /** @type {Buffer[]} */
    const chunks = [];
    child.stdout?.on('data', (chunk) => chunks.push(chunk));
    child.stderr?.on('data', (chunk) => chunks.push(chunk));

    child.on('error', (err) => {
      resolve({
        ok: false,
        code: null,
        output: Buffer.concat(chunks).toString('utf8') + `\nFailed to spawn ${command.cmd}: ${err.message}\n`,
      });
    });

    child.on('close', (code) => {
      resolve({
        ok: code === 0,
        code,
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

/**
 * Executes a static check specification and records elapsed time and output.
 *
 * @param {StaticCheckSpec} spec
 * @param {string} cwd
 * @returns {Promise<StaticCheckResult>}
 */
async function runStaticCheck(spec, cwd) {
  const start = performance.now();
  let combinedOutput = '';

  for (const command of spec.commands) {
    const res = await runCommand(command, cwd);
    combinedOutput += res.output;
    if (!res.ok) {
      return {
        name: spec.name,
        ok: false,
        durationMs: Math.round(performance.now() - start),
        output: combinedOutput,
        errorMessage: res.code === null ? 'spawn error' : `exit code ${res.code}`,
      };
    }
  }

  return {
    name: spec.name,
    ok: true,
    durationMs: Math.round(performance.now() - start),
    output: combinedOutput,
  };
}

/**
 * Formats milliseconds into seconds with two decimal places.
 *
 * @param {number} ms
 * @returns {string}
 */
function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * Entrypoint for running static checks in parallel.
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  const skipBuildCheck = argv.includes('--skip-build-check');
  const noCache = argv.includes('--no-cache');

  if (!noCache) {
    await mkdir(path.join(REPO_ROOT, '.cache'), { recursive: true });
  }

  const specs = buildStaticCheckSpecs({ skipBuildCheck, noCache });
  const totalStart = performance.now();

  console.log(
    `Running ${specs.length} static checks in parallel (${noCache ? 'no-cache' : 'cached'}): ${specs.map((s) => s.name).join(', ')}`
  );

  const results = await Promise.all(specs.map((spec) => runStaticCheck(spec, REPO_ROOT)));
  const totalMs = Math.round(performance.now() - totalStart);

  for (const result of results) {
    const status = result.ok ? 'PASS' : `FAIL (${result.errorMessage ?? 'error'})`;
    console.log(`  [${status}] ${result.name} (${formatSeconds(result.durationMs)})`);
  }

  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    console.error('');
    for (const result of failed) {
      console.error(`=== ${result.name} output ===`);
      process.stderr.write(result.output);
      if (result.output && !result.output.endsWith('\n')) {
        console.error('');
      }
    }
    console.error(`\nStatic checks failed: ${failed.length}/${results.length} in ${formatSeconds(totalMs)}.`);
    return 1;
  }

  console.log(`All ${results.length} static checks passed in ${formatSeconds(totalMs)}.`);
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  process.exitCode = await main();
}
