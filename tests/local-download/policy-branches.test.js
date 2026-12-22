// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkMinFreeDisk,
  resolveAllowedDownloadDir,
  resolveAllowedDownloadFile,
  resolveAllowedDownloadRoots,
  sanitizeDownloadArgsForAudit,
  sanitizeUrlForAudit,
  validateCustomHeaders,
  validateDownloadFilename,
  validateDownloadUrl,
  validateMagnetUrl,
} from '../../src/local-download/policy.js';

const PUBLIC_LOOKUP = /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]);
const PRIVATE_LOOKUP = /** @type {any} */ (async () => [{ address: '127.0.0.1', family: 4 }]);
const EMPTY_LOOKUP = /** @type {any} */ (async () => []);
const FAIL_LOOKUP = /** @type {any} */ (
  async () => {
    throw new Error('ENOTFOUND');
  }
);

describe('local-download policy branch coverage', () => {
  it('covers validateMagnetUrl across valid v1/v2, whitespace, length, protocol, missing/invalid xt', () => {
    assert.equal(validateMagnetUrl('').ok, false);
    assert.equal(validateMagnetUrl('magnet:?xt=urn:btih:abc def').ok, false);
    assert.equal(validateMagnetUrl(`magnet:?xt=urn:btih:${'a'.repeat(8200)}`).ok, false);
    assert.equal(validateMagnetUrl('not a url').ok, false);
    assert.equal(validateMagnetUrl('https://example.com').ok, false);
    assert.equal(validateMagnetUrl('magnet:?dn=noxt').ok, false);
    assert.equal(validateMagnetUrl('magnet:?xt=urn:btih:short').ok, false);
    assert.equal(validateMagnetUrl('magnet:?xt=urn:btmh:short').ok, false);
    assert.equal(validateMagnetUrl('magnet:?xt=urn:sha1:1234').ok, false);

    assert.equal(validateMagnetUrl(`magnet:?xt=urn:btih:${'a'.repeat(40)}`).ok, true);
    assert.equal(validateMagnetUrl(`magnet:?xt=urn:btih:${'A'.repeat(32)}`).ok, true);
    assert.equal(validateMagnetUrl(`magnet:?xt=urn:btmh:1220${'b'.repeat(64)}`).ok, true);
  });

  it('covers validateDownloadUrl for magnet, ftp/ftps, disallowed protocols, redirects, and credentials', async () => {
    assert.equal((await validateDownloadUrl('bad url\n', {})).ok, false);
    assert.equal((await validateDownloadUrl('not-a-url', {})).ok, false);
    assert.equal((await validateDownloadUrl('https://user:pass@example.com/a', {})).ok, false);
    assert.equal(
      (await validateDownloadUrl(`magnet:?xt=urn:btih:${'a'.repeat(40)}`, { allowTorrents: false })).ok,
      false
    );
    assert.equal(
      (await validateDownloadUrl(`magnet:?xt=urn:btih:${'a'.repeat(40)}`, { allowTorrents: true })).ok,
      true
    );

    // FTP disabled, internal host, private IP, DNS failures, and public success
    assert.equal((await validateDownloadUrl('ftp://example.com/a.zip', { allowFtp: false })).ok, false);
    assert.equal((await validateDownloadUrl('ftp://localhost/a.zip', { allowFtp: true })).ok, false);
    assert.equal((await validateDownloadUrl('ftp://host.ts.net/a.zip', { allowFtp: true })).ok, false);
    assert.equal((await validateDownloadUrl('ftp://127.0.0.1/a.zip', { allowFtp: true })).ok, false);
    assert.equal(
      (await validateDownloadUrl('ftp://example.com/a.zip', { allowFtp: true }, { lookupFn: PRIVATE_LOOKUP })).ok,
      false
    );
    assert.equal(
      (await validateDownloadUrl('ftp://example.com/a.zip', { allowFtp: true }, { lookupFn: EMPTY_LOOKUP })).ok,
      false
    );
    assert.equal(
      (await validateDownloadUrl('ftp://example.com/a.zip', { allowFtp: true }, { lookupFn: FAIL_LOOKUP })).ok,
      false
    );
    assert.equal(
      (await validateDownloadUrl('ftps://example.com/a.zip', { allowFtp: true }, { lookupFn: PUBLIC_LOOKUP })).ok,
      true
    );

    // Unsupported protocol
    assert.equal((await validateDownloadUrl('file:///etc/passwd', { allowFtp: true, allowTorrents: true })).ok, false);

    // Redirect resolution branches
    const badProtoRedirect = await validateDownloadUrl(
      'https://example.com/file.zip',
      {},
      {
        lookupFn: PUBLIC_LOOKUP,
        resolveRedirects: true,
        probeFn: /** @type {any} */ (async () => ({ finalUrl: 'ftp://example.com/file.zip' })),
      }
    );
    assert.equal(badProtoRedirect.ok, false);

    const credRedirect = await validateDownloadUrl(
      'https://example.com/file.zip',
      {},
      {
        lookupFn: PUBLIC_LOOKUP,
        resolveRedirects: true,
        probeFn: /** @type {any} */ (async () => ({ finalUrl: 'https://u:p@example.com/file.zip' })),
      }
    );
    assert.equal(credRedirect.ok, false);

    const probeFail = await validateDownloadUrl(
      'https://example.com/file.zip',
      {},
      {
        lookupFn: PUBLIC_LOOKUP,
        resolveRedirects: true,
        probeFn: /** @type {any} */ (
          async () => {
            throw new Error('redirect failed');
          }
        ),
      }
    );
    assert.equal(probeFail.ok, false);

    const probeOk = await validateDownloadUrl(
      'https://example.com/file.zip',
      {},
      {
        lookupFn: PUBLIC_LOOKUP,
        resolveRedirects: true,
        probeFn: /** @type {any} */ (async () => ({ finalUrl: 'https://cdn.example.com/file.zip', status: 200 })),
      }
    );
    assert.equal(probeOk.ok, true);
  });

  it('covers validateCustomHeaders, validateDownloadFilename, checkMinFreeDisk, and audit sanitization', async () => {
    assert.equal((await validateCustomHeaders({}, {})).ok, true);
    assert.equal(
      (await validateCustomHeaders({ referer: 'https://example.com' }, { allowCustomHeaders: false })).ok,
      false
    );
    assert.equal(
      (await validateCustomHeaders({ referer: 'https://example.com\r\nX: 1' }, { allowCustomHeaders: true })).ok,
      false
    );
    assert.equal(
      (
        await validateCustomHeaders(
          { referer: 'http://127.0.0.1/bad' },
          { allowCustomHeaders: true },
          { lookupFn: PUBLIC_LOOKUP }
        )
      ).ok,
      false
    );
    assert.equal((await validateCustomHeaders({ user_agent: 'bad\nua' }, { allowCustomHeaders: true })).ok, false);
    assert.equal(
      (await validateCustomHeaders({ user_agent: 'a'.repeat(513) }, { allowCustomHeaders: true })).ok,
      false
    );
    assert.equal(
      (
        await validateCustomHeaders(
          { referer: 'https://example.com/ref', user_agent: 'CustomUA/1.0' },
          { allowCustomHeaders: true },
          { lookupFn: PUBLIC_LOOKUP }
        )
      ).ok,
      true
    );

    // Filename checks
    assert.equal(validateDownloadFilename(undefined).ok, true);
    assert.equal(validateDownloadFilename('bad\x00name.txt').ok, false);
    assert.equal(validateDownloadFilename('a/b.txt').ok, false);
    assert.equal(validateDownloadFilename('..').ok, false);
    assert.equal(validateDownloadFilename('.hidden').ok, false);
    assert.equal(validateDownloadFilename('foo:bar.txt').ok, false);
    assert.equal(validateDownloadFilename('CON.txt').ok, false);
    assert.equal(validateDownloadFilename('a'.repeat(201)).ok, false);
    assert.equal(validateDownloadFilename('report_2026.pdf').ok, true);

    // Free disk floor
    assert.equal(checkMinFreeDisk(100, { minFreeDiskBytes: 0 }).ok, true);
    assert.equal(checkMinFreeDisk(100, { minFreeDiskBytes: 1024 * 1024 * 10 }).ok, false);
    assert.equal(checkMinFreeDisk(1024 * 1024 * 50, { minFreeDiskBytes: 1024 * 1024 * 10 }).ok, true);

    // URL audit redaction
    assert.equal(sanitizeUrlForAudit(''), '');
    assert.equal(sanitizeUrlForAudit('magnet:?xt=urn:btih:123&tr=secret'), 'magnet:?xt=urn:btih:123&[REDACTED_PARAMS]');
    assert.equal(sanitizeUrlForAudit('magnet:?dn=only'), 'magnet:?[REDACTED_PARAMS]');
    assert.match(
      sanitizeUrlForAudit('https://user:pass@example.com/p?tok=1#sec'),
      /\[REDACTED_QUERY\]#\[REDACTED_HASH\]/
    );
    assert.match(sanitizeUrlForAudit('https://example.com/p#sec'), /#\[REDACTED_HASH\]/);
    assert.match(sanitizeUrlForAudit('not a valid url?tok=1#h'), /\?\[REDACTED_QUERY\]#\[REDACTED_HASH\]/);
    assert.match(sanitizeUrlForAudit('not a valid url#onlyhash'), /#\[REDACTED_HASH\]/);

    // sanitizeDownloadArgsForAudit
    assert.deepEqual(sanitizeDownloadArgsForAudit({ url: 'https://a.com?x=1' }, { redactUrlsInAudit: false }), {
      url: 'https://a.com?x=1',
    });
    const cleaned = /** @type {any} */ (
      sanitizeDownloadArgsForAudit({
        url: 'https://a.com/f?secret=1',
        urls: ['https://b.com/g?k=2', { url: 'https://c.com/h?k=3' }],
        task: 'Download https://d.com/x?tok=9 now',
        nested: { referer: 'https://e.com/?r=1' },
      })
    );
    assert.match(cleaned.url, /\[REDACTED_QUERY\]/);
    assert.match(cleaned.urls[0], /\[REDACTED_QUERY\]/);
    assert.match(cleaned.task, /\[REDACTED_QUERY\]/);
    assert.match(cleaned.nested.referer, /\[REDACTED_QUERY\]/);
  });

  it('covers resolveAllowedDownloadRoots, resolveAllowedDownloadDir, and resolveAllowedDownloadFile', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-dlpol-')));
    try {
      const subDir = path.join(tmpDir, 'downloads');
      const filePath = path.join(tmpDir, 'sample.zip');
      await writeFile(filePath, 'zip-bytes', 'utf8');

      const settings = {
        defaultDownloadDir: tmpDir,
        allowedDownloadDirs: [tmpDir],
      };

      const roots = resolveAllowedDownloadRoots(settings);
      assert.equal(roots.defaultDir, tmpDir);
      assert.equal(roots.roots.length, 1);

      assert.equal(resolveAllowedDownloadDir('', settings).ok, true);
      assert.equal(resolveAllowedDownloadDir('sub\x00dir', settings).ok, false);
      assert.equal(resolveAllowedDownloadDir('\\\\server\\share', settings).ok, false);
      assert.equal(resolveAllowedDownloadDir('sub', settings).ok, true);
      assert.equal(resolveAllowedDownloadDir(subDir, settings).ok, true);
      assert.equal(resolveAllowedDownloadDir('/etc', settings).ok, false);

      // File checks: empty, UNC, missing, directory, valid file, outside root, symlink
      assert.equal(resolveAllowedDownloadFile('', settings).ok, false);
      assert.equal(resolveAllowedDownloadFile('//server/share/a', settings).ok, false);
      assert.equal(resolveAllowedDownloadFile(path.join(tmpDir, 'nope.zip'), settings).ok, false);
      assert.equal(resolveAllowedDownloadFile(tmpDir, settings).ok, false);
      assert.equal(resolveAllowedDownloadFile(filePath, settings).ok, true);

      if (process.platform !== 'win32') {
        const linkPath = path.join(tmpDir, 'link.zip');
        await symlink(filePath, linkPath);
        assert.equal(resolveAllowedDownloadFile(linkPath, settings).ok, false);
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
