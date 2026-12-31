// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  OPTIONAL_PACKAGE_SPECS,
  getOptionalDepsDir,
  getOptionalInstallCommand,
  installOptionalPackage,
  isOptionalPackageInstalled,
  loadOptionalPackage,
  resolveOptionalPackagePath,
} from '../../src/shared/optional-runtime.js';
import { createTempDir } from '../helpers/test-utils.js';

const prevEnvDir = process.env.LOCAL_MCP_OPTIONAL_DEPS_DIR;

/**
 * Writes a minimal fake package into `<base>/node_modules/<pkgName>`.
 *
 * @param {string} baseDir
 * @param {string} pkgName
 * @param {string} [entrySource]
 * @param {Record<string, unknown>} [extraManifest]
 * @returns {string}
 */
function writeFakePackage(baseDir, pkgName, entrySource = 'export const value = 42;\n', extraManifest = {}) {
  const pkgDir = path.join(baseDir, 'node_modules', ...pkgName.split('/'));
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: pkgName, version: '1.0.0', type: 'module', main: 'index.js', ...extraManifest }, null, 2),
    'utf8'
  );
  fs.writeFileSync(path.join(pkgDir, 'index.js'), entrySource, 'utf8');
  return pkgDir;
}

afterEach(() => {
  if (prevEnvDir === undefined) {
    delete process.env.LOCAL_MCP_OPTIONAL_DEPS_DIR;
  } else {
    process.env.LOCAL_MCP_OPTIONAL_DEPS_DIR = prevEnvDir;
  }
});

