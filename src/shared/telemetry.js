// @ts-check

/**
 * @typedef {'allowed' | 'error' | 'blocked' | 'rate_limited'} TelemetryOutcome
 *
 * @typedef {Object} TelemetrySnapshot
 * @property {number} sampleCount
 * @property {number} totalRequests
 * @property {number} p50Ms
 * @property {number} p95Ms
 * @property {number} p99Ms
 * @property {number} allowedCount
 * @property {number} errorCount
 * @property {number} blockedCount
 * @property {number} rateLimitedCount
 * @property {number} cancelledRequests
 * @property {number} httpBytesBefore
 * @property {number} httpBytesAfter
 * @property {number} httpBytesSaved
 * @property {number} httpCompressionPct
 * @property {number} screenshotCount
 * @property {number} screenshotBytesBefore
 * @property {number} screenshotBytesSaved
 * @property {number} screenshotCompressionPct
 * @property {number} totalBytesSaved
 * @property {number} sessionsRecovered
 * @property {number} agentRuns
 * @property {number} agentFastPathHits
 * @property {number} agentRecipeHits
 * @property {number} agentLlmCalls
 * @property {number} agentVisionFallbacks
 * @property {number} agentHandoffs
 * @property {number} agentTimeouts
 * @property {number} llmInputTokens
 * @property {number} llmOutputTokens
 * @property {number} llmCacheReadTokens
 * @property {number} llmCacheWriteTokens
 * @property {number} snapshotDiffHits
 * @property {number} snapshotDiffMisses
 * @property {number} snapshotCharsSaved
 * @property {number} charsSaved
 * @property {number} diffHitRate
 * @property {Array<{ tool: string, count: number }>} topTools
 */

/**
 * Computes p50/p95/p99 from a sorted `Int32Array` slice in O(1).
 *
 * @param {Int32Array} sorted
 * @param {number} p
 * @returns {number}
 */
