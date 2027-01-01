// @ts-check
/**
 * On-demand installer and dynamic loader for heavy optional runtime packages
 * (`meshcentral`, `@duckdb/node-api`, `tesseract.js`).
 *
 * Packages are stored outside the repository in `~/.local-mcp/optional-deps/`
 * (overridable via `LOCAL_MCP_OPTIONAL_DEPS_DIR`). Resolution always checks the
 * local repository `node_modules/` first so dev checkouts or vendored installs
 * keep working seamlessly.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { resolveEnvDataDir } from './runtime-info.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveNpmInvocation } from './update-manager.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;
const MAX_CAPTURE_BYTES = 128 * 1024;

/**
 * Pinned version ranges for on-demand optional runtime packages.
 * Kept in sync with upstream compatibility verified for Local MCP.
 */
export const OPTIONAL_PACKAGE_SPECS = Object.freeze({
  meshcentral: '^1.3.2',
  '@duckdb/node-api': '^2.0.1-r.2',
  'tesseract.js': '^7.0.0',
});

/** @typedef {keyof typeof OPTIONAL_PACKAGE_SPECS} OptionalPackageName */

/**
 * @typedef {Object} OptionalInstallProgress
 * @property {string} pkgName
 * @property {string} version
 * @property {'start' | 'done' | 'error'} stage
 * @property {string} message
 */

/**
 * @typedef {Object} OptionalResolveOptions
 * @property {string} [projectRoot]
 * @property {NodeJS.ProcessEnv} [env]
 */

/**
 * @typedef {Object} OptionalInstallResult
 * @property {string} pkgName
 * @property {string} version
 * @property {string} dir
 * @property {string} installedPath
 */

/**
 * @typedef {Object} OptionalInstallOptions
 * @property {string} [version]
 * @property {string} [depsDir]
 * @property {string} [projectRoot]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {number} [timeoutMs]
 * @property {(event: OptionalInstallProgress) => void} [onProgress]
 * @property {(pkgName: string, version: string, dir: string) => Promise<OptionalInstallResult | void>} [installerFn]
 */

/**
 * @typedef {OptionalInstallOptions & {
 *   autoInstall?: boolean,
 * }} OptionalLoadOptions
 */

/** @type {Promise<unknown>} */
let _installQueue = Promise.resolve();

/**
 * Returns the directory where on-demand optional runtime dependencies are installed.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getOptionalDepsDir(env = process.env) {
  const override = env.LOCAL_MCP_OPTIONAL_DEPS_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(resolveEnvDataDir(env), 'optional-deps');
}

/**
 * Resolves a package directory or subpath across local repo `node_modules` first,
 * then `~/.local-mcp/optional-deps/node_modules`.
 *
 * @param {string} pkgName
 * @param {string} [subpath]
 * @param {OptionalResolveOptions} [opts]
 * @returns {string | null}
 */
export function resolveOptionalPackagePath(pkgName, subpath, opts = {}) {
  if (!pkgName || typeof pkgName !== 'string' || pkgName.includes('..') || path.isAbsolute(pkgName)) {
    return null;
  }
  const projectRoot = path.resolve(opts.projectRoot ?? PROJECT_ROOT);
  const optionalDepsDir = getOptionalDepsDir(opts.env);
  const searchRoots = [path.join(projectRoot, 'node_modules'), path.join(optionalDepsDir, 'node_modules')];

  for (const nmDir of searchRoots) {
    const pkgDir = path.join(nmDir, ...pkgName.split('/'));
    if (subpath) {
      const candidate = path.resolve(pkgDir, subpath);
      const rel = path.relative(pkgDir, candidate);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        continue;
      }
      if (existsSync(candidate)) {
        return candidate;
      }
    } else if (existsSync(path.join(pkgDir, 'package.json'))) {
      return pkgDir;
    }
  }
  return null;
}

/**
 * Returns `true` when the optional package is installed locally or in `~/.local-mcp/optional-deps/`.
 *
 * @param {string} pkgName
 * @param {OptionalResolveOptions} [opts]
 * @returns {boolean}
 */
export function isOptionalPackageInstalled(pkgName, opts = {}) {
  return resolveOptionalPackagePath(pkgName, undefined, opts) !== null;
}

