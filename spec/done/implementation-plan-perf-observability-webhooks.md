# Implementation Plan: Performance, Observability, Resumable SSE & Inbound Automation Webhooks

**Target Repo:** `samliew/local-mcp` (Node.js `>=22.13.0` ESM, `// @ts-check`)  
**Status:** Proposed (Ready for Review)

## Goal Description

Deliver 7 high-ROI usability, performance, observability, and automation improvements across `local-mcp` while preserving all existing security boundaries (loopback isolation, SSRF guards, fail-closed unattended writes, Secret Guard, and `0o600` credential files):

1. **`turndown-plugin-gfm` in `web-tools.js`**: Preserve GitHub Flavored Markdown tables, strikethrough, and task lists during `web_fetch` extraction.
2. **Dynamic compression tuning & `ETag` on dashboard routes**: Add `BROTLI_PARAM_MODE: TEXT` + async Brotli (quality 4) / Gzip compression to static assets (`serveCachedStaticAsset`), SSR HTML (`sendCompressedHtml`), and hot read-only dashboard JSON routes (`/api/status`, `/api/docs`, `/api/telemetry/*`, `/api/audit`) with weak `ETag` / `If-None-Match` (`304 Not Modified`) support.
3. **ARIA snapshot unified-diff mode in `browser-agent.js`**: Reduce multi-step `browser_run_task` LLM input tokens by sending compact unified diffs (via already-installed `diff`) on subsequent turns while keeping full `lastSnapshot` intact for `findNodeByRef()` and `isSnapshotSparseForVision()`.
4. **Prompt-caching headers + token usage tracking in `llm-providers.js`**: Emit Anthropic `cache_control: { type: 'ephemeral' }` breakpoints on system prompts and tool definitions, parse `usage` / `usageMetadata` across OpenAI, Anthropic, and Gemini/Vertex protocols, and surface cumulative token/cache-hit stats in `TelemetryTracker` and `AuditStore`.
5. **Resumable SSE `EventStore` (`Last-Event-ID`) in `mcp-transport.js`**: Assign monotonic event IDs to SSE frames, buffer recent per-session events in a bounded ring buffer (`SseEventStore`), and replay missed frames on reconnect when `Last-Event-ID` is supplied on `GET /<svc>/mcp` and `GET /mcp`.
6. **`uplot` latency/throughput charts + `/metrics` Prometheus endpoint**: Replace hand-drawn `<canvas>` charts on `/` with bundled `uplot` interactive time-series charts (zoom/hover/legend) and expose a loopback-only `GET /metrics` Prometheus text exposition endpoint on `DashboardServer`.
7. **Inbound HMAC webhook trigger for `local-automation`**: Add an opt-in per-workflow HMAC-SHA256-verified webhook trigger (`POST /automation/hook/:workflowId`) on `GatewayServer` with replay-window timestamp validation, IP rate limiting, write-only `0o600` secrets, and fail-closed `allowUnattendedWrite` / `ApprovalQueue` enforcement.

---

## User Review Required

> [!IMPORTANT]
> **New Runtime Dependencies (2 lightweight packages):**
> - `turndown-plugin-gfm` — GFM tables/strikethrough/task-list rules for `turndown` in `src/local-folder/tools/web-tools.js`.
> - `uplot` — ~50 KB canvas time-series charting library bundled via `scripts/build-assets.mjs` into `src/shared/dist/uplot.bundle.js` + `src/shared/css/dist/uplot.css` (same pattern as `idiomorph` and `xterm`).
>
> No Prometheus client library is needed: `/metrics` will use a zero-dependency, spec-compliant Prometheus text format 0.0.4 serializer in `src/shared/metrics-exporter.js`.

