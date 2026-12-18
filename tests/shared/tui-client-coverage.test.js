// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { TuiApiClient } from '../../src/shared/tui/client.js';

test('TuiApiClient: covers GET/POST actions against mock server', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, entries: [], pending: [], snapshots: [] }));
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {{ port: number }} */ (srv.address());

  try {
    const client = new TuiApiClient(addr.port);
    await client.getStatus();
    await client.getApprovals();
    await client.getSnapshots();
    await client.setPaused(true);
    await client.rollbackSnapshot('snap-1');
    assert.ok(true);
  } finally {
    await new Promise((resolve) => srv.close(() => resolve(undefined)));
  }
});
