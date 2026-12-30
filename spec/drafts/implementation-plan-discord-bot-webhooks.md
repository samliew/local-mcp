# Implementation Plan: Discord API Enhancements & Discord Bot Interactions / Webhook Events (Ed25519)

## Overview

Extend `local-connector` with first-class **Discord Bot receiving support** (Discord Interactions Endpoint and Discord Webhook Events API with native **Ed25519** signature verification) alongside **Discord REST API v10 Bot enhancements** (starter Saved Actions, interaction follow-up helpers, and `X-RateLimit-Reset-After` rate-limit awareness).

This plan requires **zero new runtime dependencies** — Ed25519 verification uses Node 22's built-in `node:crypto` (`crypto.createPublicKey` + `crypto.verify(null, ...)`), and inbound public HTTP routing mirrors the existing `POST /automation/hook/:workflowId` pattern in `src/shared/gateway-server.js` (so Discord's servers can reach it over Cloudflare/Tailscale tunnels without needing a `local-mcp` OAuth Bearer token).

### Goals

1. **Pluggable inbound webhook signature verification (`hmac-sha256` + `ed25519-discord`):** Verify Discord's `X-Signature-Ed25519` and `X-Signature-Timestamp` headers over the exact raw request bytes using the Discord Application's hex Ed25519 Public Key, with strict timestamp replay-window enforcement and constant-time / fail-closed rejection (`401 Unauthorized`).
2. **Public gateway inbound route (`POST /connector/hook/:connectionId`):** Receive Discord Interactions and Discord Webhook Events on the tunnel-exposed gateway server, with per-connection rate limiting, `64 KiB` raw body cap, and zero bypass when the gateway is paused.
3. **Discord protocol handshakes & 3-second ACK compliance:**
   - **Interactions Endpoint:** Return synchronous `200 OK` `{ "type": 1 }` for `PING` (`type: 1`); for slash commands, message components, and modal submits (`type: 2`, `3`, `5`), persist the event into `InboundWebhookQueue`, dispatch asynchronously via `sharedEventBus` (`connector_webhook`) to `local-automation` / agents, and immediately return `200 OK` `{ "type": 5 }` (`DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE`, configurable ephemeral flag) within Discord's 3-second timeout.
   - **Webhook Events API:** Return `204 No Content` for `PING` (`type: 0`) and `EVENT` (`type: 1`) after Ed25519 verification and enqueueing.
4. **Discord REST API v10 Bot ergonomics:** Add optional starter Saved Actions (`send-message`, `list-guild-channels`, `get-channel-messages`, `edit-interaction-reply`, `create-interaction-followup`), `applicationId` / `publicKey` metadata on Discord connections, and `X-RateLimit-Reset-After` header support in `http-client.js`.
5. **Strict security, Read-Only compliance, and full CI coverage (`>= 75%` lines/branches/functions).**

---

## Non-Goals

- Implementing a persistent **Discord WebSocket Gateway** client for passive guild chat streams (`MESSAGE_CREATE`, `GUILD_MEMBER_ADD`, voice state events). Discord's HTTP Interactions & Webhook Events endpoints cover slash commands, buttons, select menus, modals, user-installed apps, and app lifecycle webhook events; a persistent Gateway listener would be a separate future module.
- Registering Discord application slash commands automatically on startup (commands can be registered on demand via `connection_call_api` or a Saved Action against `PUT /applications/{appId}/commands`).
- Storing Discord Bot tokens outside the existing `SettingsStore` `0o600` secrets model.

---

## Design Decisions

