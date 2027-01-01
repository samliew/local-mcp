// @ts-check
import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { createArchiveTools } from '../../src/local-folder/tools/archive-tools.js';
import { createTempDir } from '../helpers/test-utils.js';
import { buildTestZip } from '../helpers/zip.js';

/**
 * Builds a minimal tool context backed by a real MountManager in an isolated temp dir.
 *
 * @param {string} rootDir
 * @param {{ readOnly?: boolean, secretGuardEnabled?: boolean }} [secOverrides]
 */
function makeArchiveContext(rootDir, secOverrides = {}) {
  const mounts = new MountManager([
    { name: 'ws', rootPath: rootDir, readOnly: Boolean(secOverrides.readOnly), addedAt: '2026-01-01T00:00:00.000Z' },
  ]);
  return {
    mounts,
    getSecurity: () => ({
      readOnly: Boolean(secOverrides.readOnly),
      secretGuardEnabled: secOverrides.secretGuardEnabled !== false,
      shellEnabled: false,
      requireWriteApproval: false,
    }),
    requestApproval: async () => ({ approved: true }),
    signal: undefined,
  };
}

describe('local-folder archive-tools', () => {
  const tools = new Map(createArchiveTools().map((tool) => [tool.name, tool]));
  const archiveCreate = /** @type {any} */ (tools.get('archive_create'));
  const archiveList = /** @type {any} */ (tools.get('archive_list'));
  const archiveExtract = /** @type {any} */ (tools.get('archive_extract'));

  it('creates a zip archive while skipping Secret Guard files and extracts it safely', async (t) => {
    const dir = await createTempDir('lmcp-archive-tools-', t);
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'src', 'hello.txt'), 'hello archive\n', 'utf8');
    await writeFile(path.join(dir, 'src', '.env'), 'SECRET=topsecret\n', 'utf8');

    const ctx = makeArchiveContext(dir);
    const created = await archiveCreate.handler(
      { mount: 'ws', paths: ['src'], output_path: 'out/bundle.zip', format: 'zip' },
      ctx
    );
    assert.equal(created.ok, true);
    assert.equal(created.format, 'zip');
    assert.equal(created.fileCount, 1);
    assert.deepEqual(created.skippedSecrets, ['src/.env']);

    const listed = await archiveList.handler({ mount: 'ws', archive_path: 'out/bundle.zip' }, ctx);
    assert.equal(listed.ok, true);
    assert.equal(listed.entryCount, 1);
    assert.equal(listed.unsafeEntries.length, 0);
    assert.equal(listed.entries[0].path, 'src/hello.txt');

    const extracted = await archiveExtract.handler(
      { mount: 'ws', archive_path: 'out/bundle.zip', output_dir: 'extracted' },
      ctx
    );
    assert.equal(extracted.ok, true);
    assert.equal(extracted.entryCount, 1);
    const content = await readFile(path.join(dir, 'extracted', 'src', 'hello.txt'), 'utf8');
    assert.equal(content, 'hello archive\n');
  });

  it('blocks archive_create and archive_extract in read-only mode or on Secret Guard output paths', async (t) => {
    const dir = await createTempDir('lmcp-archive-ro-', t);
    await writeFile(path.join(dir, 'a.txt'), 'ok', 'utf8');

    const roCtx = makeArchiveContext(dir, { readOnly: true });
    await assert.rejects(
      () => archiveCreate.handler({ mount: 'ws', paths: ['a.txt'], output_path: 'a.zip' }, roCtx),
      /Read-Only Mode/
    );
    await assert.rejects(
      () => archiveExtract.handler({ mount: 'ws', archive_path: 'a.zip', output_dir: 'out' }, roCtx),
      /Read-Only Mode/
    );

    const rwCtx = makeArchiveContext(dir);
    await assert.rejects(
      () => archiveCreate.handler({ mount: 'ws', paths: ['a.txt'], output_path: '.env' }, rwCtx),
      /Secret Guard blocked/
    );
  });

  it('rejects Zip-Slip traversal, symlink entries, Secret Guard entries, and byte-cap bombs on extract', async (t) => {
    const dir = await createTempDir('lmcp-archive-sec-', t);
    const ctx = makeArchiveContext(dir);

    // 1. Zip-Slip path traversal
    const slipZip = buildTestZip([{ name: '../escape.txt', data: 'evil' }]);
    await writeFile(path.join(dir, 'slip.zip'), slipZip);
    const slipList = await archiveList.handler({ mount: 'ws', archive_path: 'slip.zip' }, ctx);
    assert.ok(slipList.unsafeEntries.length >= 1);
    await assert.rejects(
      () => archiveExtract.handler({ mount: 'ws', archive_path: 'slip.zip', output_dir: 'out-slip' }, ctx),
      /unsafe|traversal|escapes|\.\./i
    );

    // 2. Unix symlink entry inside zip
    const symZip = buildTestZip([{ name: 'link.txt', data: '/etc/passwd', unixMode: 0o120777 }]);
    await writeFile(path.join(dir, 'sym.zip'), symZip);
    await assert.rejects(
      () => archiveExtract.handler({ mount: 'ws', archive_path: 'sym.zip', output_dir: 'out-sym' }, ctx),
      /symlink/i
    );

    // 3. Secret Guard entry (.env) inside zip
    const envZip = buildTestZip([{ name: '.env', data: 'API_KEY=123' }]);
    await writeFile(path.join(dir, 'env.zip'), envZip);
    const envList = await archiveList.handler({ mount: 'ws', archive_path: 'env.zip' }, ctx);
    assert.ok(envList.unsafeEntries.some((/** @type {any} */ u) => u.path === '.env'));
    await assert.rejects(
      () => archiveExtract.handler({ mount: 'ws', archive_path: 'env.zip', output_dir: 'out-env' }, ctx),
      /Secret Guard/
    );

    // 4. Decompression byte-cap enforcement
    const bigZip = buildTestZip([{ name: 'big.txt', data: 'X'.repeat(4096), compress: true }]);
    await writeFile(path.join(dir, 'big.zip'), bigZip);
    await assert.rejects(
      () =>
        archiveExtract.handler(
          { mount: 'ws', archive_path: 'big.zip', output_dir: 'out-big', max_total_bytes: 1024 },
          ctx
        ),
      /limit|exceeds|size|bytes/i
    );
  });

  it('rejects trailing symlink as archive_list source', { skip: process.platform === 'win32' }, async (t) => {
    const dir = await createTempDir('lmcp-archive-symlink-', t);
    const realZip = path.join(dir, 'real.zip');
    const linkZip = path.join(dir, 'link.zip');
    await writeFile(realZip, buildTestZip([{ name: 'ok.txt', data: 'ok' }]));
    await symlink(realZip, linkZip);

    const ctx = makeArchiveContext(dir);
    await assert.rejects(() => archiveList.handler({ mount: 'ws', archive_path: 'link.zip' }, ctx), /symlink/i);
  });

  it('blocks archive_create on read-only mounts and symlink output targets', async (t) => {
    const dir = await createTempDir('lmcp-archive-ro-', t);
    await writeFile(path.join(dir, 'hello.txt'), 'hello', 'utf8');

    const baseCtx = makeArchiveContext(dir);
    const roCtx = {
      ...baseCtx,
      mounts: {
        resolvePath: async (/** @type {any} */ opts) => {
          const r = await baseCtx.mounts.resolvePath(opts);
          return { ...r, mount: { ...r.mount, readOnly: true } };
        },
      },
    };
    await assert.rejects(
      () => archiveCreate.handler({ mount: 'ws', paths: ['hello.txt'], output_path: 'out.zip' }, roCtx),
      /read-only/i
    );

    if (process.platform !== 'win32') {
      const outside = path.join(dir, 'outside-target.zip');
      const linkOut = path.join(dir, 'out-link.zip');
      await writeFile(outside, 'keep', 'utf8');
      await symlink(outside, linkOut);
      await assert.rejects(
        () => archiveCreate.handler({ mount: 'ws', paths: ['hello.txt'], output_path: 'out-link.zip' }, baseCtx),
        /symlink|symbolic link/i
      );
    }
  });
});
