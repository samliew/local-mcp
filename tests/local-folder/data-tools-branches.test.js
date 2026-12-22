// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createDataTools } from '../../src/local-folder/tools/data-tools.js';
import { destroyWorkerPool } from '../../src/shared/worker-pool.js';

describe('data-tools branch coverage', () => {
  /** @type {string} */
  let rootDir;

  before(async () => {
    const raw = await mkdtemp(path.join(os.tmpdir(), 'lmcp-data-branches-'));
    rootDir = await realpath(raw);
    await writeFile(path.join(rootDir, 'items.csv'), 'id;name;qty\n1;Widget;5\n2;Gadget;10\n', 'utf8');
    await writeFile(path.join(rootDir, 'extra.tsv'), 'id\tprice\n1\t9.5\n2\t20.0\n', 'utf8');
    await writeFile(path.join(rootDir, 'events.ndjson'), '{"k":"a","v":1}\n{"k":"b","v":2}\n', 'utf8');
    await writeFile(path.join(rootDir, 'notes.txt'), 'plain text', 'utf8');
    await writeFile(path.join(rootDir, 'noext'), 'plain text', 'utf8');
    await writeFile(path.join(rootDir, '.env.csv'), 'k,v\nSECRET,123\n', 'utf8');
    await mkdir(path.join(rootDir, 'subdir.csv'), { recursive: true });
  });

  after(async () => {
    await destroyWorkerPool();
    await rm(rootDir, { recursive: true, force: true });
  });

  /**
   * @param {{ secretGuardEnabled?: boolean, signal?: AbortSignal }} [opts]
   */
  function makeCtx(opts = {}) {
    return {
      mounts: {
        resolvePath: async (/** @type {{ mount?: string, path: string }} */ spec) => ({
          mount: { name: spec.mount || 'primary', rootPath: rootDir },
          absPath: path.join(rootDir, spec.path),
          relPath: spec.path,
        }),
      },
      getSecurity: () => ({ secretGuardEnabled: opts.secretGuardEnabled !== false }),
      signal: opts.signal,
    };
  }

  const tools = createDataTools();
  const inspectTool = tools.find((t) => t.name === 'data_inspect');
  const queryTool = tools.find((t) => t.name === 'data_query');

  it('handles validation errors in data_inspect (secret guard, unsupported ext, directory, aborted signal)', async () => {
    assert.ok(inspectTool);
    const ctx = makeCtx();

    await assert.rejects(() => inspectTool.handler({ path: '.env.csv' }, ctx), /Access blocked by Secret Guard/);
    await assert.rejects(() => inspectTool.handler({ path: 'notes.txt' }, ctx), /Unsupported data file extension/);
    await assert.rejects(() => inspectTool.handler({ path: 'noext' }, ctx), /\(none\)/);
    await assert.rejects(() => inspectTool.handler({ path: 'subdir.csv' }, ctx), /Path is not a file/);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => inspectTool.handler({ path: 'items.csv' }, makeCtx({ signal: ac.signal })),
      /cancelled/i
    );
  });

  it('inspects custom-delimiter CSV with sampleRows=0 and NDJSON files', async () => {
    assert.ok(inspectTool);
    const csvRes = /** @type {Record<string, any>} */ (
      await inspectTool.handler({ mount: 'primary', path: 'items.csv', delimiter: ';', sampleRows: 0 }, makeCtx())
    );
    assert.equal(csvRes.mount, 'primary');
    assert.equal(csvRes.path, 'items.csv');
    assert.equal(csvRes.rowCount, 2);

    const ndjsonRes = /** @type {Record<string, any>} */ (
      await inspectTool.handler({ path: 'events.ndjson' }, makeCtx())
    );
    assert.equal(ndjsonRes.rowCount, 2);
  });

  it('handles validation errors and multi-table JOIN queries in data_query', async () => {
    assert.ok(queryTool);
    const ctx = makeCtx();

    // Non-read-only SQL rejected
    await assert.rejects(
      () => queryTool.handler({ path: 'items.csv', sql: 'DELETE FROM data' }, ctx),
      /read-only|select|allowed|prohibited/i
    );

    // Neither path nor tables provided
    await assert.rejects(
      () => queryTool.handler({ sql: 'SELECT 1' }, ctx),
      /Provide either "path" .* or a non-empty "tables"/
    );

    // Single-file query with custom delimiter and maxRows
    const single = /** @type {Record<string, any>} */ (
      await queryTool.handler(
        {
          mount: 'primary',
          path: 'items.csv',
          delimiter: ';',
          sql: 'SELECT id, name FROM data ORDER BY id',
          maxRows: 1,
        },
        ctx
      )
    );
    assert.equal(single.rows.length, 1);

    // Multi-table JOIN query
    const joined = /** @type {Record<string, any>} */ (
      await queryTool.handler(
        {
          tables: [
            { name: 'items', path: 'items.csv', delimiter: ';' },
            { name: 'prices', path: 'extra.tsv' },
          ],
          sql: 'SELECT items.name, prices.price FROM items JOIN prices ON items.id = prices.id ORDER BY items.id',
        },
        ctx
      )
    );
    assert.equal(joined.rows.length, 2);

    // Pre-aborted signal
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => queryTool.handler({ path: 'items.csv', sql: 'SELECT * FROM data' }, makeCtx({ signal: ac.signal })),
      /cancelled/i
    );
  });
});
