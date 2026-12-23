// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import {
  formatJsonRpcError,
  McpSseSessionManager,
  negotiateProtocolVersion,
  selectResponseEncoding,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '../../src/shared/mcp-transport.js';

/**
 * Creates a mock ServerResponse with EventEmitter support for SSE testing.
 *
 * @param {{ writableEnded?: boolean, destroyed?: boolean, throwOnWrite?: boolean }} [opts]
 */
function createMockSseRes(opts = {}) {
  /** @type {string[]} */
  const writes = [];
  let ended = false;
  const res = Object.assign(new EventEmitter(), {
    writableEnded: Boolean(opts.writableEnded),
    destroyed: Boolean(opts.destroyed),
    /** @param {string} chunk */
    write(chunk) {
      if (opts.throwOnWrite) throw new Error('write failed');
      writes.push(String(chunk));
      return true;
    },
    end() {
      ended = true;
      res.writableEnded = true;
    },
  });
  return {
    res: /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res)),
    emitter: res,
    writes,
    isEnded: () => ended,
  };
}

describe('mcp-transport', () => {
  it('negotiateProtocolVersion returns requested supported version or newest fallback', () => {
    assert.ok(SUPPORTED_PROTOCOL_VERSIONS.length >= 2);
    assert.equal(negotiateProtocolVersion('2024-11-05'), '2024-11-05');
    assert.equal(negotiateProtocolVersion('2099-01-01'), SUPPORTED_PROTOCOL_VERSIONS[0]);
    assert.equal(negotiateProtocolVersion(null), SUPPORTED_PROTOCOL_VERSIONS[0]);
  });

  it('selectResponseEncoding parses q-values, arrays, and unsupported values', () => {
    assert.equal(selectResponseEncoding(undefined), null);
    assert.equal(selectResponseEncoding('deflate, identity'), null);
    assert.equal(selectResponseEncoding('br;q=0, gzip;q=0'), null);
    assert.equal(selectResponseEncoding('gzip;q=0.9, br;q=0.5'), 'gzip');
    assert.equal(selectResponseEncoding(['gzip;q=0.4', 'br;q=0.8']), 'br');
    assert.equal(selectResponseEncoding('br, , gzip;q=invalid'), 'br');
  });

  it('formatJsonRpcError formats error objects with optional data', () => {
    assert.deepEqual(formatJsonRpcError(7, -32600, 'Bad'), {
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32600, message: 'Bad' },
    });
    assert.deepEqual(formatJsonRpcError(undefined, -32602, 'Invalid', { field: 'x' }), {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32602, message: 'Invalid', data: { field: 'x' } },
    });
  });

  it('McpSseSessionManager manages add/get/sendFrame/broadcastMessage/remove/closeAll', () => {
    const mgr = new McpSseSessionManager({ keepaliveIntervalMs: 60_000 });
    const req = /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (new EventEmitter()));
    let closedCount = 0;

    const ok = createMockSseRes();
    const dead = createMockSseRes({ writableEnded: true });
    const throwing = createMockSseRes({ throwOnWrite: true });

    mgr.add('s1', ok.res, req, { owner: 'alice', onClose: () => (closedCount += 1) });
    mgr.add('s2', dead.res, undefined, { owner: 'bob' });
    mgr.add('s3', throwing.res, undefined, { owner: 'carol' });

    assert.equal(mgr.size, 3);
    assert.equal(mgr.get('s1'), ok.res);
    assert.equal(mgr.getOwner('s1'), 'alice');

    assert.equal(mgr.sendFrame('missing', ': x\n\n'), false);
    assert.equal(mgr.sendFrame('s1', ': ping\n\n'), true);
    assert.deepEqual(ok.writes, [': ping\n\n']);

    assert.equal(mgr.sendFrame('s2', ': ping\n\n'), false);
    assert.equal(mgr.get('s2'), undefined);

    assert.equal(mgr.sendFrame('s3', ': ping\n\n'), false);
    assert.equal(mgr.get('s3'), undefined);

    const dead2 = createMockSseRes({ destroyed: true });
    const throwing2 = createMockSseRes({ throwOnWrite: true });
    mgr.add('s4', dead2.res);
    mgr.add('s5', throwing2.res);
    mgr.broadcastMessage({ jsonrpc: '2.0', method: 'test' });
    assert.equal(mgr.size, 1);
    assert.ok(ok.writes[1].includes('event: message'));

    mgr.closeAll();
    assert.equal(mgr.size, 0);
    assert.equal(ok.isEnded(), true);

    ok.emitter.emit('close');
    assert.equal(closedCount, 1);
  });

  it('destroys replaced streams on add() and drops backpressured clients exceeding 1 MiB', () => {
    const mgr = new McpSseSessionManager({ keepaliveIntervalMs: 60_000 });
    let destroyedFirst = false;
    const first = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writableLength: 0,
      write: () => true,
      end: () => {},
      destroy() {
        destroyedFirst = true;
        this.destroyed = true;
      },
    });
    const second = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writableLength: 0,
      write: () => true,
      end: () => {},
      destroy() {
        this.destroyed = true;
      },
    });
    mgr.add('dup', /** @type {any} */ (first));
    mgr.add('dup', /** @type {any} */ (second));
    assert.equal(destroyedFirst, true);
    assert.equal(mgr.get('dup'), second);

    let destroyedSlow = false;
    const slow = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writableLength: 2 * 1024 * 1024,
      write: () => true,
      end: () => {},
      destroy() {
        destroyedSlow = true;
        this.destroyed = true;
      },
    });
    mgr.add('slow', /** @type {any} */ (slow));
    assert.equal(mgr.sendFrame('slow', ': ping\n\n'), false);
    assert.equal(destroyedSlow, true);
    assert.equal(mgr.has('slow'), false);
    mgr.closeAll();
  });
});
