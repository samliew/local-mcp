// @ts-check
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createDownloadTools } from '../../src/local-download/tools.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('local-download Wave 4 tool (download_verify_checksum)', () => {
  it('verifies sha256, sha512, and md5 checksums and rejects mismatches or outside paths', async (t) => {
    const dir = await createTempDir('lmcp-w4-dl-', t);
    const outsideDir = await createTempDir('lmcp-w4-dl-out-', t);
    const content = Buffer.from('local-mcp checksum verification payload\n', 'utf8');
    const filePath = path.join(dir, 'sample.bin');
    const outsideFile = path.join(outsideDir, 'outside.bin');
    await writeFile(filePath, content);
    await writeFile(outsideFile, content);

    const tools = createDownloadTools({
      getSettings: () =>
        /** @type {any} */ ({
          downloadDir: dir,
          allowedDownloadDirs: [dir],
          allowSymlinks: false,
          readOnly: false,
        }),
      getIpcClient: () => /** @type {any} */ (null),
      getCliClient: () => /** @type {any} */ ({}),
      getManager: () => /** @type {any} */ ({}),
    });

    const tool = tools.find((entry) => entry.name === 'download_verify_checksum');
    assert.ok(tool);
    assert.equal(tool.category, 'read');
    assert.equal(tool.requiredScope, 'download:read');
    assert.equal(tool.readOnlyAllowed, true);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    for (const algorithm of /** @type {const} */ (['sha256', 'sha512', 'md5'])) {
      const expected = createHash(algorithm).update(content).digest('hex');
      const res = /** @type {any} */ (
        await tool.handler(
          { file_path: filePath, expected: expected.toUpperCase(), algorithm },
          /** @type {any} */ ({})
        )
      );
      assert.equal(res.match, true);
      assert.equal(res.algorithm, algorithm);
      assert.equal(res.actual, expected);
      assert.equal(res.expected, expected);
      assert.equal(res.bytes, content.length);
      assert.equal(res.filePath, filePath);
    }

    const mismatch = /** @type {any} */ (
      await tool.handler(
        { file_path: filePath, expected: '0'.repeat(64), algorithm: 'sha256' },
        /** @type {any} */ ({})
      )
    );
    assert.equal(mismatch.match, false);
    assert.equal(mismatch.bytes, content.length);

    await assert.rejects(() =>
      tool.handler({ file_path: outsideFile, expected: '0'.repeat(64), algorithm: 'sha256' }, /** @type {any} */ ({}))
    );
  });
});
