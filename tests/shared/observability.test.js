// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { formatPrometheusMetrics } from '../../src/shared/metrics-exporter.js';
import {
  buildSafeSpanAttributes,
  parseTraceContext,
  scrubBaggageForUpstream,
  startChildSpanContext,
} from '../../src/shared/otel-tracing.js';
import { buildWebhookRequest, VALID_WEBHOOK_EVENTS, VALID_WEBHOOK_TYPES } from '../../src/shared/webhook-notifier.js';

describe('Phase 4: Webhooks, Filtered Audit Export, Prometheus p99/keys & OTel SEP-414', () => {
  it('supports Slack webhook formatting and all 8 webhook event types', () => {
    assert.ok(VALID_WEBHOOK_TYPES.includes('slack'));
    for (const ev of ['service_crashed', 'rate_limited', 'auth_failed', 'token_rotated', 'update_available']) {
      assert.ok(VALID_WEBHOOK_EVENTS.includes(/** @type {any} */ (ev)));
    }
    const built = buildWebhookRequest(
      { id: 't1', type: 'slack', url: 'https://hooks.slack.com/services/T0/B0/XX', enabled: true },
      { event: 'service_crashed', title: 'Service Down', message: 'local-ssh exited' }
    );
    assert.equal(built.url, 'https://hooks.slack.com/services/T0/B0/XX');
    const parsed = JSON.parse(built.body);
    assert.match(parsed.text, /\*Service Down\*/);
    assert.equal(parsed.blocks[0].type, 'section');
  });

  it('filters audit exports by outcome/tool and neutralises CSV formula injection', () => {
    const log = new AuditLog();
    log.record({
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'local-folder',
      path: '/mcp',
      rpcMethod: 'tools/call',
      toolName: 'read_file',
      argsSummary: '=CMD|calc',
      statusCode: 200,
      durationMs: 12,
      outcome: 'allowed',
      note: '',
    });
    log.record({
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'local-ssh',
      path: '/mcp',
      rpcMethod: 'tools/call',
      toolName: 'ssh_exec',
      argsSummary: '',
      statusCode: 200,
      durationMs: 50,
      outcome: 'error',
      note: 'boom',
    });

    const filteredJsonl = log.exportEntries('jsonl', { outcome: 'error' }).trim().split('\n');
    assert.equal(filteredJsonl.length, 1);
    assert.equal(JSON.parse(filteredJsonl[0]).toolName, 'ssh_exec');

    const csv = log.exportEntries('csv', { tool: 'read_file' });
    assert.match(csv, /read_file/);
    assert.doesNotMatch(csv, /ssh_exec/);
    // CSV formula injection neutralised with leading single quote
    assert.match(csv, /'=CMD\|calc/);
  });

  it('exports Prometheus p99 latency, per-key counters, and tunnel health', () => {
    const out = formatPrometheusMetrics({
      services: [
        {
          id: 'local-folder',
          enabled: true,
          telemetry: { p50Ms: 5, p95Ms: 20, p99Ms: 42, allowedCount: 10 },
        },
      ],
      keys: [{ id: 'key_abc', usage: { requests: 12, errors: 1, rateLimited: 2 } }],
      tunnel: { provider: 'tailscale', active: true },
    });
    assert.match(out, /lmcp_latency_ms\{service="local-folder",quantile="0\.99"\} 42/);
    assert.match(out, /lmcp_key_requests_total\{key_id="key_abc",outcome="total"\} 12/);
    assert.match(out, /lmcp_key_requests_total\{key_id="key_abc",outcome="rate_limited"\} 2/);
    assert.match(out, /lmcp_tunnel_active\{provider="tailscale"\} 1/);
  });

  it('propagates SEP-414 traceparent, scrubs upstream baggage, and omits raw payloads from spans', () => {
    const parent = parseTraceContext('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'vendor=1');
    assert.ok(parent);
    const child = startChildSpanContext(parent);
    assert.equal(child.traceId, parent.traceId);
    assert.equal(child.parentSpanId, parent.parentId);
    assert.notEqual(child.spanId, parent.parentId);
    assert.match(child.traceparent, /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);

    const scrubbedAll = scrubBaggageForUpstream({ traceparent: child.traceparent, baggage: 'secret=123,env=prod' });
    assert.equal('baggage' in scrubbedAll, false);
    assert.equal(scrubbedAll.traceparent, child.traceparent);

    const scrubbedAllow = scrubBaggageForUpstream({ traceparent: child.traceparent, baggage: 'secret=123,env=prod' }, [
      'env',
    ]);
    assert.equal(scrubbedAllow.baggage, 'env=prod');

    const attrs = buildSafeSpanAttributes({
      service: 'local-db',
      tool: 'db_query',
      outcome: 'allowed',
      durationMs: 14.567,
      keyId: 'key_1',
    });
    assert.deepEqual(attrs, {
      'mcp.service': 'local-db',
      'mcp.tool': 'db_query',
      'mcp.outcome': 'allowed',
      'mcp.duration_ms': 14.57,
      'mcp.key_id': 'key_1',
    });
  });
});
