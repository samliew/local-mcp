// @ts-check

/**
 * Escapes a Prometheus label value per the text exposition format 0.0.4 specification.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapePromLabel(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

/**
 * Formats a label map into `{k="v",...}` (or empty string when no labels are supplied).
 *
 * @param {Record<string, unknown>} [labels]
 * @returns {string}
 */
function formatLabels(labels) {
  if (!labels) return '';
  const entries = Object.entries(labels).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return '';
  return `{${entries.map(([k, v]) => `${k}="${escapePromLabel(v)}"`).join(',')}}`;
}

/**
 * Coerces a metric value into a finite Prometheus numeric string (defaulting to `0`).
 *
 * @param {unknown} val
 * @returns {string}
 */
function num(val) {
  const n = Number(val);
  return Number.isFinite(n) ? String(n) : '0';
}

/**
 * Serialises a `DashboardServer` status snapshot and Node.js process stats into
 * Prometheus text exposition format 0.0.4 (`text/plain; version=0.0.4; charset=utf-8`).
 *
 * @param {Record<string, unknown>} snapshot
 * @param {{ uptimeSec?: number, memUsage?: NodeJS.MemoryUsage }} [processStats]
 * @returns {string}
 */
export function formatPrometheusMetrics(snapshot, processStats = {}) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const uptimeSec =
    typeof processStats.uptimeSec === 'number' && Number.isFinite(processStats.uptimeSec)
      ? processStats.uptimeSec
      : process.uptime();
  const mem = processStats.memUsage ?? process.memoryUsage();

  /** @type {string[]} */
  const lines = [];

  /**
   * @param {string} name
   * @param {'gauge' | 'counter'} type
   * @param {string} help
   */
  const header = (name, type, help) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
  };

  /**
   * @param {string} name
   * @param {unknown} value
   * @param {Record<string, unknown>} [labels]
   */
  const sample = (name, value, labels) => {
    lines.push(`${name}${formatLabels(labels)} ${num(value)}`);
  };

  // Process metrics
  header('lmcp_uptime_seconds', 'gauge', 'Process uptime in seconds.');
  sample('lmcp_uptime_seconds', Math.round(uptimeSec * 1000) / 1000);

  header('lmcp_process_resident_memory_bytes', 'gauge', 'Resident set size (RSS) memory in bytes.');
  sample('lmcp_process_resident_memory_bytes', mem.rss);

  header('lmcp_process_heap_used_bytes', 'gauge', 'V8 heap used memory in bytes.');
  sample('lmcp_process_heap_used_bytes', mem.heapUsed);

  // Gateway pause state
  const proxyObj = s.proxy && typeof s.proxy === 'object' ? /** @type {Record<string, unknown>} */ (s.proxy) : null;
  const isPaused = Boolean(s.paused ?? proxyObj?.paused);
  header('lmcp_paused', 'gauge', 'Whether the Local MCP gateway is currently paused (1=paused, 0=active).');
  sample('lmcp_paused', isPaused ? 1 : 0);

  // Services
  const rawServices = Array.isArray(s.services) ? s.services : [];
  /** @type {Array<Record<string, unknown>>} */
  const services = rawServices.filter((item) => Boolean(item && typeof item === 'object'));

  header('lmcp_service_enabled', 'gauge', 'Whether a service is enabled (1) or disabled (0).');
  for (const svc of services) {
    const id = String(svc.id ?? 'unknown');
    sample('lmcp_service_enabled', svc.enabled ? 1 : 0, { service: id });
  }

  header('lmcp_service_state', 'gauge', 'Current lifecycle state of each service (1 for active state).');
  for (const svc of services) {
    const id = String(svc.id ?? 'unknown');
    const state = String(svc.state ?? (svc.enabled ? 'running' : 'stopped'));
    sample('lmcp_service_state', 1, { service: id, state });
  }

  // Per-service & aggregate telemetry
  /** @type {Array<{ service: string, tel: Record<string, unknown> }>} */
  const telEntries = [];
  for (const svc of services) {
    if (svc.telemetry && typeof svc.telemetry === 'object') {
      telEntries.push({
        service: String(svc.id ?? 'unknown'),
        tel: /** @type {Record<string, unknown>} */ (svc.telemetry),
      });
    }
  }
  if (s.telemetry && typeof s.telemetry === 'object' && !telEntries.some((e) => e.service === 'gateway')) {
    telEntries.push({
      service: 'gateway',
      tel: /** @type {Record<string, unknown>} */ (s.telemetry),
    });
  }

  header('lmcp_requests_total', 'counter', 'Total MCP tool/request counts per service and outcome.');
  for (const { service, tel } of telEntries) {
    sample('lmcp_requests_total', tel.allowedCount, { service, outcome: 'allowed' });
    sample('lmcp_requests_total', tel.errorCount, { service, outcome: 'error' });
    sample('lmcp_requests_total', tel.blockedCount, { service, outcome: 'blocked' });
    sample('lmcp_requests_total', tel.rateLimitedCount, { service, outcome: 'rate_limited' });
  }

  header('lmcp_latency_ms', 'gauge', 'Observed request latency percentiles in milliseconds per service.');
  for (const { service, tel } of telEntries) {
    sample('lmcp_latency_ms', tel.p50Ms, { service, quantile: '0.5' });
    sample('lmcp_latency_ms', tel.p95Ms, { service, quantile: '0.95' });
  }

  header(
    'lmcp_bytes_saved_total',
    'counter',
    'Cumulative bytes saved by HTTP compression and screenshot optimisation.'
  );
  for (const { service, tel } of telEntries) {
    sample('lmcp_bytes_saved_total', tel.httpBytesSaved, { service, kind: 'http' });
    sample('lmcp_bytes_saved_total', tel.screenshotBytesSaved, { service, kind: 'screenshot' });
  }

  // Aggregate LLM token usage across services
  let llmInput = 0;
  let llmOutput = 0;
  let llmCacheRead = 0;
  let llmCacheWrite = 0;
  for (const { tel } of telEntries) {
    llmInput += Number(tel.llmInputTokens) || 0;
    llmOutput += Number(tel.llmOutputTokens) || 0;
    llmCacheRead += Number(tel.llmCacheReadTokens) || 0;
    llmCacheWrite += Number(tel.llmCacheWriteTokens) || 0;
  }
  header('lmcp_llm_tokens_total', 'counter', 'Cumulative LLM token usage across local and cloud providers.');
  sample('lmcp_llm_tokens_total', llmInput, { kind: 'input' });
  sample('lmcp_llm_tokens_total', llmOutput, { kind: 'output' });
  sample('lmcp_llm_tokens_total', llmCacheRead, { kind: 'cache_read' });
  sample('lmcp_llm_tokens_total', llmCacheWrite, { kind: 'cache_write' });

  // Pending approvals & active SSE sessions
  const pendingApprovals = Array.isArray(s.approvals)
    ? s.approvals.length
    : Array.isArray(s.pendingApprovals)
      ? s.pendingApprovals.length
      : Number(s.pendingApprovalCount) || 0;
  header('lmcp_pending_approvals', 'gauge', 'Number of pending human-in-the-loop approval requests.');
  sample('lmcp_pending_approvals', pendingApprovals);

  let activeSse = Number(s.activeSseSessions ?? proxyObj?.activeSseSessions ?? 0) || 0;
  for (const svc of services) {
    activeSse += Number(svc.activeSessions ?? svc.sseSessions ?? 0) || 0;
  }
  header('lmcp_active_sse_sessions', 'gauge', 'Number of currently active SSE/MCP sessions.');
  sample('lmcp_active_sse_sessions', activeSse);

  return `${lines.join('\n')}\n`;
}
