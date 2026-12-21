// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { createDataTools } from '../../src/local-folder/tools/data-tools.js';
import { destroyWorkerPool } from '../../src/shared/worker-pool.js';

describe('local-folder data-tools (data_inspect & data_query)', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {MountManager} */
  let mounts;
  /** @type {Map<string, import('../../src/shared/mcp-service-base.js').McpToolEntry>} */
  let tools;

  before(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-data-tools-')));
    mounts = new MountManager([{ name: 'work', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() }]);
    tools = new Map(createDataTools().map((t) => [t.name, t]));

    await writeFile(
      path.join(tmpDir, 'sales.csv'),
      'id,region,amount,active\n1,APAC,120.5,true\n2,EMEA,80,false\n3,APAC,250,true\n',
      'utf8'
    );
    await writeFile(path.join(tmpDir, 'regions.tsv'), 'code\tlabel\nAPAC\tAsia Pacific\nEMEA\tEurope\n', 'utf8');
    await writeFile(
      path.join(tmpDir, 'events.jsonl'),
      '{"id":1,"kind":"click","ms":12}\n{"id":2,"kind":"view","ms":4}\n',
      'utf8'
    );
    await writeFile(path.join(tmpDir, '.env'), 'SECRET=123\n', 'utf8');
  });

  after(async () => {
    await destroyWorkerPool();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeCtx() {
    return {
      mounts,
      getSecurity: () => ({ readOnly: true, secretGuardEnabled: true, shellEnabled: false }),
    };
  }

  it('inspects CSV, TSV, and JSONL schemas and sample rows', async () => {
    const inspect = tools.get('data_inspect');
    assert.ok(inspect);

    const csv = /** @type {any} */ (
      await inspect.handler({ mount: 'work', path: 'sales.csv', sampleRows: 2 }, makeCtx())
    );
    assert.equal(csv.format, 'csv');
    assert.equal(csv.rowCount, 3);
    assert.equal(csv.sampleRows.length, 2);
    const amountCol = csv.columns.find((/** @type {any} */ c) => c.name === 'amount');
    assert.equal(amountCol?.type, 'real');

    const jsonl = /** @type {any} */ (await inspect.handler({ mount: 'work', path: 'events.jsonl' }, makeCtx()));
    assert.equal(jsonl.format, 'jsonl');
    assert.equal(jsonl.rowCount, 2);
    assert.equal(jsonl.columns.length, 3);
  });

  it('executes single-file and multi-file JOIN SQL queries via data_query', async () => {
    const query = tools.get('data_query');
    assert.ok(query);

    const agg = /** @type {any} */ (
      await query.handler(
        {
          mount: 'work',
          path: 'sales.csv',
          sql: 'SELECT region, SUM(amount) AS total FROM data GROUP BY region ORDER BY total DESC',
        },
        makeCtx()
      )
    );
    assert.equal(agg.engine, 'sqlite-memory');
    assert.equal(agg.rowCount, 2);
    assert.equal(agg.rows[0].region, 'APAC');
    assert.equal(agg.rows[0].total, 370.5);

    const joined = /** @type {any} */ (
      await query.handler(
        {
          tables: [
            { name: 'sales', mount: 'work', path: 'sales.csv' },
            { name: 'regions', mount: 'work', path: 'regions.tsv' },
          ],
          sql: 'SELECT r.label, COUNT(*) AS n FROM sales s JOIN regions r ON s.region = r.code GROUP BY r.label ORDER BY n DESC',
        },
        makeCtx()
      )
    );
    assert.equal(joined.rowCount, 2);
    assert.equal(joined.rows[0].label, 'Asia Pacific');
    assert.equal(joined.rows[0].n, 2);
  });

  it('enforces read-only SQL guard, Secret Guard, and extension checks', async () => {
    const query = tools.get('data_query');
    const inspect = tools.get('data_inspect');
    assert.ok(query && inspect);

    await assert.rejects(
      () => query.handler({ mount: 'work', path: 'sales.csv', sql: 'DELETE FROM data' }, makeCtx()),
      /Only SELECT \/ WITH/i
    );
    await assert.rejects(() => inspect.handler({ mount: 'work', path: '.env' }, makeCtx()), /Secret Guard/i);
    await assert.rejects(
      () => inspect.handler({ mount: 'work', path: 'notes.txt' }, makeCtx()),
      /Unsupported data file extension/i
    );
  });
});
