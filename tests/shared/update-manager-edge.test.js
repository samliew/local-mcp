// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import {
  capReleaseNotes,
  compareSemver,
  extractTarGzSafely,
  isAllowedDownloadUrl,
  isNewerStableRelease,
  isReleaseOlderThanDays,
  parseSemver,
  verifySriIntegrity,
} from '../../src/shared/update-manager.js';

describe('update-manager validation, semver, and archive error edge cases', () => {
  it('handles semver edge cases, prereleases, and release age checks', () => {
    assert.equal(parseSemver('invalid'), null);
    assert.equal(parseSemver(''), null);
    assert.deepEqual(parseSemver('v2.1.3'), { major: 2, minor: 1, patch: 3, prerelease: null, normalized: '2.1.3' });
    assert.equal(compareSemver('2.0.0', '2.0.0'), 0);
    assert.equal(compareSemver('2.1.0', '2.0.9'), 1);
    assert.equal(compareSemver('1.9.9', '2.0.0'), -1);

    assert.equal(isNewerStableRelease('2.0.0', '2.1.0-beta.1'), false);
    assert.equal(isNewerStableRelease('2.0.0', '2.0.0'), false);
    assert.equal(isNewerStableRelease('2.0.0', '2.0.1'), true);

    assert.equal(isReleaseOlderThanDays(new Date(Date.now() - 10 * 86_400_000).toISOString(), 7), true);
    assert.equal(isReleaseOlderThanDays(new Date().toISOString(), 7), false);
    assert.equal(isReleaseOlderThanDays('not-a-date', 7), false);

    assert.deepEqual(capReleaseNotes(''), { text: '', truncated: false });
    const capped = capReleaseNotes('x'.repeat(80_000));
    assert.equal(capped.truncated, true);
    assert.ok(capped.text.length < 80_000);
  });

  it('rejects disallowed download URLs and invalid SRI integrity digests', () => {
    assert.equal(isAllowedDownloadUrl('http://github.com/samliew/local-mcp/archive/v2.tar.gz'), false);
    assert.equal(isAllowedDownloadUrl('https://evil.example.com/local-mcp.tar.gz'), false);
    assert.equal(isAllowedDownloadUrl('not-a-url'), false);
    assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/samliew/local-mcp/tarball/v2.1.0'), true);

    assert.equal(verifySriIntegrity(Buffer.from('hello'), 'sha512-wrongdigest'), false);
    assert.equal(verifySriIntegrity(Buffer.from('hello'), 'md5-abc'), false);
    assert.equal(verifySriIntegrity(Buffer.from('hello'), ''), false);
  });

  it('rejects corrupt gzip data in extractTarGzSafely cleanly', async (t) => {
    const dir = await createTempDir('lmcp-upd-corrupt-', t);
    const badGz = path.join(dir, 'corrupt.tar.gz');
    const outDir = path.join(dir, 'out');
    await writeFile(badGz, Buffer.from('not-a-real-gzip-stream'));
    await assert.rejects(() => extractTarGzSafely(Buffer.from('not-a-real-gzip-stream'), outDir));
    void badGz;
    void readFile;
  });
});