/**
 * Builds an actionable manual install instruction for an optional package.
 *
 * @param {string} pkgName
 * @param {OptionalResolveOptions & { version?: string }} [opts]
 * @returns {string}
 */
export function getOptionalInstallCommand(pkgName, opts = {}) {
  if (pkgName === 'meshcentral') {
    return 'npm run setup:meshcentral';
  }
  const version =
    opts.version ??
    (Object.hasOwn(OPTIONAL_PACKAGE_SPECS, pkgName)
      ? OPTIONAL_PACKAGE_SPECS[/** @type {OptionalPackageName} */ (pkgName)]
      : 'latest');
  const dir = getOptionalDepsDir(opts.env);
  return `npm install --no-audit --no-fund --prefix "${dir}" ${pkgName}@${version}`;
}

/**
 * Serialises an async task onto the module-level install lock so concurrent
 * `npm install` invocations never race against the same prefix directory.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function withInstallLock(fn) {
  const run = _installQueue.then(fn, fn);
  _installQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * Ensures the optional-deps directory and a minimal private `package.json` exist.
 *
 * @param {string} depsDir
 * @returns {Promise<void>}
 */
async function ensureOptionalDepsManifest(depsDir) {
  await mkdir(depsDir, { recursive: true, mode: 0o700 });
  const manifestPath = path.join(depsDir, 'package.json');
  if (!existsSync(manifestPath)) {
    const manifest = {
      name: 'local-mcp-optional-deps',
      private: true,
      description: 'On-demand optional runtime dependencies managed by local-mcp.',
    };
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }
}

/**
 * Appends chunk text to a bounded diagnostic buffer.
 *
 * @param {string} current
 * @param {Buffer | string} chunk
 * @returns {string}
 */
function appendBounded(current, chunk) {
  const next = current + String(chunk);
  if (next.length <= MAX_CAPTURE_BYTES) {
    return next;
  }
  return next.slice(next.length - MAX_CAPTURE_BYTES);
}

/**
 * Spawns `npm install --no-audit --no-fund --prefix <depsDir> <pkg>@<version>` without a shell.
 *
 * @param {string} pkgName
 * @param {string} version
 * @param {string} depsDir
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function runNpmInstall(pkgName, version, depsDir, timeoutMs) {
  const spec = `${pkgName}@${version}`;
  const invocation = resolveNpmInvocation(['install', '--no-audit', '--no-fund', '--prefix', depsDir, spec]);

  return new Promise((resolve, reject) => {
    const child = spawn(invocation.bin, invocation.args, {
      cwd: depsDir,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore termination errors on timeout.
      }
      reject(new Error(`Timed out installing ${spec} after ${timeoutMs}ms.`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error(`Failed to launch npm to install ${spec}: ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve();
        return;
      }
      const detail = (stderr || stdout).trim().split(/\r?\n/).slice(-5).join(' | ');
      reject(new Error(`npm install ${spec} failed (exit ${code ?? 'null'})${detail ? `: ${detail}` : ''}`));
    });
  });
}

/**
 * Installs an optional package into `~/.local-mcp/optional-deps/` (or `opts.depsDir`).
 *
 * @param {string} pkgName
 * @param {OptionalInstallOptions} [opts]
 * @returns {Promise<OptionalInstallResult>}
 */
export async function installOptionalPackage(pkgName, opts = {}) {
  const knownVersion = Object.hasOwn(OPTIONAL_PACKAGE_SPECS, pkgName)
    ? OPTIONAL_PACKAGE_SPECS[/** @type {OptionalPackageName} */ (pkgName)]
    : undefined;
  const version = opts.version ?? knownVersion;
  if (!version) {
    throw new Error(`Unknown optional package "${pkgName}". Pass an explicit version option to install it.`);
  }

  const depsDir = opts.depsDir ? path.resolve(opts.depsDir) : getOptionalDepsDir(opts.env);
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS);
  const onProgress = opts.onProgress;

  return withInstallLock(async () => {
    await ensureOptionalDepsManifest(depsDir);
    onProgress?.({
      pkgName,
      version,
      stage: 'start',
      message: `Installing optional runtime ${pkgName}@${version} into ${depsDir}...`,
    });

    try {
      if (opts.installerFn) {
        const res = await opts.installerFn(pkgName, version, depsDir);
        const installedPath = res?.installedPath ?? path.join(depsDir, 'node_modules', ...pkgName.split('/'));
        onProgress?.({
          pkgName,
          version,
          stage: 'done',
          message: `Installed optional runtime ${pkgName}@${version}.`,
        });
        return { pkgName, version, dir: depsDir, installedPath };
      }

      await runNpmInstall(pkgName, version, depsDir, timeoutMs);
      const installedPath = path.join(depsDir, 'node_modules', ...pkgName.split('/'));
      onProgress?.({
        pkgName,
        version,
        stage: 'done',
        message: `Installed optional runtime ${pkgName}@${version}.`,
      });
      return { pkgName, version, dir: depsDir, installedPath };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      onProgress?.({
        pkgName,
        version,
        stage: 'error',
        message: `Failed to install ${pkgName}@${version}: ${message}`,
      });
      throw err;
    }
  });
}

