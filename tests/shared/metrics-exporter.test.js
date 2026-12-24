// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { escapePromLabel, formatPrometheusMetrics } from '../../src/shared/metrics-exporter.js';

describe('metrics-exporter Prometheus 0.0.4 serializer', () => {
  it('escapes backslashes, quotes, and newlines in label values', () => {
    assert.equal(escapePromLabel('a\\b"c\nd'), 'a\\\\b\\"c\\nd');
  });

  it('serialises process, service, latency, bytes-saved, LLM token, approval, and SSE metrics', () => {
    const out = formatPrometheusMetrics(
      {
        paused: false,
        pendingApprovals: [{ id: 'a1' }, { id: 'a2' }],
        services: [
          {
            id: 'browser',
            enabled: true,
            state: 'running',
            activeSessions: 3,
            telemetry: {
              allowedCount: 42,
              errorCount: 2,
              blockedCount: 1,
              rateLimitedCount: 0,
              p50Ms: 18,
              p95Ms: 120,
              httpBytesSaved: 4096,
              screenshotBytesSaved: 8192,
              llmInputTokens: 1500,
              llmOutputTokens: 300,
              llmCacheReadTokens: 900,
              llmCacheWriteTokens: 200,
            },
          },
        ],
      },
      {
        uptimeSec: 12.345,
        memUsage: {
          rss: 50_000_000,
          heapTotal: 20_000_000,
          heapUsed: 12_000_000,
          external: 1_000_000,
          arrayBuffers: 0,
        },
      }
    );

    assert.match(out, /^# HELP lmcp_uptime_seconds /m);
    assert.match(out, /^lmcp_uptime_seconds 12\.345$/m);
    assert.match(out, /^lmcp_process_resident_memory_bytes 50000000$/m);
    assert.match(out, /^lmcp_paused 0$/m);
    assert.match(out, /^lmcp_service_enabled\{service="browser"\} 1$/m);
    assert.match(out, /^lmcp_service_state\{service="browser",state="running"\} 1$/m);
    assert.match(out, /^lmcp_requests_total\{service="browser",outcome="allowed"\} 42$/m);
    assert.match(out, /^lmcp_latency_ms\{service="browser",quantile="0\.95"\} 120$/m);
    assert.match(out, /^lmcp_bytes_saved_total\{service="browser",kind="screenshot"\} 8192$/m);
    assert.match(out, /^lmcp_llm_tokens_total\{kind="cache_read"\} 900$/m);
    assert.match(out, /^lmcp_pending_approvals 2$/m);
    assert.match(out, /^lmcp_active_sse_sessions 3$/m);
  });

  it('reads nested proxy.paused, approvals, and combines gateway + per-service telemetry', () => {
    const out = formatPrometheusMetrics({
      proxy: { paused: true, activeSseSessions: 1 },
      approvals: [{ id: 'a1' }],
      telemetry: {
        allowedCount: 10,
        errorCount: 1,
        blockedCount: 0,
        rateLimitedCount: 0,
        p50Ms: 5,
        p95Ms: 25,
        httpBytesSaved: 100,
        screenshotBytesSaved: 200,
        llmInputTokens: 500,
        llmOutputTokens: 100,
        llmCacheReadTokens: 0,
        llmCacheWriteTokens: 0,
      },
      services: [
        {
          id: 'folder',
          enabled: true,
          state: 'running',
          activeSessions: 2,
          telemetry: {
            allowedCount: 7,
            errorCount: 0,
            blockedCount: 0,
            rateLimitedCount: 0,
            p50Ms: 3,
            p95Ms: 9,
            httpBytesSaved: 50,
            screenshotBytesSaved: 0,
            llmInputTokens: 250,
            llmOutputTokens: 50,
            llmCacheReadTokens: 100,
            llmCacheWriteTokens: 0,
          },
        },
      ],
    });

    assert.match(out, /^lmcp_paused 1$/m);
    assert.match(out, /^lmcp_pending_approvals 1$/m);
    assert.match(out, /^lmcp_active_sse_sessions 3$/m);
    assert.match(out, /^lmcp_requests_total\{service="gateway",outcome="allowed"\} 10$/m);
    assert.match(out, /^lmcp_requests_total\{service="folder",outcome="allowed"\} 7$/m);
    assert.match(out, /^lmcp_llm_tokens_total\{kind="input"\} 750$/m);
    assert.match(out, /^lmcp_llm_tokens_total\{kind="cache_read"\} 100$/m);
  });
});
