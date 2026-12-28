// @ts-check
import crypto from 'node:crypto';

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

/**
 * @typedef {Object} TraceContext
 * @property {string} version
 * @property {string} traceId
 * @property {string} parentId
 * @property {string} traceFlags
 * @property {string} [tracestate]
 */

/**
 * Parses a W3C `traceparent` header or MCP `_meta.traceparent` value (`SEP-414`).
 *
 * @param {unknown} rawTraceparent
 * @param {unknown} [rawTracestate]
 * @returns {TraceContext | null}
 */
export function parseTraceContext(rawTraceparent, rawTracestate = undefined) {
  if (typeof rawTraceparent !== 'string') return null;
  const m = TRACEPARENT_RE.exec(rawTraceparent.trim());
  if (!m) return null;
  const [, version, traceId, parentId, traceFlags] = m;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentId)) return null;
  return {
    version: version.toLowerCase(),
    traceId: traceId.toLowerCase(),
    parentId: parentId.toLowerCase(),
    traceFlags: traceFlags.toLowerCase(),
    ...(typeof rawTracestate === 'string' && rawTracestate.trim() ? { tracestate: rawTracestate.trim() } : {}),
  };
}

/**
 * Creates a child span context (reusing `parent.traceId` when valid, or minting a new 128-bit trace ID).
 *
 * @param {TraceContext | null} parent
 * @returns {{ traceId: string, spanId: string, parentSpanId: string | null, traceparent: string, tracestate?: string }}
 */
export function startChildSpanContext(parent) {
  const traceId = parent?.traceId ?? crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');
  const flags = parent?.traceFlags ?? '01';
  return {
    traceId,
    spanId,
    parentSpanId: parent?.parentId ?? null,
    traceparent: `00-${traceId}-${spanId}-${flags}`,
    ...(parent?.tracestate ? { tracestate: parent.tracestate } : {}),
  };
}

/**
 * Scrubs W3C `baggage` before forwarding `_meta` or HTTP headers to external/federated MCP servers
 * so sensitive caller baggage never leaks across trust boundaries (`SEP-414`).
 *
 * @param {Record<string, unknown>} metaOrHeaders
 * @param {string[]} [allowedBaggageKeys]
 * @returns {Record<string, unknown>}
 */
export function scrubBaggageForUpstream(metaOrHeaders, allowedBaggageKeys = []) {
  /** @type {Record<string, unknown>} */
  const out = {};
  const allowSet = new Set(allowedBaggageKeys.map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(metaOrHeaders ?? {})) {
    if (k.toLowerCase() === 'baggage') {
      if (allowSet.size > 0 && typeof v === 'string') {
        const kept = v
          .split(',')
          .map((part) => part.trim())
          .filter((part) => {
            const key = part.split('=')[0]?.trim().toLowerCase();
            return Boolean(key && allowSet.has(key));
          });
        if (kept.length > 0) out[k] = kept.join(',');
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Builds privacy-safe OTel span attributes for an MCP tool call — deliberately omitting
 * raw tool arguments and results so secrets/PII never enter telemetry traces.
 *
 * @param {{
 *   service: string,
 *   tool: string,
 *   outcome: string,
 *   durationMs: number,
 *   keyId?: string | null,
 * }} info
 * @returns {Record<string, string | number>}
 */
export function buildSafeSpanAttributes(info) {
  /** @type {Record<string, string | number>} */
  const attrs = {
    'mcp.service': String(info.service || 'unknown'),
    'mcp.tool': String(info.tool || 'unknown'),
    'mcp.outcome': String(info.outcome || 'unknown'),
    'mcp.duration_ms': Number.isFinite(info.durationMs) ? Math.round(info.durationMs * 100) / 100 : 0,
  };
  if (info.keyId) {
    attrs['mcp.key_id'] = String(info.keyId);
  }
  return attrs;
}
