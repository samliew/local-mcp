// @ts-check
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

describe('MCP Registry manifest parity (package.json <-> server.json)', () => {
  it('keeps package.json and server.json metadata synchronized', async () => {
    const [pkgRaw, serverRaw] = await Promise.all([
      readFile(path.join(ROOT_DIR, 'package.json'), 'utf8'),
      readFile(path.join(ROOT_DIR, 'server.json'), 'utf8'),
    ]);
    const pkg = JSON.parse(pkgRaw);
    const server = JSON.parse(serverRaw);

    assert.ok(server.$schema, 'server.json must declare $schema');
    assert.equal(server.name, 'io.github.samliew/local-mcp');
    assert.equal(pkg.mcpName, server.name, 'package.json mcpName must match server.json name');
    assert.equal(pkg.version, server.version, 'package.json version must match server.json');
    assert.ok(server.description && server.description.length <= 100);
    assert.ok(server.repository?.url, 'server.json must include repository.url');
    assert.ok(Array.isArray(server.packages) && server.packages.length > 0);

    const npmPkg = server.packages[0];
    assert.equal(npmPkg.registryType, 'npm');
    assert.equal(npmPkg.identifier, pkg.name);
    assert.equal(npmPkg.version, pkg.version);
    assert.equal(npmPkg.runtimeHint, 'npx');
    assert.ok(
      Array.isArray(npmPkg.packageArguments) &&
        npmPkg.packageArguments.some(
          (/** @type {{ value?: string } | null | undefined} */ a) => a && a.value === 'start'
        ),
      'Expected packageArguments to include start'
    );

    assert.notEqual(pkg.private, true, 'package.json must not be private for npm publishing');
    assert.ok(Array.isArray(pkg.files), 'package.json must declare a files whitelist');
    for (const required of ['bin/', 'src/', 'server.json']) {
      assert.ok(pkg.files.includes(required), `package.json files must include ${required}`);
    }
  });
});