| Area | Decision | Rationale |
| --- | --- | --- |
| Public HTTP mount point | `POST /connector/hook/:connectionId` in `src/shared/gateway-server.js` (mirroring `POST /automation/hook/:workflowId`) | Dashboard server (`127.0.0.1:8933`) is loopback-only; Discord's servers require a tunnel-exposed public HTTPS endpoint that authenticates via Ed25519 rather than `local-mcp` OAuth Bearer tokens |
| Ed25519 verification | Wrap 32-byte raw hex public key in standard 12-byte RFC 8410 SPKI DER prefix (`302a300506032b6570032100`) and verify with `crypto.verify(null, Buffer.concat([tsBuf, rawBody]), keyObj, sigBuf)` | Zero dependencies, works identically on Node 22/24 across Linux/macOS/Windows, verifies exact raw bytes before JSON parsing |
| Replay protection | Reject `X-Signature-Timestamp` older/newer than `±300s` (configurable `replayWindowSec`, default `300`) | Prevents replay of captured signed Discord requests while tolerating minor clock skew |
| Interaction 3s deadline | Default to deferred ACK (`{ type: 5 }`, optional `flags: 64` for ephemeral) after persisting & publishing to `sharedEventBus` | Workflows and LLM agents routinely take >3 seconds; deferred ACK guarantees Discord never shows "The application did not respond" |
| Cross-service boundary | Publish to `sharedEventBus` (`connector_webhook`) consumed by `AutomationEventTriggerManager` | Preserves `no-cross-service-import` invariant and reuses existing concurrency caps and `allowUnattendedWrite` guardrails |
| Raw body integrity | Read raw `Buffer` before JSON parsing; never re-serialize parsed JSON for signature verification | Re-serializing JSON changes key order/whitespace and breaks Ed25519 signatures |

---

## Implementation Steps

### Step 1: Shared Settings Schema & Typedefs (`src/shared/settings-store.js`)

Add optional `inboundWebhook` configuration on `ConnectorConnection` so Discord and HMAC inbound webhook settings survive save/reload and pass `tsc --noEmit`:

- Add JSDoc typedef `ConnectorInboundWebhook`:
  - `enabled: boolean` (default `false`)
  - `mode: 'generic-hmac' | 'discord-interactions' | 'discord-events'` (default `'generic-hmac'`)
  - `signatureScheme: 'hmac-sha256' | 'ed25519-discord'` (default `'hmac-sha256'`)
  - `publicKey?: string` (64-char hex Ed25519 public key for `ed25519-discord`; non-secret metadata)
  - `applicationId?: string` (Discord snowflake `/^\d{17,20}$/`; non-secret metadata for interaction follow-up paths)
  - `replayWindowSec?: number` (default `300`, clamped `30`..`900`)
  - `deferResponse?: boolean` (default `true` for `discord-interactions` — returns `{ type: 5 }`)
  - `deferEphemeral?: boolean` (default `false` — when `true`, returns `{ type: 5, data: { flags: 64 } }`)
- Add optional `inboundWebhook?: ConnectorInboundWebhook` to `ConnectorConnection`.
- Update `mergeConnectorSettings()` (both `baseConnections` clone and `mergedConn` normalization) and `toPublicConnectorConnection()` to preserve and clone `inboundWebhook`.

### Step 2: Connection Validation & Discord Preset (`src/local-connector/connection-store.js` & `src/local-connector/presets.js`)

- **Validation (`src/local-connector/connection-store.js`):**
  - Add exported helper `validateInboundWebhookConfig(raw)`:
    - Validates `mode` (`generic-hmac`, `discord-interactions`, `discord-events`) and `signatureScheme` (`hmac-sha256`, `ed25519-discord`).
    - When `signatureScheme === 'ed25519-discord'` and `enabled === true`, require a valid 64-character hex `publicKey` (`/^[0-9a-f]{64}$/i`) and verify it parses cleanly via `createEd25519PublicKey(publicKey)`.
    - Validate optional `applicationId` against Discord snowflake regex `/^\d{17,20}$/`.
    - Clamp `replayWindowSec` to `30`..`900` (default `300`).
  - Wire `inboundWebhook` normalization into `ConnectionStore.upsert()`.