/**
 * Resolves the importable entrypoint file URL for an installed package directory.
 *
 * @param {string} pkgDir
 * @param {string} pkgName
 * @returns {string}
 */
function resolvePackageEntryUrl(pkgDir, pkgName) {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const baseDir = pkgDir.includes(path.join('node_modules', ...pkgName.split('/')))
    ? path.resolve(pkgDir, ...pkgName.split('/').map(() => '..'), '..')
    : pkgDir;

  // Prefer ESM export target from package.json when present.
  try {
    const raw = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const exp = raw?.exports;
    /** @type {string | undefined} */
    let esmEntry;
    if (typeof exp === 'string') {
      esmEntry = exp;
    } else if (exp && typeof exp === 'object') {
      const rootExp = exp['.'] ?? exp;
      if (typeof rootExp === 'string') {
        esmEntry = rootExp;
      } else if (rootExp && typeof rootExp === 'object') {
        esmEntry =
          (typeof rootExp.import === 'string' ? rootExp.import : rootExp.import?.default) ??
          (typeof rootExp.default === 'string' ? rootExp.default : undefined);
      }
    }
    const candidate = esmEntry ?? (typeof raw?.module === 'string' ? raw.module : raw?.main);
    if (typeof candidate === 'string' && candidate.trim()) {
      const resolved = path.resolve(pkgDir, candidate);
      if (existsSync(resolved)) {
        return pathToFileURL(resolved).href;
      }
    }
  } catch {
    // Fall through to createRequire resolution.
  }

  try {
    const req = createRequire(path.join(baseDir, 'package.json'));
    const resolved = req.resolve(pkgName);
    return pathToFileURL(resolved).href;
  } catch {
    const fallback = path.join(pkgDir, 'index.js');
    if (existsSync(fallback)) {
      return pathToFileURL(fallback).href;
    }
    throw new Error(`Could not resolve entrypoint for optional package "${pkgName}" at ${pkgDir}.`);
  }
}

/**
 * Resolves and dynamically imports an optional runtime package from local `node_modules/`
 * or `~/.local-mcp/optional-deps/node_modules/`.
 *
 * When `opts.autoInstall` is `true` and the package is missing, installs it into
 * `~/.local-mcp/optional-deps/` first. Otherwise throws an actionable error.
 *
 * @param {string} pkgName
 * @param {OptionalLoadOptions} [opts]
 * @returns {Promise<any>}
 */
export async function loadOptionalPackage(pkgName, opts = {}) {
  let pkgDir = resolveOptionalPackagePath(pkgName, undefined, opts);
  if (!pkgDir) {
    if (!opts.autoInstall) {
      const cmd = getOptionalInstallCommand(pkgName, opts);
      throw new Error(`Optional runtime "${pkgName}" is not installed. Install it with: ${cmd}`);
    }
    const onProgress =
      opts.onProgress ??
      ((ev) => {
        if (ev.stage === 'start' || ev.stage === 'done') {
          console.error(`[optional-runtime] ${ev.message}`);
        }
      });
    await installOptionalPackage(pkgName, { ...opts, onProgress });
    pkgDir = resolveOptionalPackagePath(pkgName, undefined, opts);
    if (!pkgDir) {
      throw new Error(
        `Optional runtime "${pkgName}" was installed but could not be resolved from ${getOptionalDepsDir(opts.env)}.`
      );
    }
  }

  const entryUrl = resolvePackageEntryUrl(pkgDir, pkgName);
  return import(entryUrl);
}