> [!WARNING]
> **Security Boundary for Inbound Webhooks (`POST /automation/hook/:workflowId`):**
> - Exposed on `GatewayServer` (`127.0.0.1:8932`, reachable via tunnel when enabled) so external CI/GitHub/monitoring systems can invoke local workflows **without** sharing a Master Keyring key or OAuth token.
> - **Fail-closed defaults**: Webhooks are disabled per workflow (`webhook.enabled: false`). Any workflow with write steps requires explicit `webhook.allowUnattendedWrite: true` (matching `CronScheduler`'s `allowUnattendedWrite` invariant) or is rejected with `403` when no interactive operator approval is enabled.
> - **Replay & brute-force protection**: Requires `X-LMCP-Signature: sha256=<hex>` (or GitHub-compatible `X-Hub-Signature-256`) verified with `crypto.timingSafeEqual` over raw body bytes; optional `X-LMCP-Timestamp` rejects skew > 300s; failed signatures count toward `GatewayServer`'s `RateLimiter`.

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph Gateway["GatewayServer (127.0.0.1:8932)"]
    MCP["/(mcp|sse|messages) & /<svc>/*"] --> SSE["McpSseSessionManager + SseEventStore (Last-Event-ID)"]
    Hook["POST /automation/hook/:workflowId"] --> HMAC["HMAC-SHA256 + Timestamp + RateLimiter"]
    HMAC --> Auto["LocalAutomationService -> WorkflowRunner (trigger: 'webhook')"]
  end

  subgraph Dashboard["DashboardServer (127.0.0.1:8933, Loopback/LAN)"]
    Assets["/assets/* (ETag + pre-compressed br/gzip)"]
    Views["HTML & /api/* (async br q=4 / gzip + weak ETag 304)"]
    UPlot["uplot.bundle.js + uplot.css (Latency/Throughput Charts)"]
    Prom["GET /metrics (Prometheus 0.0.4, Loopback-only)"]
  end

  subgraph Services["Service Enhancements"]
    Web["local-folder/web-tools.js (+ turndown-plugin-gfm)"]
    Browser["local-browser/browser-agent.js (ARIA unified-diff mode)"]
    LLM["shared/llm-providers.js (Prompt caching + token usage)"]
  end
```

---

## Proposed Changes

### Phase 1: `turndown-plugin-gfm` in `web-tools.js`

#### [MODIFY] [package.json](file:///home/antigravity/samliew/local-mcp/package.json)
- Add `"turndown-plugin-gfm"` to `dependencies` (and `"@types/turndown-plugin-gfm"` if needed, or local JSDoc cast in `web-tools.js`).

#### [MODIFY] [web-tools.js](file:///home/antigravity/samliew/local-mcp/src/local-folder/tools/web-tools.js)
- Import `turndown-plugin-gfm` via default-import interop (`import turndownPluginGfm from 'turndown-plugin-gfm'`) with a local JSDoc cast so ESM runtime and `// @ts-check` pass cleanly, then register `turndown.use(gfm)` right after constructing `TurndownService` (lines 12–17).
- Ensure tables, `<del>`/`<s>`, and `<input type="checkbox">` task lists convert cleanly to GFM without breaking existing `<script>`/`<style>` stripping or fallback `htmlToText()`.

---

### Phase 2: Dynamic Compression Tuning (Brotli q=4 / Async) + `ETag` on Dashboard Routes

#### [MODIFY] [http-utils.js](file:///home/antigravity/samliew/local-mcp/src/shared/http-utils.js)
- Add shared async compression helper `compressPayload(raw, acceptEncoding, opts)` supporting:
  - `BROTLI_PARAM_QUALITY: 4`, `BROTLI_PARAM_MODE: BROTLI_MODE_TEXT` (for JSON/HTML/CSS/JS/text), `BROTLI_PARAM_SIZE_HINT: raw.length`
  - `gzipAsync(raw, { level: 6 })` fallback
- Add `computeWeakEtag(buf)` (`W/"<sha256-16hex>"`) and `matchesIfNoneMatch(req, etag)` (handling comma-separated ETag lists and `*`).
- Extend `sendCompressedJson(req, res, statusCode, payload, opts)` with optional `etag?: boolean` (when `true`, overrides `cache-control` to `private, no-cache` so browsers perform conditional revalidation, computes weak `ETag` from the uncompressed UTF-8 buffer before compressing, and returns `304 Not Modified` with `etag`, `cache-control: private, no-cache`, and `vary: Accept-Encoding` on match). Also add `readBoundedRawBody(req, maxBytes, opts)` returning a raw `Buffer` for exact HMAC verification.
- Add `sendCompressedHtml(req, res, statusCode, html, opts)` with CSP/security headers, optional weak `ETag` / `304`, and async Brotli/Gzip compression.

#### [MODIFY] [dashboard-server.js](file:///home/antigravity/samliew/local-mcp/src/shared/dashboard-server.js)
- Upgrade `serveCachedStaticAsset()` (lines 45–88) to emit weak ETags (`W/"<hash>"`), use `matchesIfNoneMatch()` (comma-separated & weak RFC 9110 comparison), cache pre-compressed `{ br, gzip }` variants lazily per `mtimeMs`/`size` alongside `body` and `etag`, and always send `Vary: Accept-Encoding` on both `200` and `304` responses.
- Update `sendHtml()` (line 628) to accept `req` and use `sendCompressedHtml()` (or keep `sendHtml(res, ...)` backward-compatible and add `sendDashboardHtml(req, res, statusCode, html)`).
- Switch large read-only JSON routes (`/api/status`, `/api/docs`, `/api/telemetry/history`, `/api/telemetry/tools`, `/api/audit`, `/api/automation/workflows`) to `sendCompressedJson(req, res, 200, payload, { etag: true })`, while keeping `cache-control: no-store` (no `ETag`) on secret-bearing routes such as `/api/keys`, and `await` all async `sendCompressedHtml()` call sites.

---

### Phase 3: ARIA Snapshot Unified-Diff Mode in `browser-agent.js`

#### [MODIFY] [browser-agent.js](file:///home/antigravity/samliew/local-mcp/src/local-browser/browser-agent.js)
- Import `{ createTwoFilesPatch }` from `'diff'` (already in `package.json`).
- Add pure exported helper `buildAriaSnapshotDelta(prevSnapshot, nextSnapshot, opts)`:
  - Returns `{ mode: 'unchanged' | 'diff' | 'full', text: string, savedChars: number }`.
  - If `prevSnapshot === nextSnapshot`, returns `{ mode: 'unchanged', text: '(Page ARIA snapshot unchanged since previous step.)', savedChars: nextSnapshot.length }`.
  - Otherwise generates unified diff with `context: 2` (stripping file headers) via `createTwoFilesPatch`.
  - Falls back to `{ mode: 'full', text: nextSnapshot, savedChars: 0 }` when `prevSnapshot` is empty, `diffText.length >= nextSnapshot.length * 0.7`, or `forceFull` is true (e.g., right after conversation history truncation/splicing so the model never loses its baseline).
- In `browser_run_task` (lines 3336–3365):
  - Track `let lastSentSnapshot = ''`.
  - Perform the `MAX_CONVERSATION_MESSAGES` splice check **before** calling `buildAriaSnapshotDelta()` (checking `conversation.length + 1 > MAX_CONVERSATION_MESSAGES`), and pass `forceFull: true` on Step 1, whenever a splice occurs, or whenever the page URL changes between steps so cumulative diffs never drift or lose their baseline.
  - On Steps >= 2, compute `buildAriaSnapshotDelta(lastSentSnapshot, lastSnapshot)` and inject `STEP ${step}/${maxSteps} SNAPSHOT DIFF (relative to prior step):` when `mode === 'diff'`, or `STEP ${step}/${maxSteps} SNAPSHOT:` when `mode === 'full'` / `'unchanged'`.
  - Always keep `lastSnapshot` as the **full** compacted snapshot so `findNodeByRef()`, `isSnapshotSparseForVision()`, and `formatOutcome()` remain 100% accurate.
  - Record `snapshotDiffHits` / `snapshotCharsSaved` in telemetry (optional additive counters).

---

### Phase 4: Prompt-Caching Headers + Token Usage Tracking in `llm-providers.js`

#### [MODIFY] [llm-providers.js](file:///home/antigravity/samliew/local-mcp/src/shared/llm-providers.js)
- Extend `LlmCompletionResponse` JSDoc typedef (lines 117–127) with optional `usage?: LlmTokenUsage`:
  ```js
  /**
   * @typedef {Object} LlmTokenUsage
   * @property {number} inputTokens
   * @property {number} outputTokens
   * @property {number} cacheReadTokens
   * @property {number} cacheWriteTokens
   * @property {number} totalTokens
   */
  ```
- Extend `LlmCompletionRequest` with optional `enablePromptCache?: boolean` (default `true` for multi-turn agent loops).
- **Anthropic (`_callAnthropicProtocol`, lines 1428–1551)**:
  - When `request.enablePromptCache !== false`:
    - Send `body.system` as `[{ type: 'text', text: request.systemPrompt, cache_control: { type: 'ephemeral' } }]` (when `systemPrompt` is >= 1024 chars or tools are present).
    - Attach `cache_control: { type: 'ephemeral' }` to the last tool in `body.tools`.
    - Attach `cache_control: { type: 'ephemeral' }` to the last non-empty block of the stable prefix (e.g., Turn 1 `TASK` user message when `messages.length >= 3`), capping total breakpoints at <= 3 and never tagging empty text blocks.
  - Parse `parsed.usage` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) into `LlmTokenUsage`.
