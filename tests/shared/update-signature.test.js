// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { executeUpdate, verifyReleaseSignature } from '../../src/shared/update-manager.js';

describe('Phase 7 — Signed Self-Update Verification (Ed25519 + SHA-256)', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const otherKeyPem = crypto
    .generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'pem' })
    .toString();

  const tarball = Buffer.from('official-release-tarball-payload-v2.2.0', 'utf8');
  const sha256 = crypto.createHash('sha256').update(tarball).digest('hex');
  const checksumsText = `${sha256}  local-mcp-2.2.0.tar.gz\n`;
  const validSig = crypto.sign(null, Buffer.from(checksumsText, 'utf8'), privateKey);

  it('passes when Ed25519 signature and tarball SHA-256 both match', () => {
    const res = verifyReleaseSignature({
      tarballBuffer: tarball,
      checksumsText,
      signatureBuffer: validSig,
      filename: 'local-mcp-2.2.0.tar.gz',
      publicKeyPem,
      requireSignedUpdates: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.verified, true);
    assert.equal(res.sha256, sha256);
  });

  it('fails closed on tampered tarball, wrong public key, or missing signature when required', () => {
    assert.throws(
      () =>
        verifyReleaseSignature({
          tarballBuffer: Buffer.from('tampered-tarball-bytes', 'utf8'),
          checksumsText,
          signatureBuffer: validSig,
          filename: 'local-mcp-2.2.0.tar.gz',
          publicKeyPem,
          requireSignedUpdates: true,
        }),
      /SHA-256 mismatch/i
    );

    assert.throws(
      () =>
        verifyReleaseSignature({
          tarballBuffer: tarball,
          checksumsText,
          signatureBuffer: validSig,
          filename: 'local-mcp-2.2.0.tar.gz',
          publicKeyPem: otherKeyPem,
          requireSignedUpdates: true,
        }),
      /Ed25519 signature does not match/i
    );

    assert.throws(
      () =>
        verifyReleaseSignature({
          tarballBuffer: tarball,
          checksumsText: null,
          signatureBuffer: null,
          filename: 'local-mcp-2.2.0.tar.gz',
          publicKeyPem,
          requireSignedUpdates: true,
        }),
      /missing SHA256SUMS/i
    );
  });

  it('allows unsigned fallback only when requireSignedUpdates is explicitly false', () => {
    const res = verifyReleaseSignature({
      tarballBuffer: tarball,
      checksumsText: null,
      signatureBuffer: null,
      filename: 'local-mcp-2.2.0.tar.gz',
      publicKeyPem,
      requireSignedUpdates: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.verified, false);
    assert.equal(res.sha256, sha256);
  });

  it('refuses unsigned manual tarball without SRI by default (CODE-01)', async () => {
    const gz = Buffer.from([0x1f, 0x8b, 0x08, 0x00]);
    /** @type {any} */
    const fetchFn = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(gz.byteLength) }),
      arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
    });
    await assert.rejects(
      () =>
        executeUpdate({
          packageRoot: process.cwd(),
          dataDir: process.cwd(),
          logsDir: process.cwd(),
          installMethod: 'manual',
          release: {
            version: '9.9.9',
            tagName: 'v9.9.9',
            releaseUrl: 'https://github.com/samliew/local-mcp/releases/tag/v9.9.9',
            publishedAt: '2026-12-26T00:00:00Z',
            releaseNotes: '',
            releaseNotesTruncated: false,
            tarballUrl: 'https://github.com/samliew/local-mcp/archive/refs/tags/v9.9.9.tar.gz',
            integrity: null,
            source: 'github',
          },
          fetchFn,
        }),
      /Refusing unsigned tarball update/i
    );
  });
});
