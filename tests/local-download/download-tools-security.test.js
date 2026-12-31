// @ts-check
import assert from 'node:assert/strict';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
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
import { DEFAULT_DOWNLOAD_SETTINGS } from '../../src/shared/settings-store.js';
import {
  extractArchiveSafely,
  listArchiveEntries,
  parseTarVerboseLine,
  validateArchiveEntryPath,
} from '../../src/local-download/archive.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('Local Download Phase 3: policy.js guardrails', () => {
  it('blocks SSRF URLs, 302 redirects to loopback/metadata, private FTP hosts, embedded credentials, and disallowed protocols', async () => {
    const base = { ...DEFAULT_DOWNLOAD_SETTINGS };
    const publicLookup = /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]);
    const privateLookup = /** @type {any} */ (async () => [{ address: '10.0.0.42', family: 4 }]);

    const loopbackTarget = ['http', '://', '127.0.0.1', ':8080/secret.zip'].join('');
    const metadataTarget = ['http', '://', '169.254.', '169.254/latest/meta-data/'].join('');

    // 1. Direct loopback & metadata blocked
    const rLoop = await validateDownloadUrl(loopbackTarget, base, { lookupFn: publicLookup });
    assert.equal(rLoop.ok, false);
    const rMeta = await validateDownloadUrl(metadataTarget, base, { lookupFn: publicLookup });
    assert.equal(rMeta.ok, false);

    // 2. DNS rebinding to RFC1918 blocked
    const rDns = await validateDownloadUrl('https://evil.downloads.test/payload.bin', base, {
      lookupFn: privateLookup,
    });
    assert.equal(rDns.ok, false);

    // 3. 302 redirect to loopback blocked during redirect pre-resolution
    const rRedirect = await validateDownloadUrl('https://cdn.downloads.test/redirect', base, {
      lookupFn: publicLookup,
      resolveRedirects: true,
      probeFn: async () => ({
        finalUrl: loopbackTarget,
        status: 200,
        contentType: 'application/json',
        contentDisposition: null,
        contentLength: 100,
        acceptRanges: 'bytes',
        etag: null,
        lastModified: null,
      }),
    });
    assert.equal(rRedirect.ok, false);

    // 4. Embedded URL credentials blocked
    const rCreds = await validateDownloadUrl('https://user:pass@cdn.downloads.test/file.zip', base, {
      lookupFn: publicLookup,
    });
    assert.equal(rCreds.ok, false);

    // 5. file:// blocked, ftp:// gated by allowFtp + private IP check, magnet: gated by allowTorrents
    assert.equal((await validateDownloadUrl('file:///etc/passwd', base)).ok, false);
    assert.equal((await validateDownloadUrl('ftp://ftp.downloads.test/pub/iso.img', base)).ok, false);
    const privateFtp = ['ftp', '://', '192.168.', '1.5/pub/iso.img'].join('');
    assert.equal(
      (await validateDownloadUrl(privateFtp, { ...base, allowFtp: true }, { lookupFn: publicLookup })).ok,
      false
    );
    assert.equal(
      (
        await validateDownloadUrl(
          'ftp://ftp.downloads.test/pub/iso.img',
          { ...base, allowFtp: true },
          { lookupFn: publicLookup }
        )
      ).ok,
      true
    );

    const validMagnet = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Test';
    assert.equal((await validateDownloadUrl(validMagnet, base)).ok, false);
    assert.equal((await validateDownloadUrl(validMagnet, { ...base, allowTorrents: true })).ok, true);
  });

  it('enforces directory confinement, symlink escape checks, filename rules, disk floor, and audit URL redaction', async () => {
    const tmpRoot = await createTempDir('lmcp-dl-policy-');
    const dlDir = path.join(tmpRoot, 'Downloads');
    const outsideDir = path.join(tmpRoot, 'Outside');
    await mkdir(dlDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    try {
      const settings = { ...DEFAULT_DOWNLOAD_SETTINGS, defaultDownloadDir: dlDir };

      // Valid subdir inside defaultDownloadDir
      const okSub = resolveAllowedDownloadDir(path.join(dlDir, 'SubFolder'), settings, { homeDir: tmpRoot });
      assert.equal(okSub.ok, true);

      // Traversal outside allowed roots blocked
      const esc = resolveAllowedDownloadDir(path.join(dlDir, '..', 'Outside'), settings, { homeDir: tmpRoot });
      assert.equal(esc.ok, false);

      // Symlink escape inside dlDir pointing to outsideDir blocked (skip on non-elevated Windows if EPERM)
      let symlinkCreated = false;
      const linkPath = path.join(dlDir, 'escape-link');
      try {
        await symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkCreated = true;
      } catch {
        // Ignore if OS blocks symlink creation without privileges.
      }
      if (symlinkCreated) {
        const symRes = resolveAllowedDownloadDir(path.join(linkPath, 'nested'), settings, { homeDir: tmpRoot });
        assert.equal(symRes.ok, false);
      }

      // Filename validation
      assert.equal(validateDownloadFilename('report-2026.pdf').ok, true);
      assert.equal(validateDownloadFilename('../evil.exe').ok, false);
      assert.equal(validateDownloadFilename('sub/file.zip').ok, false);
      assert.equal(validateDownloadFilename('CON.txt').ok, false);

      // Custom header CRLF & allowCustomHeaders validation
      assert.equal((await validateCustomHeaders({ referer: 'https://ref.test/' }, settings)).ok, false);
      assert.equal(
        (
          await validateCustomHeaders(
            { referer: 'https://ref.test/\r\nX-Bad: 1' },
            { ...settings, allowCustomHeaders: true }
          )
        ).ok,
        false
      );

      // Free disk floor
      assert.equal(checkMinFreeDisk(500 * 1024 * 1024, settings).ok, false);
      assert.equal(checkMinFreeDisk(2 * 1024 * 1024 * 1024, settings).ok, true);

      // Pre-signed URL query stripping
      const signed = ['https://cdn.downloads.test/archive.zip', 'X-Amz-Signature=secret123&token=abc'].join('?');
      assert.equal(sanitizeUrlForAudit(signed), 'https://cdn.downloads.test/archive.zip?[REDACTED_QUERY]');
      const sanitizedArgs = /** @type {Record<string, unknown>} */ (
        sanitizeDownloadArgsForAudit(
          {
            url: signed,
            urls: [signed],
            target: signed,
            uri: signed,
            link: signed,
            dir: dlDir,
            nested: { a: { b: { c: { d: { e: { secret: signed } } } } } },
          },
          settings
        )
      );
      assert.equal(sanitizedArgs.url, 'https://cdn.downloads.test/archive.zip?[REDACTED_QUERY]');
      assert.equal(sanitizedArgs.target, 'https://cdn.downloads.test/archive.zip?[REDACTED_QUERY]');
      assert.equal(sanitizedArgs.uri, 'https://cdn.downloads.test/archive.zip?[REDACTED_QUERY]');
      assert.equal(sanitizedArgs.link, 'https://cdn.downloads.test/archive.zip?[REDACTED_QUERY]');
      assert.deepEqual(sanitizedArgs.urls, ['https://cdn.downloads.test/archive.zip?[REDACTED_QUERY]']);
      assert.equal(
        /** @type {any} */ (sanitizedArgs).nested.a.b.c.d.e,
        '[TRUNCATED]',
        'values beyond depth 5 must return [TRUNCATED]'
      );
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Local Download: policy containment & fail-closed checks', () => {
  it('fails closed on transient redirect probe errors, redirect creds, 0 free bytes, control chars, and hash/task redaction', async () => {
    const publicLookup = /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]);
    const settings = { ...DEFAULT_DOWNLOAD_SETTINGS, minFreeDiskBytes: 1024 * 1024 };

    const timeoutProbeRes = await validateDownloadUrl('https://example.com/file.bin', settings, {
      lookupFn: publicLookup,
      resolveRedirects: true,
      probeFn: async () => {
        throw new Error('Request timed out after 15000ms');
      },
    });
    assert.equal(timeoutProbeRes.ok, false);

    const credRedirectRes = await validateDownloadUrl('https://example.com/start', settings, {
      lookupFn: publicLookup,
      resolveRedirects: true,
      probeFn: /** @type {any} */ (
        async () => ({
          finalUrl: 'https://user:secret@example.com/final.bin',
          status: 200,
          headers: {},
          redirectCount: 1,
        })
      ),
    });
    assert.equal(credRedirectRes.ok, false);

    assert.equal(checkMinFreeDisk(0, settings).ok, false);
    assert.equal(validateDownloadFilename('bad\x1bname.bin').ok, false);

    const redactedHash = sanitizeUrlForAudit('https://example.com/cb?code=1#access_token=xyz');
    assert.equal(redactedHash.includes('xyz'), false);
    assert.equal(redactedHash.includes('[REDACTED_HASH]'), true);

    const sanitizedTask = /** @type {Record<string, unknown>} */ (
      sanitizeDownloadArgsForAudit(
        { task: 'Download https://cdn.example.com/a.zip?X-Amz-Signature=deadbeef' },
        settings
      )
    );
    assert.equal(String(sanitizedTask.task).includes('deadbeef'), false);
    assert.equal(String(sanitizedTask.task).includes('[REDACTED_QUERY]'), true);

    const malformedRedacted = sanitizeUrlForAudit('http://alice:s3cret@bad host/path?tok=1#frag');
    assert.equal(malformedRedacted.includes('s3cret'), false);
    assert.equal(malformedRedacted.includes('tok=1'), false);
    assert.equal(malformedRedacted.includes('frag'), false);
    assert.equal(malformedRedacted.includes('[REDACTED_HASH]'), true);
  });

  it('policy helpers resolveAllowedDownloadRoots, Dir, and File enforce containment', async () => {
    const tmpDir = await createTempDir('lmcp-pol-cov-');
    try {
      await writeFile(path.join(tmpDir, 'item.bin'), 'data');
      const settings = { defaultDownloadDir: tmpDir, allowedDownloadDirs: [tmpDir] };
      assert.ok(resolveAllowedDownloadRoots(settings).roots.length >= 1);
      assert.equal(resolveAllowedDownloadDir(tmpDir, settings).ok, true);
      assert.equal(resolveAllowedDownloadDir(path.join(tmpDir, '..', 'outside'), settings).ok, false);
      assert.equal(resolveAllowedDownloadFile(path.join(tmpDir, 'item.bin'), settings).ok, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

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
    const tmpDir = await createTempDir('lmcp-dlpol-');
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

describe('Local Download: archive helpers', () => {
  it('archive helpers reject unsupported formats/missing files and validate entry paths and tar lines', async () => {
    const tmpDir = await createTempDir('lmcp-arch-cov-');
    try {
      const badFile = path.join(tmpDir, 'file.unknown');
      await writeFile(badFile, 'hello');

      await assert.rejects(() => listArchiveEntries(badFile), /unsupported|format/i);
      await assert.rejects(() => extractArchiveSafely(badFile, tmpDir), /unsupported|format/i);
      await assert.rejects(() => listArchiveEntries(path.join(tmpDir, 'missing.zip')));

      assert.equal(validateArchiveEntryPath('').safe, false);
      assert.equal(validateArchiveEntryPath('C:\\evil.txt').safe, false);
      assert.equal(validateArchiveEntryPath('a\\b\\c.txt').safe, true);

      assert.equal(parseTarVerboseLine(''), null);
      const dirEntry = parseTarVerboseLine('drwxr-xr-x 0/0 0 2025-01-01 12:00 mydir/');
      assert.ok(dirEntry);
      assert.equal(dirEntry.type, 'directory');

      const linkEntry = parseTarVerboseLine('lrwxrwxrwx 0/0 0 2025-01-01 12:00 link -> target');
      assert.ok(linkEntry);
      assert.equal(linkEntry.type, 'symlink');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
