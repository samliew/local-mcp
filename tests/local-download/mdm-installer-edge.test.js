// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseMdmSelfCheckOutput,
  parseSha256Sums,
  resolveDefaultMdmBinDir,
  resolveMdmAssetName,
} from '../../src/local-download/mdm-installer.js';

describe('mdm-installer asset resolution, checksums, and self-check parsing', () => {
  it('resolves platform-specific default bin directories', () => {
    const linuxDir = resolveDefaultMdmBinDir({ XDG_DATA_HOME: '/tmp/xdg' });
    assert.equal(typeof linuxDir, 'string');
    assert.ok(linuxDir.length > 0);
  });

  it('resolves MDM asset names across supported platforms and rejects unsupported arches', () => {
    const win = resolveMdmAssetName('0.6.0', 'win32', 'x64');
    assert.ok(win && win.includes('0.6.0'));
    assert.throws(() => resolveMdmAssetName('0.6.0', 'darwin', 'arm64'), /not supported on macOS/i);
    const linux = resolveMdmAssetName('0.6.0', 'linux', 'x64');
    assert.ok(linux && linux.includes('0.6.0'));
    assert.throws(() => resolveMdmAssetName('0.6.0', 'freebsd', 'riscv64'), /No official portable/i);
  });

  it('parses SHA256SUMS entries and returns null on missing or invalid lines', () => {
    const hash = 'a'.repeat(64);
    const sums = `${hash}  misterdownloadmanager-0.6.0-linux-x64.tar.gz\n# comment\nbad line\n`;
    assert.equal(parseSha256Sums(sums, 'misterdownloadmanager-0.6.0-linux-x64.tar.gz'), hash);
    assert.equal(parseSha256Sums(sums, 'missing.tar.gz'), null);
    assert.equal(parseSha256Sums('', 'anything'), null);
  });

  it('parses MDM self-check output for success and failure exit codes', () => {
    const ok = parseMdmSelfCheckOutput('{"ok":true,"version":"0.6.0"}', 0);
    assert.equal(ok.ok, true);

    const fail = parseMdmSelfCheckOutput('missing native library', 1);
    assert.equal(fail.ok, false);

    const emptyFail = parseMdmSelfCheckOutput('', 127);
    assert.equal(emptyFail.ok, false);
  });
});
