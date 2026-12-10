// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TelemetryTracker } from '../../src/shared/telemetry.js';

describe('TelemetryTracker', () => {
  it('tracks request latencies, outcomes, cancellations, compression, screenshots, sessions, and agent runs', () => {
    const tracker = new TelemetryTracker(10);

    tracker.recordRequest(50, 'browser_navigate', 'allowed');
    tracker.recordRequest(150, 'browser_click', 'error');
    tracker.recordOutcome('blocked');
    tracker.recordOutcome('rate_limited');
    tracker.recordCancelled();
    tracker.recordSessionRecovered();
    tracker.recordHttpCompression(10_000, 2_500);
    tracker.recordScreenshotSavings(75_000, 100_000);
    tracker.recordAgentLlmCall(false);
    tracker.recordAgentLlmCall(true);
    tracker.recordAgentRun({ status: 'completed', executionMode: 'deterministic_fast_path' });
    tracker.recordAgentRun({ status: 'completed', executionMode: 'recipe_cache' });
    tracker.recordAgentRun({ status: 'handoff', executionMode: 'llm' });
    tracker.recordAgentRun({ status: 'timeout', executionMode: 'llm' });

    const snap = tracker.getSnapshot();
    assert.equal(snap.sampleCount, 2);
    assert.equal(snap.totalRequests, 4);
    assert.equal(snap.p50Ms, 50);
    assert.equal(snap.p95Ms, 150);
    assert.equal(snap.allowedCount, 1);
    assert.equal(snap.errorCount, 1);
    assert.equal(snap.blockedCount, 1);
    assert.equal(snap.rateLimitedCount, 1);
    assert.equal(snap.cancelledRequests, 1);
    assert.equal(snap.sessionsRecovered, 1);
    assert.equal(snap.httpBytesSaved, 7_500);
    assert.equal(snap.httpCompressionPct, 75);
    assert.equal(snap.screenshotCount, 1);
    assert.equal(snap.screenshotBytesBefore, 100_000);
    assert.equal(snap.screenshotBytesSaved, 75_000);
    assert.equal(snap.screenshotCompressionPct, 75);
    assert.equal(snap.totalBytesSaved, 82_500);
    assert.equal(snap.agentRuns, 4);
    assert.equal(snap.agentFastPathHits, 1);
    assert.equal(snap.agentRecipeHits, 1);
    assert.equal(snap.agentLlmCalls, 2);
    assert.equal(snap.agentVisionFallbacks, 1);
    assert.equal(snap.agentHandoffs, 1);
    assert.equal(snap.agentTimeouts, 1);
    assert.deepEqual(snap.topTools, [
      { tool: 'browser_navigate', count: 1 },
      { tool: 'browser_click', count: 1 },
    ]);
  });
});
