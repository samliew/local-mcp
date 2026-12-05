// @ts-check

/**
 * @typedef {Object} TelemetrySnapshot
 * @property {number} sampleCount
 * @property {number} p50Ms
 * @property {number} p95Ms
 * @property {number} httpBytesBefore
 * @property {number} httpBytesAfter
 * @property {number} httpBytesSaved
 * @property {number} screenshotBytesSaved
 * @property {number} totalBytesSaved
 * @property {number} sessionsRecovered
 * @property {Array<{ tool: string, count: number }>} topTools
 */

/**
 * Computes the `p`th percentile (0..1) from an unsorted numeric array.
 *
 * @param {number[]} values
 * @param {number} p
 * @returns {number}
 */
function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[idx]);
}

/**
 * Tracks proxy performance metrics: p50/p95 latencies, HTTP compression & screenshot savings,
 * per-tool invocation counts, and auto-recovered stale MCP sessions.
 */
export class TelemetryTracker {
  /**
   * @param {number} [maxLatencySamples]
   */
  constructor(maxLatencySamples = 400) {
    this.maxLatencySamples = maxLatencySamples;
    /** @type {number[]} */
    this._latencies = [];
    /** @type {Map<string, number>} */
    this._toolCounts = new Map();
    this._httpBytesBefore = 0;
    this._httpBytesAfter = 0;
    this._screenshotBytesSaved = 0;
    this._sessionsRecovered = 0;
  }

  /**
   * Records a completed request's latency and optional tool name.
   *
   * @param {number} durationMs
   * @param {string | null} [toolName]
   */
  recordRequest(durationMs, toolName = null) {
    const clean = Math.max(0, Math.round(durationMs));
    this._latencies.push(clean);
    if (this._latencies.length > this.maxLatencySamples) {
      this._latencies.shift();
    }
    if (toolName && (this._toolCounts.has(toolName) || this._toolCounts.size < 200)) {
      this._toolCounts.set(toolName, (this._toolCounts.get(toolName) ?? 0) + 1);
    }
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
   */
  recordScreenshotSavings(savedBytes) {
    this._screenshotBytesSaved += Math.max(0, savedBytes);
  }

  /**
   * Increments the auto-recovered stale MCP session counter.
   */
  recordSessionRecovered() {
    this._sessionsRecovered++;
  }

  /**
   * Returns a snapshot of performance metrics for the local dashboard.
   *
   * @returns {TelemetrySnapshot}
   */
  getSnapshot() {
    const httpBytesSaved = Math.max(0, this._httpBytesBefore - this._httpBytesAfter);
    const topTools = [...this._toolCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([tool, count]) => ({ tool, count }));

    return {
      sampleCount: this._latencies.length,
      p50Ms: percentile(this._latencies, 0.5),
      p95Ms: percentile(this._latencies, 0.95),
      httpBytesBefore: this._httpBytesBefore,
      httpBytesAfter: this._httpBytesAfter,
      httpBytesSaved,
      screenshotBytesSaved: this._screenshotBytesSaved,
      totalBytesSaved: httpBytesSaved + this._screenshotBytesSaved,
      sessionsRecovered: this._sessionsRecovered,
      topTools,
    };
  }
}