- **Preset enhancements (`src/local-connector/presets.js`):**
  - Keep existing `discord` preset (`id: 'discord'`, `baseUrl: 'https://discord.com/api/v10'`, `Authorization: Bot `, `test: { method: 'GET', path: '/users/@me' }`) intact.
  - Export frozen `DISCORD_STARTER_ACTIONS` (opt-in starter Saved Actions that operators can load with one click in the dashboard or via tool):
    - `send-message`: `POST /channels/{channelId}/messages` (`requireApproval: 'writes'`)
    - `list-guild-channels`: `GET /guilds/{guildId}/channels` (`readOnly: true`)
    - `get-channel-messages`: `GET /channels/{channelId}/messages` (`readOnly: true`)
    - `edit-interaction-reply`: `PATCH /webhooks/{applicationId}/{interactionToken}/messages/@original` (`requireApproval: 'writes'`)
    - `create-interaction-followup`: `POST /webhooks/{applicationId}/{interactionToken}` (`requireApproval: 'writes'`)
  - Add `docsUrl` references for Discord Interactions & Webhook Events.

### Step 3: Ed25519 Verification & Inbound Queue Support (`src/local-connector/inbound-webhook-queue.js`)

- Add exported pure helpers:
  - `createEd25519PublicKey(hexPublicKey)`: validates 64-char hex string, prepends RFC 8410 Ed25519 SPKI DER header `Buffer.from('302a300506032b6570032100', 'hex')`, and returns `crypto.createPublicKey({ key: der, format: 'der', type: 'spki' })`.
  - `verifyDiscordEd25519Signature({ rawBody, timestampHeader, signatureHeader, publicKeyHex, nowMs, replayWindowSec = 300 })`:
    - Fail closed (`{ ok: false, reason }`) if any header/key is missing, `signatureHeader` is not 128-char hex (`/^[0-9a-f]{128}$/i`), `publicKeyHex` is not 64-char hex, or `timestampHeader` is not a valid Unix epoch seconds integer.
    - Check replay window: `Math.abs(Math.floor(nowMs / 1000) - tsSec) <= replayWindowSec`.
    - Verify `crypto.verify(null, Buffer.concat([Buffer.from(timestampHeader, 'utf8'), rawBodyBuf]), keyObj, Buffer.from(signatureHeader, 'hex'))`.
- Extend `InboundWebhookQueue.ingest()` to accept `signatureScheme: 'hmac-sha256' | 'ed25519-discord'` (defaulting to `'hmac-sha256'` for full backwards compatibility):
  - For `'ed25519-discord'`, verify via `verifyDiscordEd25519Signature()` instead of `verifyWebhookHmacSha256()`.
  - Extract normalized `eventType` for Discord payloads:
    - Interactions: `discord.interaction.<type>` (e.g. `discord.interaction.application_command:<commandName>`, `discord.interaction.message_component:<customId>`, `discord.interaction.modal_submit:<customId>`).
    - Webhook Events: `discord.event.<event.type>` (e.g. `discord.event.APPLICATION_AUTHORIZED`).
  - Redact sensitive headers (`authorization`, `cookie`, `x-signature-ed25519` kept only as boolean verified status, never storing raw secrets) and scrub `interaction.token` from audit logs while passing it cleanly in the event payload for follow-up replies (or redacting from `list()` summaries if configured).

### Step 4: Public Gateway Route & Discord Protocol Handler (`src/shared/gateway-server.js` & `src/local-connector/service.js`)

- **Gateway routing (`src/shared/gateway-server.js`):**
  - Right after `POST /automation/hook/:workflowId` (lines 260–284), add:
    - Match `/^\/connector\/hook\/([a-z0-9][a-z0-9-]{0,47})\/?$/i`.
    - Enforce `POST` (return `405` otherwise).
    - Look up `this.registry.get('connector')` and call `connectorPlugin.handleInboundWebhookRequest(req, res, connectionId, { isPaused: this._isPaused, rateLimiter: this.rateLimiter, auditLog: this._auditLog })`.
