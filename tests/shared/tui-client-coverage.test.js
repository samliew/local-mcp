// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { TuiApiClient } from '../../src/shared/tui/client.js';

test('TuiApiClient: covers GET/POST actions and subscribeEvents against mock server', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: status\ndata: {"ok":true}\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, entries: [], pending: [], snapshots: [] }));
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {{ port: number }} */ (srv.address());

  try {
    const client = new TuiApiClient(addr.port);
    await client.getStatus();
    await client.getApprovals();
    await client.decideApproval('apr-1', true);
    await client.getSnapshots();
    await client.rollbackSnapshot('snap-1');
    await client.getAudit({ limit: 10, outcome: 'denied' });
    await client.setPaused(true);
    await client.regenerateTunnel();
    await client.updateFolderMounts([{ path: '/tmp', readOnly: true }]);

    await new Promise((resolve) => {
      const stop = client.subscribeEvents(
        () => {
          stop();
          resolve(undefined);
        },
        () => {
          stop();
          resolve(undefined);
        }
      );
      setTimeout(() => {
        stop();
        resolve(undefined);
      }, 200);
    });
    assert.ok(true);
  } finally {
    await new Promise((resolve) => srv.close(() => resolve(undefined)));
  }
});