describe('optional-runtime', () => {
  it('exports pinned version specs for meshcentral, @duckdb/node-api, and tesseract.js', () => {
    assert.equal(OPTIONAL_PACKAGE_SPECS.meshcentral, '^1.3.2');
    assert.equal(OPTIONAL_PACKAGE_SPECS['@duckdb/node-api'], '^2.0.1-r.2');
    assert.equal(OPTIONAL_PACKAGE_SPECS['tesseract.js'], '^7.0.0');
  });

  it('respects LOCAL_MCP_OPTIONAL_DEPS_DIR override in getOptionalDepsDir', async (t) => {
    const dir = await createTempDir('opt-dir-', t);
    assert.equal(getOptionalDepsDir({ LOCAL_MCP_OPTIONAL_DEPS_DIR: dir }), path.resolve(dir));
    assert.ok(getOptionalDepsDir({}).endsWith(path.join('.local-mcp', 'optional-deps')));
  });

  it('resolves local repo node_modules before optional-deps dir and blocks traversal', async (t) => {
    const repoRoot = await createTempDir('opt-repo-', t);
    const optDir = await createTempDir('opt-deps-', t);
    const localPkg = writeFakePackage(repoRoot, '@scope/fake-pkg', 'export const src = "local";\n');
    writeFakePackage(optDir, '@scope/fake-pkg', 'export const src = "optional";\n');

    const env = { LOCAL_MCP_OPTIONAL_DEPS_DIR: optDir };
    assert.equal(resolveOptionalPackagePath('@scope/fake-pkg', undefined, { projectRoot: repoRoot, env }), localPkg);
    assert.equal(
      resolveOptionalPackagePath('@scope/fake-pkg', 'index.js', { projectRoot: repoRoot, env }),
      path.join(localPkg, 'index.js')
    );
    assert.equal(resolveOptionalPackagePath('@scope/fake-pkg', '../escape.js', { projectRoot: repoRoot, env }), null);
    assert.equal(resolveOptionalPackagePath('../evil', undefined, { projectRoot: repoRoot, env }), null);
    assert.equal(isOptionalPackageInstalled('@scope/fake-pkg', { projectRoot: repoRoot, env }), true);
    assert.equal(isOptionalPackageInstalled('missing-pkg', { projectRoot: repoRoot, env }), false);
  });

  it('falls back to optional-deps dir when absent from local repo node_modules', async (t) => {
    const repoRoot = await createTempDir('opt-repo-', t);
    const optDir = await createTempDir('opt-deps-', t);
    const optPkg = writeFakePackage(optDir, 'only-opt');

    const env = { LOCAL_MCP_OPTIONAL_DEPS_DIR: optDir };
    assert.equal(resolveOptionalPackagePath('only-opt', undefined, { projectRoot: repoRoot, env }), optPkg);
    assert.equal(isOptionalPackageInstalled('only-opt', { projectRoot: repoRoot, env }), true);
  });

  it('builds actionable install commands', async (t) => {
    const optDir = await createTempDir('opt-deps-', t);
    assert.equal(
      getOptionalInstallCommand('meshcentral', { env: { LOCAL_MCP_OPTIONAL_DEPS_DIR: optDir } }),
      'npm run setup:meshcentral'
    );
    const duckCmd = getOptionalInstallCommand('@duckdb/node-api', { env: { LOCAL_MCP_OPTIONAL_DEPS_DIR: optDir } });
    assert.ok(duckCmd.includes('--prefix'));
    assert.ok(duckCmd.includes('@duckdb/node-api@^2.0.1-r.2'));
  });

  it('serializes installOptionalPackage calls, writes manifest, and reports progress', async (t) => {
    const optDir = await createTempDir('opt-install-', t);
    /** @type {string[]} */
    const events = [];
    /** @type {string[]} */
    const order = [];

    const first = installOptionalPackage('tesseract.js', {
      depsDir: optDir,
      onProgress: (ev) => events.push(`${ev.pkgName}:${ev.stage}`),
      installerFn: async (pkg, _ver, dir) => {
        order.push(`start:${pkg}`);
        await new Promise((r) => setTimeout(r, 20));
        const installedPath = writeFakePackage(dir, pkg);
        order.push(`end:${pkg}`);
        return { pkgName: pkg, version: '7.0.0', dir, installedPath };
      },
    });
    const second = installOptionalPackage('@duckdb/node-api', {
      depsDir: optDir,
      onProgress: (ev) => events.push(`${ev.pkgName}:${ev.stage}`),
      installerFn: async (pkg, _ver, dir) => {
        order.push(`start:${pkg}`);
        const installedPath = writeFakePackage(dir, pkg);
        order.push(`end:${pkg}`);
        return { pkgName: pkg, version: '2.0.1', dir, installedPath };
      },
    });

    await Promise.all([first, second]);
    assert.deepEqual(order, [
      'start:tesseract.js',
      'end:tesseract.js',
      'start:@duckdb/node-api',
      'end:@duckdb/node-api',
    ]);
    assert.ok(fs.existsSync(path.join(optDir, 'package.json')));
    assert.deepEqual(events, [
      'tesseract.js:start',
      'tesseract.js:done',
      '@duckdb/node-api:start',
      '@duckdb/node-api:done',
    ]);
  });

  it('throws on unknown package without explicit version and emits error progress on failure', async (t) => {
    const optDir = await createTempDir('opt-err-', t);
    await assert.rejects(
      () => installOptionalPackage('nonexistent-unknown-pkg', { depsDir: optDir }),
      /Unknown optional package/
    );

    /** @type {string[]} */
    const stages = [];
    await assert.rejects(
      () =>
        installOptionalPackage('tesseract.js', {
          depsDir: optDir,
          onProgress: (ev) => stages.push(ev.stage),
          installerFn: async () => {
            throw new Error('offline');
          },
        }),
      /offline/
    );
    assert.deepEqual(stages, ['start', 'error']);
  });

  it('loadOptionalPackage throws actionable error when autoInstall is false', async (t) => {
    const repoRoot = await createTempDir('opt-repo-', t);
    const optDir = await createTempDir('opt-deps-', t);
    await assert.rejects(
      () =>
        loadOptionalPackage('meshcentral', {
          projectRoot: repoRoot,
          env: { LOCAL_MCP_OPTIONAL_DEPS_DIR: optDir },
          autoInstall: false,
        }),
      /npm run setup:meshcentral/
    );
  });

  it('loadOptionalPackage auto-installs and dynamically imports ESM package from optional-deps', async (t) => {
    const repoRoot = await createTempDir('opt-repo-', t);
    const optDir = await createTempDir('opt-deps-', t);
    const mod = await loadOptionalPackage('tesseract.js', {
      projectRoot: repoRoot,
      depsDir: optDir,
      env: { LOCAL_MCP_OPTIONAL_DEPS_DIR: optDir },
      autoInstall: true,
      installerFn: async (pkg, _ver, dir) => {
        const installedPath = writeFakePackage(dir, pkg, 'export const loadedFrom = "optional-test";\n', {
          exports: { '.': { import: './index.js' } },
        });
        return { pkgName: pkg, version: '7.0.0', dir, installedPath };
      },
    });
    assert.equal(mod.loadedFrom, 'optional-test');
  });
});