- **Service handler (`src/local-connector/service.js`):**
  - Own a single shared `this._webhookQueue = new InboundWebhookQueue(...)` on `LocalConnectorService` and inject it into `createConnectorTools({ ..., webhookQueue: this._webhookQueue })`.
  - Implement `async handleInboundWebhookRequest(req, res, connectionId, deps)`:
    1. Reject with `503` if `deps.isPaused?.()` is true or service is disabled/stopped.
    2. Look up `conn = this._connectionStore.get(connectionId)`; require `conn && conn.enabled && conn.inboundWebhook?.enabled` (otherwise return `404` without leaking connection existence).
    3. Apply per-connection rate limiting (`this._rateLimiter.consume(...)` → `429` on excess).
    4. Stream raw body into a `Buffer` enforcing hard cap `MAX_INBOUND_WEBHOOK_BYTES` (`64 KiB` → `413 Payload Too Large` immediately if exceeded).
    5. Verify signature **before** parsing JSON:
       - If `signatureScheme === 'ed25519-discord'`: verify `x-signature-ed25519` + `x-signature-timestamp` against `conn.inboundWebhook.publicKey`. On failure, record audit event and return `401 Unauthorized` `{ ok: false, error: 'Invalid signature.' }`.
       - If `signatureScheme === 'hmac-sha256'`: verify `x-hub-signature-256` / `x-webhook-signature` against `conn.secrets?.webhookSecret`. On failure, return `401 Unauthorized`.
    6. Parse JSON safely (return `400 Bad Request` on invalid JSON for Discord modes).
    7. Handle Discord protocol handshakes & responses:
       - **`mode === 'discord-interactions'`:**
         - `payload.type === 1` (`PING`): return `200 OK` `{ type: 1 }` immediately (do not clutter event queue or fire workflows; record lightweight audit entry).
         - `payload.type === 2 | 3 | 5` (Command / Component / Modal): call `this._webhookQueue.ingest(...)` (which persists and publishes `connector_webhook` to `sharedEventBus`, respecting Read-Only mode for workflow execution), and return `200 OK` `{ type: 5, ...(deferEphemeral ? { data: { flags: 64 } } : {}) }`.
         - `payload.type === 4` (`APPLICATION_COMMAND_AUTOCOMPLETE`): return `200 OK` `{ type: 8, data: { choices: [] } }` (or enqueue for future handler).
       - **`mode === 'discord-events'`:**
         - `payload.type === 0` (`PING`): return `204 No Content`.
         - `payload.type === 1` (`EVENT`): call `this._webhookQueue.ingest(...)` and return `204 No Content`.
       - **`mode === 'generic-hmac'`:**
         - Call `this._webhookQueue.ingest(...)` and return `202 Accepted` `{ ok: true, eventId }`.

### Step 5: Discord REST Rate-Limit Header Awareness (`src/local-connector/http-client.js`)

- Extend `computeRetryDelayMs(headers, attempt)` in `src/local-connector/http-client.js`:
  - Check `retry-after` first, then fall back to Discord's `x-ratelimit-reset-after` (fractional seconds, e.g. `"1.250"` → `1250 ms`), capped at `MAX_RETRY_DELAY_MS`.
  - Surface optional rate-limit headers (`x-ratelimit-remaining`, `x-ratelimit-reset-after`, `x-ratelimit-bucket`) cleanly in response `headers` (already preserved by `_shapeResponse`).

### Step 6: MCP Tools & Dashboard UI (`src/local-connector/tools.js` & `src/local-connector/dashboard-view.js`)

- **MCP Tools (`src/local-connector/tools.js`):**
  - Update `connection_add` and `connection_update` `.strict()` Zod schemas to accept optional `inboundWebhook` config (`enabled`, `mode`, `signatureScheme`, `publicKey`, `applicationId`, `replayWindowSec`, `deferResponse`, `deferEphemeral`).
  - Add a `connection_discord_reply_interaction` helper tool (or document/wire the `edit-interaction-reply` Saved Action) with strict validation on `applicationId` (snowflake), `interactionToken` (no `/`, `..`, `?`, `#`, control chars, scrubbed from audit logs and errors), and payload (`content`, `embeds`, `flags`), gated by `connector:write` + Read-Only + Approval Policy.
  - Ensure `sanitizeConnectorArgsForAudit()` in `src/local-connector/policy.js` redacts `interactionToken` so interaction reply tokens never leak into audit logs.