- **OpenAI-compatible (`_callOpenAiCompatible`, lines 1089–1252)**:
  - Parse `parsed.usage` (`prompt_tokens`, `completion_tokens`, `prompt_tokens_details?.cached_tokens`, `total_tokens`) via a defensive `normalizeTokenUsage()` helper (`Math.max(0, Number(v) || 0)`) so local OpenAI-compatible servers never produce `NaN`.
  - Keep system prompt + tool definitions in deterministic order for automatic OpenAI/DeepSeek/OpenRouter prefix caching.
- **Gemini / Vertex (`_callGeminiProtocol`, lines 1262–1418)**:
  - Parse `parsed.usageMetadata` (`promptTokenCount`, `candidatesTokenCount`, `cachedContentTokenCount`, `totalTokenCount`) into `LlmTokenUsage`.
- Propagate `usage` through `_executeCandidate()` and `complete()`.

#### [MODIFY] [telemetry.js](file:///home/antigravity/samliew/local-mcp/src/shared/telemetry.js) & [task-agent-runner.js](file:///home/antigravity/samliew/local-mcp/src/shared/task-agent-runner.js)
- Add `recordLlmUsage(usage)` to `TelemetryTracker` tracking `llmInputTokens`, `llmOutputTokens`, `llmCacheReadTokens`, `llmCacheWriteTokens` in `TelemetrySnapshot`.
- Call `telemetry?.recordLlmUsage(resp.usage)` in `task-agent-runner.js` and `browser-agent.js` whenever `resp.usage` is present.