function percentileFromSorted(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

/**
 * Tracks proxy performance metrics: p50/p95/p99 latencies via a fixed-size
 * `Int32Array` ring buffer, HTTP compression & screenshot savings,
 * per-tool invocation counts, and auto-recovered stale MCP sessions.
 */
export class TelemetryTracker {
  /**
   * @param {number} [maxLatencySamples]
   */
  constructor(maxLatencySamples = 400) {
    this.maxLatencySamples = Math.max(1, Math.floor(maxLatencySamples));
    /** @type {Int32Array} */
    this._latencies = new Int32Array(this.maxLatencySamples);
    this._latencyWriteIdx = 0;
    this._latencyCount = 0;
    /** @type {Map<string, number>} */
    this._toolCounts = new Map();
    this._totalRequests = 0;
    this._allowedCount = 0;
    this._errorCount = 0;
    this._blockedCount = 0;
    this._rateLimitedCount = 0;
    this._cancelledRequests = 0;
    this._httpBytesBefore = 0;
    this._httpBytesAfter = 0;
    this._screenshotCount = 0;
    this._screenshotBytesBefore = 0;
    this._screenshotBytesSaved = 0;
    this._sessionsRecovered = 0;
    this._agentRuns = 0;
    this._agentFastPathHits = 0;
    this._agentRecipeHits = 0;
    this._agentLlmCalls = 0;
    this._agentVisionFallbacks = 0;
    this._agentHandoffs = 0;
    this._agentTimeouts = 0;
    this._llmInputTokens = 0;
    this._llmOutputTokens = 0;
    this._llmCacheReadTokens = 0;
    this._llmCacheWriteTokens = 0;
    this._snapshotDiffHits = 0;
    this._snapshotDiffMisses = 0;
    this._snapshotCharsSaved = 0;
  }

  /**
   * Records a completed request's latency, optional tool name, and optional outcome.
   *
   * @param {number} durationMs
   * @param {string | null} [toolName]
   * @param {TelemetryOutcome | null} [outcome]
   */
  recordRequest(durationMs, toolName = null, outcome = null) {
    if (Number.isFinite(durationMs)) {
      const clean = Math.min(0x7fffffff, Math.max(0, Math.round(durationMs)));
      this._latencies[this._latencyWriteIdx] = clean;
      this._latencyWriteIdx = (this._latencyWriteIdx + 1) % this.maxLatencySamples;
      if (this._latencyCount < this.maxLatencySamples) {
        this._latencyCount++;
      }
    }
    this._totalRequests++;
    if (outcome) {
      this._incrementOutcome(outcome);
    }
    if (toolName && (this._toolCounts.has(toolName) || this._toolCounts.size < 200)) {
      this._toolCounts.set(toolName, (this._toolCounts.get(toolName) ?? 0) + 1);
    }
  }

  /**
   * Records a request outcome (for blocked/rate-limited/early-exit requests without latency sampling).
   *
   * @param {TelemetryOutcome} outcome
   */
  recordOutcome(outcome) {
    this._totalRequests++;
    this._incrementOutcome(outcome);
  }

  /**
   * @param {TelemetryOutcome} outcome
   */
  _incrementOutcome(outcome) {
    if (outcome === 'allowed') this._allowedCount++;
    else if (outcome === 'error') this._errorCount++;
    else if (outcome === 'blocked') this._blockedCount++;
    else if (outcome === 'rate_limited') this._rateLimitedCount++;
  }

  /**
   * Increments the client-initiated `notifications/cancelled` counter.
   */
  recordCancelled() {
    this._cancelledRequests++;
  }

  /**
   * Records HTTP Brotli/Gzip compression savings.
   *
   * @param {number} beforeBytes
   * @param {number} afterBytes
   */
  recordHttpCompression(beforeBytes, afterBytes) {
    this._httpBytesBefore += Math.max(0, beforeBytes);
    this._httpBytesAfter += Math.max(0, afterBytes);
  }

  /**
   * Records bytes saved by `sharp` screenshot optimization.
   *
   * @param {number} savedBytes
   * @param {number} [originalBytes]
   */
  recordScreenshotSavings(savedBytes, originalBytes = 0) {
    const cleanSaved = Math.max(0, savedBytes);
    const cleanOrig = Math.max(0, originalBytes);
    if (cleanSaved > 0 || cleanOrig > 0) {
      this._screenshotCount++;
    }
    this._screenshotBytesSaved += cleanSaved;
    this._screenshotBytesBefore += cleanOrig > 0 ? cleanOrig : cleanSaved;
  }

  /**
   * Increments the auto-recovered stale MCP session counter.
   */
  recordSessionRecovered() {
    this._sessionsRecovered++;
  }

  /**
   * Records a single LLM completion call made by the browser task agent.
   *
   * @param {boolean} [usedVision]
   */
  recordAgentLlmCall(usedVision = false) {
    this._agentLlmCalls++;
    if (usedVision) {
      this._agentVisionFallbacks++;
    }
  }

  /**
   * Records a completed `browser_run_task` run and its execution path/outcome.
   *
   * @param {{
   *   status: string,
   *   executionMode?: 'deterministic_fast_path' | 'recipe_cache' | 'llm' | string,
   * }} info
   */
  recordAgentRun(info) {
    this._agentRuns++;
    if (info.executionMode === 'deterministic_fast_path') {
      this._agentFastPathHits++;
    } else if (info.executionMode === 'recipe_cache') {
      this._agentRecipeHits++;
    }
    if (info.status === 'handoff') {
      this._agentHandoffs++;
    } else if (info.status === 'timeout') {
      this._agentTimeouts++;
    }
  }

  /**
   * Records cumulative LLM token usage (input, output, cache reads, cache writes).
   *
   * @param {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number } | null | undefined} usage
   */
  recordLlmUsage(usage) {
    if (!usage || typeof usage !== 'object') return;
    const add = (/** @type {unknown} */ v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    };
    this._llmInputTokens += add(usage.inputTokens);
    this._llmOutputTokens += add(usage.outputTokens);
    this._llmCacheReadTokens += add(usage.cacheReadTokens);
    this._llmCacheWriteTokens += add(usage.cacheWriteTokens);
  }

  /**
   * Records an ARIA snapshot diff hit and characters saved vs. sending a full snapshot.
   *
   * @param {number} savedChars
   */
  recordSnapshotDiff(savedChars) {
    this._snapshotDiffHits++;
    const n = Number(savedChars);
    if (Number.isFinite(n) && n > 0) {
      this._snapshotCharsSaved += Math.round(n);
    }
  }

  /**
   * Records a snapshot diff miss (e.g. missing baseline, navigation, or >60% change fallback).
   */
  recordSnapshotDiffMiss() {
    this._snapshotDiffMisses++;
  }

  /**
   * Returns a snapshot of performance metrics for the local dashboard.
   *
   * @returns {TelemetrySnapshot}
   */
  getSnapshot() {
    const httpBytesSaved = Math.max(0, this._httpBytesBefore - this._httpBytesAfter);
    const httpCompressionPct =
      this._httpBytesBefore > 0 ? Math.round((httpBytesSaved / this._httpBytesBefore) * 100) : 0;
    const screenshotCompressionPct =
      this._screenshotBytesBefore > 0
        ? Math.min(100, Math.round((this._screenshotBytesSaved / this._screenshotBytesBefore) * 100))
        : 0;
    const topTools = [...this._toolCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([tool, count]) => ({ tool, count }));

    const sortedLatencies =
      this._latencyCount > 0 ? this._latencies.slice(0, this._latencyCount).sort() : new Int32Array(0);

    return {
      sampleCount: this._latencyCount,
      totalRequests: this._totalRequests,
      p50Ms: percentileFromSorted(sortedLatencies, 0.5),
      p95Ms: percentileFromSorted(sortedLatencies, 0.95),
      p99Ms: percentileFromSorted(sortedLatencies, 0.99),
      allowedCount: this._allowedCount,
      errorCount: this._errorCount,
      blockedCount: this._blockedCount,
      rateLimitedCount: this._rateLimitedCount,
      cancelledRequests: this._cancelledRequests,
      httpBytesBefore: this._httpBytesBefore,
      httpBytesAfter: this._httpBytesAfter,
      httpBytesSaved,
      httpCompressionPct,
      screenshotCount: this._screenshotCount,
      screenshotBytesBefore: this._screenshotBytesBefore,
      screenshotBytesSaved: this._screenshotBytesSaved,
      screenshotCompressionPct,
      totalBytesSaved: httpBytesSaved + this._screenshotBytesSaved,
      sessionsRecovered: this._sessionsRecovered,
      agentRuns: this._agentRuns,
      agentFastPathHits: this._agentFastPathHits,
      agentRecipeHits: this._agentRecipeHits,
      agentLlmCalls: this._agentLlmCalls,
      agentVisionFallbacks: this._agentVisionFallbacks,
      agentHandoffs: this._agentHandoffs,
      agentTimeouts: this._agentTimeouts,
      llmInputTokens: this._llmInputTokens,
      llmOutputTokens: this._llmOutputTokens,
      llmCacheReadTokens: this._llmCacheReadTokens,
      llmCacheWriteTokens: this._llmCacheWriteTokens,
      snapshotDiffHits: this._snapshotDiffHits,
      snapshotDiffMisses: this._snapshotDiffMisses,
      snapshotCharsSaved: this._snapshotCharsSaved,
      charsSaved: this._snapshotCharsSaved,
      diffHitRate:
        this._snapshotDiffHits + this._snapshotDiffMisses > 0
          ? Math.round((this._snapshotDiffHits / (this._snapshotDiffHits + this._snapshotDiffMisses)) * 100)
          : 0,
      topTools,
    };
  }
}
