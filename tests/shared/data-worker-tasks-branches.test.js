// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dataInspect, dataQuery, parseTabularBuffer } from '../../src/shared/workers/data-worker-tasks.js';

describe('data-worker-tasks branch coverage', () => {
  it('covers CSV/TSV ArrayBuffer input, custom delimiter, duplicate/empty headers, and maxRows truncation', async () => {
    const csvText = 'id;;id;price\n1;a;10;2.5\n2;b;20;3.5\n3;c;30;4.5\n';
    const buf = Buffer.from(csvText, 'utf8');
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

    const parsed = await parseTabularBuffer({
      buffer: ab,
      format: 'csv',
      delimiter: ';',
      maxRows: 2,
    });
    assert.equal(parsed.format, 'csv');
    assert.deepEqual(parsed.columns, ['id', 'col_2', 'id_2', 'price']);
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.totalRows, 3);
    assert.equal(parsed.truncated, true);

    const tsv = await parseTabularBuffer({
      buffer: Buffer.from('k\tv\nx\t1\n', 'utf8'),
      format: 'tsv',
    });
    assert.equal(tsv.format, 'tsv');
    assert.deepEqual(tsv.columns, ['k', 'v']);
    assert.equal(tsv.rows[0].v, 1);
  });

  it('covers JSONL object/primitive lines, mixed/null/boolean/real/integer column inference, and unsupported format', async () => {
    const jsonl = [
      JSON.stringify({ a: 1, b: true, c: null, d: 1.5, e: 'x', f: { nested: 1 } }),
      JSON.stringify({ a: 2, b: false, c: '', d: 2, e: 42, f: [1, 2] }),
      JSON.stringify('raw-scalar-line'),
      JSON.stringify([10, 20]),
    ].join('\n');

    const inspected = await dataInspect({
      buffer: Buffer.from(jsonl, 'utf8'),
      format: 'jsonl',
      sampleRows: 2,
    });
    assert.equal(inspected.format, 'jsonl');
    assert.equal(inspected.rowCount, 4);
    assert.equal(inspected.sampleRows.length, 2);

    const byName = new Map(inspected.columns.map((c) => [c.name, c]));
    assert.equal(byName.get('a')?.type, 'integer');
    assert.equal(byName.get('b')?.type, 'boolean');
    assert.equal(byName.get('c')?.type, 'null');
    assert.equal(byName.get('d')?.type, 'real');
    assert.equal(byName.get('e')?.type, 'mixed');
    assert.equal(byName.get('value')?.type, 'string');

    await assert.rejects(
      () =>
        parseTabularBuffer({
          buffer: Buffer.from('abc', 'utf8'),
          format: /** @type {any} */ ('xml'),
        }),
      /Unsupported tabular format/i
    );
  });

  it('covers dataQuery SQL validation, invalid table name, empty table, maxRows, and maxOutputBytes truncation', async () => {
    const csv = Buffer.from('id,flag,label\n1,true,alpha\n2,false,beta\n3,true,gamma\n', 'utf8');

    // Reject non-read-only SQL
    await assert.rejects(
      () =>
        dataQuery({
          tables: [{ name: 'items', buffer: csv, format: 'csv' }],
          sql: 'DELETE FROM items',
        }),
      /only SELECT|read-only|not allowed/i
    );

    // Reject invalid table name
    await assert.rejects(
      () =>
        dataQuery({
          tables: [{ name: 'bad-table-name!', buffer: csv, format: 'csv' }],
          sql: 'SELECT 1',
        }),
      /Invalid SQL table name/i
    );

    // Query with maxRows truncation & empty companion table
    const res = await dataQuery({
      tables: [
        { name: 'items', buffer: csv, format: 'csv' },
        { name: 'empty_tbl', buffer: Buffer.from('', 'utf8'), format: 'csv' },
      ],
      sql: 'SELECT id, flag, label FROM items ORDER BY id',
      maxRows: 2,
    });
    assert.equal(res.engine, 'sqlite-memory');
    assert.equal(res.rowCount, 2);
    assert.equal(res.truncated, true);
    assert.equal(res.tables.length, 2);

    // Query with maxOutputBytes truncation
    const bigRows = ['id,payload'];
    for (let i = 0; i < 40; i += 1) {
      bigRows.push(`${i},${'x'.repeat(120)}`);
    }
    const byteTrunc = await dataQuery({
      tables: [{ name: 'big', buffer: Buffer.from(bigRows.join('\n'), 'utf8'), format: 'csv' }],
      sql: 'SELECT id, payload FROM big',
      maxRows: 100,
      maxOutputBytes: 1024,
    });
    assert.equal(byteTrunc.truncated, true);
    assert.ok(byteTrunc.rowCount < 40);
  });
});