---

### Phase 5: Resumable SSE `EventStore` (`Last-Event-ID`) in `mcp-transport.js`

#### [MODIFY] [mcp-transport.js](file:///home/antigravity/samliew/local-mcp/src/shared/mcp-transport.js)
- Add `SseEventStore` class:
  - Bounded per-session ring buffer (`maxEventsPerSession = 200`, `maxSessions = 256`, `ttlMs = 15 * 60_000`) storing `{ id: string, frame: string, at: number }`.
  - `append(sessionId, eventName, payload)` → assigns monotonic event ID `${sessionId}:${seq}`, builds `id: ${eventId}\nevent: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`, stores in ring buffer, and returns `{ eventId, frame }`.
  - `getEventsAfter(sessionId, lastEventId)` → verifies `lastEventId.startsWith(`${sessionId}:`)` and returns ordered frames strictly after `lastEventId` (or `null` if unknown/evicted), retaining per-session `owner` inside `SseEventStore` across socket disconnects (until TTL or `DELETE /mcp`) so ownership verification remains fail-closed.
  - `deleteSession(sessionId)` and periodic TTL pruning.
- Integrate `SseEventStore` into `McpSseSessionManager`:
  - Route `sendMessage()`, `sendFrame()`, and `broadcastMessage()` through `SseEventStore` so all session notifications receive `id:` tags and are buffered for replay.
  - `broadcastMessage(payload)` assigns per-session IDs via `SseEventStore` when enabled so reconnecting clients can resume broadcasts.
  - `replaySince(sessionId, lastEventId, res)` writes missed frames upon reconnect and returns the count replayed.
  - Retain `SseEventStore` buffer briefly after `remove(sessionId)` (until TTL or explicit `DELETE /mcp`) so a dropped tunnel connection can reconnect with `Mcp-Session-Id` + `Last-Event-ID`!