- **Dashboard UI (`src/local-connector/dashboard-view.js`):**
  - Inside `#conn-editor-modal` (Access & Webhooks tab):
    - Add Inbound Webhook toggle (`.switch`), Mode selector (`Generic HMAC-SHA256`, `Discord Interactions (Ed25519)`, `Discord Webhook Events (Ed25519)`), read-only copyable Public Endpoint URL (`POST <publicOrigin>/connector/hook/<id>`), Discord Public Key (64-hex) input, Discord Application ID input, Replay Window (seconds), and Deferred Ephemeral Reply toggle.
    - When `presetId === 'discord'`, show a `"Load Discord Starter Actions"` button that populates the 5 starter Saved Actions.
  - Ensure no secrets (`webhookSecret`, Bot token) are ever placed in `#conn-editor-modal` (keep them strictly in `#conn-secrets-modal`).

### Step 7: Automated Tests (`tests/local-connector/` & `tests/shared/`)

- **Ed25519 unit tests (`tests/local-connector/inbound-webhook-queue.test.js`):**
  - Generate real Ed25519 keypairs with `crypto.generateKeyPairSync('ed25519')`, export raw 32-byte public key hex, sign `${timestamp}${rawBody}` with `crypto.sign(null, ...)`, and verify:
    - Valid signature + fresh timestamp passes.
    - Tampered body (even 1 byte / whitespace change) fails with `401`.
    - Wrong public key or truncated/non-hex signature fails closed.
    - Stale timestamp (`> replayWindowSec` old) or future timestamp (`> replayWindowSec` ahead) fails closed.
    - Non-numeric timestamp header fails closed.
- **Gateway & Discord protocol integration tests (`tests/local-connector/discord-webhook.test.js`):**
  - Real `GatewayServer` + `LocalConnectorService` HTTP round-trips:
    - `GET /connector/hook/my-discord` → `405`.
    - Disabled/unknown connection → `404`.
    - Invalid Ed25519 signature → `401` (zero events queued).
    - Oversized body (>64 KiB) → `413` (zero events queued).
    - `discord-interactions` `PING` (`type: 1`) → `200 OK` `{ type: 1 }`, zero events queued.
    - `discord-interactions` Slash Command (`type: 2`) → `200 OK` `{ type: 5 }` (and `{ type: 5, data: { flags: 64 } }` when `deferEphemeral: true`), event persisted in queue and published on `sharedEventBus` (`connector_webhook`) with normalized `eventType`.
    - `discord-events` `PING` (`type: 0`) → `204 No Content`; `EVENT` (`type: 1`) → `204 No Content` + event queued.
    - Gateway paused (`isPaused() === true`) → `503`.
- **Settings & Tools tests:**
  - `SettingsStore` round-trips `inboundWebhook` config (`ed25519-discord`, `publicKey`, `applicationId`, `deferEphemeral`).
  - `http-client.js` honors `x-ratelimit-reset-after` on `429`.
  - `policy.sanitizeConnectorArgsForAudit()` redacts `interactionToken`.
  - `dashboard-view.js` renders Discord inbound webhook fields and passes inline script + accessibility checks.

---

## Post-Implementation Validation Specification

Every layer below must pass before committing and pushing.

### 1. Static, Build, Invariant & Coverage Gates

```bash
npm run build:check
npm run check:invariants
npm run lint
npm run format:check
npm run typecheck
npm run test:coverage:ci
```

- **Coverage headroom:** Keep overall lines, branches, and functions `>= 76%` (above the `75%` CI threshold).
- **Invariants:** Confirm `no-cross-service-import`, dashboard table `aria-label`, and tool toggle group coverage pass `check-invariants.mjs`.

