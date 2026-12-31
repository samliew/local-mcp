// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  detectArchiveFormat,
  extractArchiveSafely,
  extractZipToStaging,
  listArchiveEntries,
  parseTarVerboseLine,
  validateArchiveEntryPath,
} from '../../src/shared/archive-utils.js';
import { checkSecretGuard } from '../../src/shared/secret-guard.js';
import { createTempDir } from '../helpers/test-utils.js';

const execFileAsync = promisify(execFile);

/**
 * Builds a minimal valid (or intentionally perturbed) ZIP archive buffer in memory.
 *
 * @param {Array<{
 *   name: string,
 *   data?: Buffer | string,
 *   compress?: boolean,
 *   method?: number,
 *   flags?: number,
 *   unixMode?: number,
 *   crc32?: number,
 *   uncompressedSize?: number,
 *   compressedSize?: number,
 *   lfhSig?: number,
 *   cdSig?: number,
 *   eocdCount?: number,
 * }>} entries
 */
function buildZip(entries) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '', 'utf8');
    const useDeflate = e.compress === true && raw.length > 0;
    const payload = useDeflate ? zlib.deflateRawSync(raw) : raw;
    const method = e.method ?? (useDeflate ? 8 : 0);
    const flags = e.flags ?? 0;
    const crc = (e.crc32 ?? zlib.crc32(raw)) >>> 0;
    const uncompSize = e.uncompressedSize ?? raw.length;
    const compSize = e.compressedSize ?? payload.length;
    const externalAttrs = ((e.unixMode ?? 0o100644) & 0xffff) << 16;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(e.lfhSig ?? 0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compSize, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localOffset = offset;
    localParts.push(lfh, nameBuf, payload);
    offset += lfh.length + nameBuf.length + payload.length;

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(e.cdSig ?? 0x02014b50, 0);
    cd.writeUInt16LE(20 | (3 << 8), 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compSize, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(externalAttrs >>> 0, 38);
    cd.writeUInt32LE(localOffset, 42);

    cdParts.push(cd, nameBuf);
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  const eocdCount = entries[0]?.eocdCount ?? entries.length;
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(eocdCount, 8);
  eocd.writeUInt16LE(eocdCount, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('archive-utils', () => {
  it('detects supported archive formats', () => {
    assert.equal(detectArchiveFormat('bundle.zip'), 'zip');
    assert.equal(detectArchiveFormat('BUNDLE.ZIP '), 'zip');
    assert.equal(detectArchiveFormat('archive.tar.gz'), 'tar.gz');
    assert.equal(detectArchiveFormat('archive.tgz'), 'tar.gz');
    assert.equal(detectArchiveFormat('archive.tar'), 'tar');
    assert.equal(detectArchiveFormat('archive.rar'), null);
    assert.equal(detectArchiveFormat(''), null);
  });

  it('validates entry paths against traversal, absolute paths, ADS, trailing dots/spaces, and Windows reserved names', () => {
    assert.deepEqual(validateArchiveEntryPath('./dir/file.txt'), { safe: true, normalized: 'dir/file.txt' });
    assert.deepEqual(validateArchiveEntryPath('./'), { safe: true, normalized: '' });
    assert.deepEqual(validateArchiveEntryPath('///'), {
      safe: false,
      normalized: '///',
      reason: 'Absolute archive entry path "///" is blocked.',
    });
    assert.equal(validateArchiveEntryPath('').safe, false);
    assert.equal(validateArchiveEntryPath('bad\x00name.txt').safe, false);
    assert.equal(validateArchiveEntryPath('a'.repeat(1025)).safe, false);
    assert.equal(validateArchiveEntryPath('/etc/passwd').safe, false);
    assert.equal(validateArchiveEntryPath('\\windows\\system32').safe, false);
    assert.equal(validateArchiveEntryPath('C:\\temp\\a.txt').safe, false);
    assert.equal(validateArchiveEntryPath('//server/share/a.txt').safe, false);
    assert.equal(validateArchiveEntryPath('../escape.txt').safe, false);
    assert.equal(validateArchiveEntryPath('a/./b.txt').safe, false);
    assert.equal(validateArchiveEntryPath('a/b:stream.txt').safe, false);
    assert.equal(validateArchiveEntryPath('dir/file.').safe, false);
    assert.equal(validateArchiveEntryPath('dir/file ').safe, false);
    assert.equal(validateArchiveEntryPath('dir/CON.txt').safe, false);
    assert.equal(validateArchiveEntryPath('NUL').safe, false);
  });

  it('parses GNU, BSD, symlink, hardlink, device, and malformed verbose tar lines', () => {
    assert.equal(parseTarVerboseLine('   '), null);
    assert.deepEqual(parseTarVerboseLine('-rw-r--r-- root/root 123 2026-12-15 06:00 dir/file.txt'), {
      type: 'file',
      size: 123,
      rawPath: 'dir/file.txt',
    });
    assert.deepEqual(parseTarVerboseLine('drwxr-xr-x 0 user group 0 Dec 15 06:00 sub/'), {
      type: 'directory',
      size: 0,
      rawPath: 'sub/',
    });
    assert.deepEqual(parseTarVerboseLine('lrwxrwxrwx root/root 0 2026-12-15 06:00 link -> /etc/passwd'), {
      type: 'symlink',
      size: 0,
      rawPath: 'link',
    });
    assert.deepEqual(parseTarVerboseLine('hrw-r--r-- root/root 0 2026-12-15 06:00 hard link to target'), {
      type: 'hardlink',
      size: 0,
      rawPath: 'hard',
    });
    const dev = parseTarVerboseLine('crw-rw-rw- root/root 1, 3 2026-12-15 06:00 dev/null');
    assert.equal(dev?.type, 'special');
    assert.equal(dev?.rawPath, 'dev/null');

    assert.ok(parseTarVerboseLine('?rw-r--r-- root/root 0 2026-12-15 06:00 weird')?.parseError);
    assert.ok(parseTarVerboseLine('-rw-r--r-- unparseable line')?.parseError);
  });

  it('extracts valid ZIP archives (stored, deflated, empty, nested dirs, exec bit) and merges safely', async (t) => {
    const tmp = await createTempDir('archive-zip-', t);
    const zipPath = path.join(tmp, 'sample.zip');
    const destDir = path.join(tmp, 'out');
    await mkdir(destDir, { recursive: true });
    await writeFile(path.join(destDir, 'keep.txt'), 'keep me');

    const zipBuf = buildZip([
      { name: './', unixMode: 0o040755 },
      { name: 'nested/', unixMode: 0o040755 },
      { name: 'nested/hello.txt', data: 'hello world', compress: false },
      { name: 'nested/deflated.txt', data: 'compressed payload '.repeat(20), compress: true },
      { name: 'empty.txt', data: '' },
      { name: 'run.sh', data: '#!/bin/sh\necho ok\n', unixMode: 0o100755 },
    ]);
    await writeFile(zipPath, zipBuf);

    const inspected = await listArchiveEntries(zipPath);
    assert.equal(inspected.format, 'zip');
    assert.equal(inspected.entryCount, 5);
    assert.equal(inspected.unsafeEntries.length, 0);

    const res = await extractArchiveSafely(zipPath, destDir, {
      useWorker: false,
      validateEntry: (entry) => checkSecretGuard(entry.path),
    });
    assert.equal(res.format, 'zip');
    assert.equal(res.files.length, 4);
    assert.equal(await readFile(path.join(destDir, 'keep.txt'), 'utf8'), 'keep me');
    assert.equal(await readFile(path.join(destDir, 'nested/hello.txt'), 'utf8'), 'hello world');
    assert.equal(await readFile(path.join(destDir, 'empty.txt'), 'utf8'), '');
    if (process.platform !== 'win32') {
      const st = await stat(path.join(destDir, 'run.sh'));
      assert.equal(Boolean(st.mode & 0o100), true);
    }
  });

  it('rejects ZIP entries failing validateEntry before touching destination directory', async (t) => {
    const tmp = await createTempDir('archive-secret-', t);
    const zipPath = path.join(tmp, 'secret.zip');
    const destDir = path.join(tmp, 'out');
    await writeFile(
      zipPath,
      buildZip([
        { name: 'safe.txt', data: 'ok' },
        { name: 'app/.env', data: 'SECRET=1' },
      ])
    );

    await assert.rejects(
      () =>
        extractArchiveSafely(zipPath, destDir, {
          useWorker: false,
          validateEntry: (entry) => checkSecretGuard(entry.path),
        }),
      /Archive rejected before extraction:.*environment file/i
    );
    await assert.rejects(() => stat(destDir));
  });

  it('rejects zip-slip, symlinks, special nodes, encrypted entries, unsupported methods, and size/entry limits', async (t) => {
    const tmp = await createTempDir('archive-reject-', t);
    const destDir = path.join(tmp, 'out');

    const cases = [
      { name: 'traversal.zip', entries: [{ name: '../evil.txt', data: 'x' }], re: /traversal/i },
      { name: 'symlink.zip', entries: [{ name: 'link', data: '/etc/passwd', unixMode: 0o120777 }], re: /Symlink/i },
      { name: 'special.zip', entries: [{ name: 'fifo', data: '', unixMode: 0o010644 }], re: /Special file/i },
      { name: 'encrypted.zip', entries: [{ name: 'enc.txt', data: 'x', flags: 1 }], re: /Encrypted/i },
      { name: 'method.zip', entries: [{ name: 'bz.txt', data: 'x', method: 12 }], re: /compression method/i },
    ];
    for (const c of cases) {
      const p = path.join(tmp, c.name);
      await writeFile(p, buildZip(c.entries));
      await assert.rejects(() => extractArchiveSafely(p, destDir, { useWorker: false }), c.re);
    }

    const manyZip = path.join(tmp, 'many.zip');
    await writeFile(
      manyZip,
      buildZip([
        { name: '1.txt', data: 'a' },
        { name: '2.txt', data: 'b' },
      ])
    );
    await assert.rejects(() => extractArchiveSafely(manyZip, destDir, { useWorker: false, maxEntries: 1 }), /entries/i);
    await assert.rejects(() => extractArchiveSafely(manyZip, destDir, { useWorker: false, maxTotalBytes: 1 }), /byte/i);
  });

  it('rejects malformed ZIP archives and integrity mismatches', async (t) => {
    const tmp = await createTempDir('archive-malformed-', t);
    const destDir = path.join(tmp, 'out');
    await mkdir(destDir, { recursive: true });

    await assert.rejects(() => listArchiveEntries(path.join(tmp, 'file.rar')), /Unsupported archive format/i);

    const tiny = path.join(tmp, 'tiny.zip');
    await writeFile(tiny, Buffer.from('not a zip'));
    await assert.rejects(() => listArchiveEntries(tiny), /22-byte EOCD/i);

    const noEocd = path.join(tmp, 'no-eocd.zip');
    await writeFile(noEocd, Buffer.alloc(64, 0));
    await assert.rejects(() => listArchiveEntries(noEocd), /End of Central Directory/i);

    const badCd = path.join(tmp, 'bad-cd.zip');
    await writeFile(badCd, buildZip([{ name: 'a.txt', data: 'ok', cdSig: 0xdeadbeef }]));
    await assert.rejects(() => listArchiveEntries(badCd), /bad Central Directory/i);

    const badCount = path.join(tmp, 'bad-count.zip');
    await writeFile(badCount, buildZip([{ name: 'a.txt', data: 'ok', eocdCount: 3 }]));
    await assert.rejects(() => listArchiveEntries(badCount), /EOCD declared 3 entries/i);

    const badLfh = path.join(tmp, 'bad-lfh.zip');
    await writeFile(badLfh, buildZip([{ name: 'a.txt', data: 'ok', lfhSig: 0xdeadbeef }]));
    await assert.rejects(() => extractZipToStaging(badLfh, destDir, 1024), /local header signature/i);

    const badCrc = path.join(tmp, 'bad-crc.zip');
    await writeFile(badCrc, buildZip([{ name: 'a.txt', data: 'ok', crc32: 0x12345678 }]));
    await assert.rejects(() => extractZipToStaging(badCrc, destDir, 1024), /CRC-32 mismatch/i);

    const badSize = path.join(tmp, 'bad-size.zip');
    await writeFile(badSize, buildZip([{ name: 'a.txt', data: 'hello', uncompressedSize: 99 }]));
    await assert.rejects(() => extractZipToStaging(badSize, destDir, 1024), /size mismatch/i);

    const bomb = path.join(tmp, 'bomb.zip');
    await writeFile(bomb, buildZip([{ name: 'a.txt', data: 'hello world', uncompressedSize: 2 }]));
    await assert.rejects(() => extractZipToStaging(bomb, destDir, 1024), /ZIP bomb/i);
  });

  it('inspects and extracts real .tar and .tar.gz archives and rejects unsafe tar entries', async (t) => {
    const tmp = await createTempDir('archive-tar-', t);
    const srcDir = path.join(tmp, 'src');
    await mkdir(path.join(srcDir, 'sub'), { recursive: true });
    await writeFile(path.join(srcDir, 'sub/doc.txt'), 'tar content');

    const tarPath = path.join(tmp, 'sample.tar');
    const tgzPath = path.join(tmp, 'sample.tar.gz');
    await execFileAsync('tar', ['-cf', tarPath, '-C', srcDir, 'sub/doc.txt']);
    await execFileAsync('tar', ['-czf', tgzPath, '-C', srcDir, 'sub/doc.txt']);

    const tarDest = path.join(tmp, 'out-tar');
    const tgzDest = path.join(tmp, 'out-tgz');

    const tarRes = await extractArchiveSafely(tarPath, tarDest);
    assert.equal(tarRes.format, 'tar');
    assert.equal(await readFile(path.join(tarDest, 'sub/doc.txt'), 'utf8'), 'tar content');

    const tgzRes = await extractArchiveSafely(tgzPath, tgzDest);
    assert.equal(tgzRes.format, 'tar.gz');
    assert.equal(await readFile(path.join(tgzDest, 'sub/doc.txt'), 'utf8'), 'tar content');

    // Aborted signal cancels tar.gz extraction cleanly
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => extractArchiveSafely(tgzPath, path.join(tmp, 'out-abort'), { signal: ac.signal }),
      /abort/i
    );

    // Mocked tar listing with symlink entry is rejected pre-extraction
    await assert.rejects(
      () =>
        extractArchiveSafely(tarPath, path.join(tmp, 'out-sym'), {
          execFileFn: async () => ({
            stdout: 'lrwxrwxrwx root/root 0 2026-12-15 06:00 evil -> /etc/passwd\n',
            stderr: '',
          }),
        }),
      /Non-regular archive entry/i
    );
  });
});