#### [MODIFY] [mcp-service-base.js](file:///home/antigravity/samliew/local-mcp/src/shared/mcp-service-base.js) & [unified-mcp.js](file:///home/antigravity/samliew/local-mcp/src/shared/unified-mcp.js)
- On `GET /<svc>/mcp` (and `GET /mcp`) with `Accept: text/event-stream`:
  - Check `req.headers['mcp-session-id']` and `req.headers['last-event-id']`.
  - Verify `callerIdentity` matches stored session owner (fail-closed: never replay another caller's events).
  - Re-attach the stream under the existing `sessionId` and call `this._sseManager.replaySince(sessionId, lastEventId, res)`.
- On `DELETE /<svc>/mcp` (and `DELETE /mcp`): clear the session's `SseEventStore` buffer (after verifying ownership).

---

### Phase 6: `uplot` Latency/Throughput Charts + `/metrics` Prometheus Endpoint

#### [MODIFY] [package.json](file:///home/antigravity/samliew/local-mcp/package.json) & [scripts/build-assets.mjs](file:///home/antigravity/samliew/local-mcp/scripts/build-assets.mjs)
- Add `"uplot"` to `dependencies`.
- Add `src/shared/uplot-client.js` (exposing `window.uPlot = uPlot`), bundle via `buildUplotAssets()` in `scripts/build-assets.mjs` into `src/shared/dist/uplot.bundle.js`, and copy `node_modules/uplot/dist/uPlot.min.css` to `src/shared/css/dist/uplot.css`.
- Verify `build:check` validates both outputs.

#### [NEW] [metrics-exporter.js](file:///home/antigravity/samliew/local-mcp/src/shared/metrics-exporter.js)
- Zero-dependency Prometheus text exposition format (`text/plain; version=0.0.4; charset=utf-8`) generator `formatPrometheusMetrics(snapshot)`:
  - Process metrics: `lmcp_uptime_seconds`, `lmcp_process_resident_memory_bytes`, `lmcp_process_heap_used_bytes`.
  - Gateway & service status: `lmcp_service_enabled{service="..."}`, `lmcp_service_state{service="...",state="..."}`, `lmcp_paused`.
  - Request/latency/error counters & gauges per service: `lmcp_requests_total{service="...",outcome="..."}`, `lmcp_latency_ms{service="...",quantile="0.5|0.95"}`, `lmcp_bytes_saved_total{service="...",kind="http|screenshot"}`.
  - LLM token metrics: `lmcp_llm_tokens_total{kind="input|output|cache_read|cache_write"}`.
  - Approval queue & SSE sessions: `lmcp_pending_approvals`, `lmcp_active_sse_sessions`.
  - Safe label escaping (`\`, `"`, `\n`).

#### [MODIFY] [dashboard-server.js](file:///home/antigravity/samliew/local-mcp/src/shared/dashboard-server.js), [api-docs-catalog.js](file:///home/antigravity/samliew/local-mcp/src/shared/api-docs-catalog.js), [shared-dashboard-view.js](file:///home/antigravity/samliew/local-mcp/src/shared/shared-dashboard-view.js) & [common.scss](file:///home/antigravity/samliew/local-mcp/src/shared/css/common.scss)
- Serve `/assets/uplot.bundle.js` and `/assets/uplot.css` via `serveCachedStaticAsset()`.
- Add `GET /metrics` route on `DashboardServer` explicitly gated by `isLoopbackIp(normalizeIp(req.socket?.remoteAddress || ''))` (`403` to LAN clients even when `allowLan` is enabled; never mounted on `GatewayServer`; documented in `api-docs-catalog.js` so CI route-parity test passes).
- Upgrade `renderTelemetryCharts()` in `shared-dashboard-view.js` to render two interactive `uPlot` charts (Calls/Errors throughput + Avg/Max latency) with dark-mode styling in `common.scss`, module-scoped instance + `ResizeObserver` cleanup on `lmcp:view-refreshed`, and zero-width guard when the Overview tab is hidden (`clientWidth === 0`), re-fitting on tab activation.

---

### Phase 7: Inbound HMAC Webhook Trigger for `local-automation`

#### [MODIFY] [schema.js](file:///home/antigravity/samliew/local-mcp/src/local-automation/schema.js)
- Add `WorkflowWebhookSchema`:
  ```js
  export const WorkflowWebhookSchema = z.object({
    enabled: z.boolean().default(false),
    allowUnattendedWrite: z.boolean().default(false),
    maxPayloadBytes: z.number().int().min(1024).max(262_144).default(65_536),
    maxSkewSeconds: z.number().int().min(30).max(3600).default(300),
    requireTimestamp: z.boolean().default(false),
    notifyOn: z.enum(['never', 'failure', 'always']).default('failure'),
  });
  ```
- Add optional `webhook: WorkflowWebhookSchema.nullable().optional()` to `WorkflowDefinitionSchema`.
- Add `'webhook'` to `WorkflowRunRecord['trigger']` union (`'manual' | 'mcp' | 'cron' | 'rest' | 'webhook'`).

#### [NEW] [webhook-trigger.js](file:///home/antigravity/samliew/local-mcp/src/local-automation/webhook-trigger.js)
- `WebhookSecretStore`: stores per-workflow HMAC secrets in `~/.local-mcp/automation/webhook-secrets.json` (`0o600`, atomic temp+rename, never exposed in workflow YAML or public APIs; supports `generateSecret(workflowId)`, `hasSecret(workflowId)`, `verifySignature(workflowId, rawBodyBuf, signatureHeader, timestampHeader, opts)`, `deleteSecret(workflowId)`).
- Signature verification:
  - Supports `X-LMCP-Signature: sha256=<hex>` and GitHub-compatible `X-Hub-Signature-256: sha256=<hex>`.
  - If `X-LMCP-Timestamp` is present (or `requireTimestamp: true`), validates Unix epoch seconds within `±maxSkewSeconds` and computes HMAC over `${timestamp}.${rawBody}` (or raw body when timestamp header is absent and optional).
  - Uses `crypto.timingSafeEqual` on equal-length digest buffers.
- `handleInboundWebhook(req, res, workflowId, deps)`:
  - Mounted on `GatewayServer` ahead of Bearer/OAuth auth immediately after `isPaused()` (`503`) and IP `RateLimiter` (`429`); reads raw `Buffer` bytes via `readBoundedRawBody()` (`maxPayloadBytes`, `413`), verifies HMAC-SHA256 over raw bytes (with bounded 5-minute TTL deduplication for `X-Hub-Delivery` / timestamp+digest replay mitigation), and returns a uniform `401` + rate-limiter strike on invalid signature or missing/disabled webhook to prevent workflow-ID enumeration.
  - Enforces fail-closed write policy: if `analyzeWorkflow(wf).writeSteps.length > 0 && !wf.webhook.allowUnattendedWrite`, rejects with `403` and logs an audit entry.
  - Dispatches `workflowRunner.run(wf, { inputs, trigger: 'webhook', triggerMeta: { headers, receivedAt }, ... })` (matching the 2-argument `run(workflow, opts)` signature; extending `workflow-runner.js` unattended write grant from `cron` to `webhook` only when `allowUnattendedWrite === true`) asynchronously (`202 Accepted`) or synchronously when `?sync=1` is requested (bounded by `30s`). Also clean up `webhook-secrets.json` entries when deleting a workflow in `WorkflowStore`.

#### [MODIFY] [service.js](file:///home/antigravity/samliew/local-mcp/src/local-automation/service.js), [workflow-runner.js](file:///home/antigravity/samliew/local-mcp/src/local-automation/workflow-runner.js), [gateway-server.js](file:///home/antigravity/samliew/local-mcp/src/shared/gateway-server.js), [dashboard-server.js](file:///home/antigravity/samliew/local-mcp/src/shared/dashboard-server.js), [dashboard-view.js](file:///home/antigravity/samliew/local-mcp/src/local-automation/dashboard-view.js), [api-docs-catalog.js](file:///home/antigravity/samliew/local-mcp/src/shared/api-docs-catalog.js) & [secret-guard.js](file:///home/antigravity/samliew/local-mcp/src/local-folder/secret-guard.js)
- Block `webhook-secrets.json` in `secret-guard.js`.
- Mount `POST /automation/hook/:workflowId` on `GatewayServer` (routed before the `404` fallback, delegating to `LocalAutomationService.handleWebhookRequest()`).
- Add loopback dashboard API endpoints (`POST /api/automation/workflows/:id/webhook-secret/rotate`, `DELETE /api/automation/workflows/:id/webhook-secret`) and document them in `api-docs-catalog.js`.
- Update `/automation` dashboard (`src/local-automation/dashboard-view.js`) to display masked webhook URL, secret configured badge, one-time copyable rotated secret modal, and webhook config toggle.

---

## Verification Plan

### Automated Tests
1. **Unit & Security Tests** (using `node:test`, `// @ts-check`):
   - `tests/local-folder/web-tools.test.js`: GFM tables, strikethrough, and task-list Markdown conversion via `extractReadableContent()`.
   - `tests/shared/http-utils.test.js` & `tests/shared/dashboard-server.test.js`: `sendCompressedJson` / `sendCompressedHtml` Brotli q=4 & Gzip compression, weak `ETag` `304 Not Modified`, and pre-compressed static asset serving.
   - `tests/local-browser/browser-agent.test.js`: `buildAriaSnapshotDelta()` (`unchanged`, `diff`, `full` fallback on >=70% churn or post-splice) and multi-turn `browser_run_task` full-snapshot preservation for `findNodeByRef()`.
   - `tests/shared/llm-providers.test.js`: Anthropic `cache_control` payload structure + `usage` extraction across Anthropic, OpenAI, and Gemini/Vertex protocols; `TelemetryTracker.recordLlmUsage()`.
   - `tests/shared/mcp-transport.test.js` & `tests/shared/mcp-service-base.test.js`: `SseEventStore` monotonic IDs, ring-buffer eviction, `Last-Event-ID` replay on reconnect, cross-owner replay rejection, and `DELETE /mcp` cleanup.
   - `tests/shared/metrics-exporter.test.js` & `tests/shared/dashboard-server.test.js`: Prometheus `/metrics` format validation, label escaping, loopback-only access, and `uplot` asset serving + script syntax check (`dashboard-script-syntax.test.js`).
   - `tests/local-automation/webhook-trigger.test.js`: HMAC-SHA256 verification (`X-LMCP-Signature` & `X-Hub-Signature-256`), timestamp skew rejection, oversized body `413`, rate-limiter strike on bad signature, fail-closed `allowUnattendedWrite: false` (`403`), and `202` async execution + `AuditStore` run recording.
2. **Full CI Gate**:
   ```bash
   npm run build
   npm run ci
   ```
   Verifies `build:check`, `check:invariants`, `eslint`, `prettier`, `typecheck` (`tsc --noEmit`), and `test:coverage:ci` (keeping generous headroom above `75/75/75`).

### Manual Verification
1. Start `local-mcp` locally and open `http://127.0.0.1:8933/` — verify `uPlot` throughput and latency charts render cleanly, resize responsively, and survive SSE/Idiomorph refreshes.
2. `curl -s http://127.0.0.1:8933/metrics` — verify valid Prometheus metrics output and confirm `GET /metrics` is **not** exposed on port `8932` (`GatewayServer`).
3. Inspect network response headers on `http://127.0.0.1:8933/assets/common.css` and `/api/status` — confirm `content-encoding: br` and `304 Not Modified` on repeat `If-None-Match`.
4. Rotate a workflow webhook secret on `/automation` and send a signed `curl -X POST http://127.0.0.1:8932/automation/hook/<id>` request — confirm `202 Accepted` and run appearance in Recent Runs.