### 2. Cryptographic & Protocol Conformance Matrix

Verify every Discord security and protocol requirement against a live local `GatewayServer` instance:

| Test Case | Request | Expected Status & Body | Queue / Event Bus Side Effect |
| --- | --- | --- | --- |
| Discord Interactions `PING` (valid Ed25519) | `POST /connector/hook/discord-bot`, `{ "type": 1 }` | `200 OK`, `{ "type": 1 }` | 0 events queued, 0 workflows triggered |
| Discord Interactions `PING` (bad signature) | `POST /connector/hook/discord-bot`, invalid `X-Signature-Ed25519` | `401 Unauthorized` | 0 events queued; audit entry logged |
| Discord Interactions `PING` (replayed timestamp) | Valid signature, `X-Signature-Timestamp` 10 min old | `401 Unauthorized` | 0 events queued |
| Discord Slash Command (`type: 2`) | Valid Ed25519, `{ "type": 2, "data": { "name": "deploy" }, "token": "..." }` | `200 OK`, `{ "type": 5 }` (or `flags: 64` if ephemeral) within `< 100ms` | 1 event stored with `eventType: "discord.interaction.application_command:deploy"`; `connector_webhook` emitted once |
| Discord Webhook Events `PING` (`type: 0`) | Valid Ed25519, `{ "type": 0 }` | `204 No Content` (empty body) | 0 events queued |
| Discord Webhook Events `EVENT` (`type: 1`) | Valid Ed25519, `{ "type": 1, "event": { "type": "APPLICATION_AUTHORIZED" } }` | `204 No Content` | 1 event stored with `eventType: "discord.event.APPLICATION_AUTHORIZED"`; `connector_webhook` emitted once |
| Oversized payload (`> 64 KiB`) | 70 KiB body | `413 Payload Too Large` | Stream aborted early; 0 events queued |
| Gateway Paused | Valid Ed25519 while paused | `503 Service Unavailable` | 0 events queued |
| Discord `429` with `X-RateLimit-Reset-After` | Mock Discord REST API returns `429` + `x-ratelimit-reset-after: 0.2`, then `200` | Succeeds on retry | Delay respects `x-ratelimit-reset-after` |

### 3. Security & Secret-Leakage Audit Checklist

- [ ] Signature verification runs on the **exact raw `Buffer`** before `JSON.parse()` — never on re-serialized JSON.
- [ ] `interactionToken` is never logged in plain text in `AuditLog` (`sanitizeConnectorArgsForAudit()` redacts it) or exposed in error messages.
- [ ] Bot token (`secrets.apiKey`) and `secrets.webhookSecret` are never returned by `settingsStore.getPublic()`, `connectionStore.listPublic()`, or HTTP error responses.
- [ ] Unknown or disabled `connectionId` on `POST /connector/hook/:id` returns `404` without enumerating valid connection IDs.
- [ ] Read-Only mode (`globalReadOnly` or `connector.readOnly`) blocks outbound Discord writes (`send-message`, `edit-interaction-reply`) and holds unattended automation write triggers.

### 4. Dashboard Visual & Accessibility Validation

Run headless Playwright checks on `/connector` at `1440x900` and `390x844`:

- [ ] Zero horizontal overflow (`scrollWidth <= innerWidth`), zero console errors, zero uncaught page errors.
- [ ] Selecting `Discord Interactions (Ed25519)` in the Access & Webhooks tab reveals the Public Key, Application ID, Replay Window, Defer Ephemeral toggle, and copyable `POST <origin>/connector/hook/<id>` URL; switching back to `Generic HMAC-SHA256` hides Discord-only fields cleanly.
- [ ] Invalid Public Key (non-64-hex) shows inline validation feedback and prevents saving.

### 5. Remote CI Matrix Verification

After pushing to `origin main`, poll GitHub Actions until all **4 CI matrix jobs** (`ubuntu-latest` + `windows-latest` × Node `22` + Node `24`) complete green.
