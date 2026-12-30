# Implementation Plan: Google Cloud Service Account (JWT Bearer) & Multi-Origin API Support

## Overview

Extend `local-connector` so a single connection can authenticate unattended to Google Cloud APIs using a **Google Service Account JSON key (RFC 7523 `urn:ietf:params:oauth:grant-type:jwt-bearer`)** and safely reuse one cached OAuth 2.0 Bearer token across multiple Google API origins via an explicit **`allowedOrigins` allowlist** (with an optional `https://*.googleapis.com` wildcard pattern restricted to HTTPS Google APIs).

This plan requires **zero new runtime dependencies** — RS256 JWT assertion signing uses Node's built-in `node:crypto` module, and token exchange reuses the existing SSRF-guarded `pinnedFetch` flow in `src/local-connector/oauth.js`.

### Goals

1. Support `oauth2.grant = 'jwt_bearer'` with `privateKey` stored in the existing connector secrets store (`settings.json` with `0o600` file permissions, redacted from all public snapshots, tool outputs, and logs) and non-secret metadata (`serviceAccountEmail`, optional `privateKeyId`, optional `subject`) stored on `auth.oauth2`.
2. Support explicit OAuth 2.0 scope configuration plus one-click presets for Google Cloud (`cloud-platform`, `cloud-platform.read-only`) with clear least-privilege IAM guidance (no fake wildcard `*` scope).
3. Allow a single connection to call multiple API origins (e.g. `https://www.googleapis.com`, `https://compute.googleapis.com`, `https://storage.googleapis.com`, `https://us-central1-aiplatform.googleapis.com`) through an explicit, SSRF-safe `allowedOrigins` allowlist while keeping strict single-origin pinning as the default whenever `allowedOrigins` is empty.
4. Provide clean dashboard UI controls for uploading/pasting a Service Account JSON key (respecting the non-secret `/api/connector/connections` vs. secret `/api/connector/secrets` boundary), editing scopes, configuring `allowedOrigins`, and testing token minting without browser OAuth redirects.
5. Maintain full test coverage above the repository's 75/75/75 CI gates and zero leakage of private keys or signed JWT assertions in logs, status snapshots, or error messages.

---

## Non-Goals

- Implementing Google Application Default Credentials (ADC) or shelling out to `gcloud` CLI.
- Adding at-rest encryption to `settings.json` (secrets continue to follow the existing `0o600` `SettingsStore` model with strict public redaction).
- Bypassing Google Cloud IAM (OAuth scopes only narrow permissions; IAM roles on the service account remain the enforcement boundary).
- Allowing arbitrary unverified cross-origin requests or HTTP (non-HTTPS) entries in `allowedOrigins`.
- Adding a literal `*` scope (Google OAuth 2.0 does not accept wildcard scopes).

---

## Design Decisions

| Area | Decision | Rationale |
| --- | --- | --- |
| JWT signing | Built-in `node:crypto` (`createSign('RSA-SHA256')` + `createPrivateKey()`) | Zero new dependencies, fast-fail key validation at save time, works identically on Windows/macOS/Linux and Node 22/24 |
| Secret storage | Store `privateKey` in existing `ConnectorSecrets` (`CONNECTOR_SECRET_STRING_KEYS`) via `setSecrets(id, patch)` | Matches existing `clientSecret` / `refreshToken` handling; `0o600` permissions on `settings.json`; never exposed in `toPublicConnectorConnection()` or public status snapshots |
| Secret boundary | Keep `/api/connector/connections` (`allowSecrets: false`) non-secret; import Service Account JSON via `/api/connector/secrets` (or dedicated `/api/connector/service-account` route) | Preserves the strict separation between connection config and credentials |
| Scope "grant-all" | Preset option mapping to `https://www.googleapis.com/auth/cloud-platform` (plus `cloud-platform.read-only`) | Transparent and accurate to Google's OAuth model; clearly warns that Workspace APIs need explicit scopes and IAM enforces least privilege |
| Multi-API access | Optional `allowedOrigins: string[]` (exact `https://host[:port]` or `https://*.googleapis.com`, HTTPS-only) | One minted token reused across GCP subdomains while preserving strict origin containment and preventing token exfiltration |
| Backwards compatibility | Empty/omitted `allowedOrigins` enforces `target.origin === base.origin` | Zero behaviour change for all existing connectors |

---

## Implementation Steps

### Step 1: Presets & Scope Definitions (`src/local-connector/presets.js`)

- Extend the `ConnectorPresetOAuth2` JSDoc typedef:
  - `@property {'authorization_code' | 'client_credentials' | 'jwt_bearer'} grant`
- Add optional `@property {string[]} [allowedOrigins]` to `ConnectorPreset`.
- Update `listConnectorPresets()` to shallow-clone `allowedOrigins` (`...(p.allowedOrigins ? { allowedOrigins: [...p.allowedOrigins] } : {})`).
- Add a new built-in preset `google-cloud-sa`:
  - `id: 'google-cloud-sa'`
  - `name: 'Google Cloud (Service Account)'`
  - `kind: 'rest'`
  - `baseUrl: 'https://www.googleapis.com'` (`baseUrlEditable: true`)
  - `allowedOrigins: ['https://*.googleapis.com']`
  - `authTypes: ['oauth2']`
  - `oauth2`:
    - `grant: 'jwt_bearer'`
    - `tokenUrl: 'https://oauth2.googleapis.com/token'`
    - `scopes: ['https://www.googleapis.com/auth/cloud-platform.read-only']`
    - `usePkce: false`
    - `tokenAuthMethod: 'client_secret_post'`
  - `docsUrl: 'https://developers.google.com/identity/protocols/oauth2/service-account'`
- Export a frozen helper `GOOGLE_SCOPE_PRESETS` (for UI quick-select chips and validation):
  - `cloud-platform` → `https://www.googleapis.com/auth/cloud-platform` (Full Google Cloud)
  - `cloud-platform.read-only` → `https://www.googleapis.com/auth/cloud-platform.read-only` (Read-only Google Cloud)
  - Common Workspace / API scopes (optional quick-add chips): `drive.readonly`, `spreadsheets`, `gmail.readonly`, `calendar.readonly`.
- Keep the existing `google` preset intact for user-facing OAuth 2.0 Authorization Code + PKCE sign-in.

### Step 2: Shared Settings Persistence & Typedefs (`src/shared/settings-store.js`)

Update the persistence and sanitization layer so new fields are preserved on save/load and pass `tsc --noEmit`:

- Update JSDoc typedefs:
  - `ConnectorAuthOAuth2`: add `'jwt_bearer'` to `grant`, plus optional `serviceAccountEmail?: string`, `subject?: string`, `privateKeyId?: string`.
  - `ConnectorSecrets`: add optional `privateKey?: string`.
  - `ConnectorConnection`: add optional `allowedOrigins?: string[]`.
- Add `'privateKey'` to `CONNECTOR_SECRET_STRING_KEYS` so `mergeConnectorSecrets()` persists/clears `privateKey` and `toPublicConnectorConnection()` reports `secretsConfigured.privateKey = true`.
- Update `normalizeConnectorAuth()`:
  - Preserve `grant = 'jwt_bearer'` alongside `'client_credentials'` and `'authorization_code'`.
  - Preserve trimmed `serviceAccountEmail`, `subject`, and `privateKeyId` (rejecting control characters).
- Update `mergeConnectorSettings()` (both `baseConnections` clone and `mergedConn` construction) and `toPublicConnectorConnection()`:
  - Preserve and normalize `allowedOrigins` (`string[]`, capped at 50 entries) when present.

### Step 3: Connection Validation & Secret Handling (`src/local-connector/connection-store.js`)

- Add an exported helper `validateAllowedOrigin(entry)`:
  - Must parse as HTTPS (`https://`). Reject all `http://` entries, embedded credentials (`user:pass@`), paths (other than empty/`/`), query strings, and fragments.
  - Allow exact HTTPS origins (`https://compute.googleapis.com`, `https://api.example.com:8443`) and narrow wildcard suffix patterns of the form `https://*.<domain>` (no port) where `<domain>` has at least two valid DNS labels (e.g. `https://*.googleapis.com`). Reject bare `*`, `https://*`, `https://*.com`, and wildcard entries with ports.
  - Deduplicate and lowercase entries; cap at 50 entries.
- Update `upsert()` `oauth2` normalization (around lines 490–545):
  - Preserve `grant = 'jwt_bearer'` alongside `'client_credentials'` and `'authorization_code'`.
  - Allow `authorizeUrl` and `clientId` to be omitted/empty when `grant === 'jwt_bearer'`.
  - Default `usePkce` to `false` when `grant === 'jwt_bearer'`.
  - Validate and store optional non-secret fields on `auth.oauth2`:
    - `serviceAccountEmail?: string` (`client_email` from the JSON key)
    - `subject?: string` (optional Workspace domain-wide delegation impersonation email; validate non-empty string with `@` and no control chars)
    - `privateKeyId?: string` (optional `kid` for JWT header; non-secret metadata)
  - Normalize and store `allowedOrigins` via `validateAllowedOrigin()` (defaulting from `preset?.allowedOrigins` on new connections if omitted).
- **Cache invalidation on config/key change**:
  - When `upsert()` changes `scopes`, `subject`, `serviceAccountEmail`, `tokenUrl`, or `grant` on an existing `jwt_bearer` connection, clear cached `accessToken` and `expiresAt` in `secrets` so stale tokens are not reused.
  - Likewise, when `setSecrets()` updates `privateKey`, clear cached `accessToken` and `expiresAt`.
- Add an exported helper `parseServiceAccountJson(raw)` (for controller routes and tests):
  - Accepts JSON string or object.
  - Validates `type === 'service_account'`, valid `client_email`, HTTPS `token_uri` (defaulting to `https://oauth2.googleapis.com/token`), and validates `private_key` with `crypto.createPrivateKey(privateKey)` asserting `asymmetricKeyType === 'rsa'`.
  - Returns `{ clientEmail, privateKey, privateKeyId, tokenUri, projectId }` so callers cleanly split non-secret metadata (`auth.oauth2`) from secret material (`setSecrets(id, { privateKey })`).
- Confirm `toPublic()` / `getPublic()` expose `serviceAccountEmail`, `subject`, `privateKeyId`, `secretsConfigured.privateKey`, `scopes`, and `allowedOrigins`, and **never** expose `privateKey`.

### Step 4: RS256 JWT Signing & Token Exchange (`src/local-connector/oauth.js`)

- Confirm `startAuthorization()` (lines 79–89) rejects `jwt_bearer` cleanly (line 85 already returns `Connection "${conn.id}" uses "${oa.grant}" grant; browser authorization is not required.`).
- Add an exported pure helper `signJwtBearerAssertion({ clientEmail, privateKey, privateKeyId, tokenUrl, scopes, subject, nowSec })`:
  - Base64url-encodes header: `{ alg: 'RS256', typ: 'JWT', ...(privateKeyId ? { kid: privateKeyId } : {}) }`.
  - Base64url-encodes payload:
    - `iss: clientEmail`
    - `aud: tokenUrl`
    - `scope: scopes.join(' ')`
    - `iat: nowSec`
    - `exp: nowSec + 3600`
    - `...(subject ? { sub: subject } : {})`
  - Signs `${encodedHeader}.${encodedPayload}` using `crypto.createSign('RSA-SHA256')` with `privateKey`.
  - Returns the compact JWS string (`header.payload.signature`).
- Update `forceRefresh()` (around line 264):
  - Add branch `else if (oa.grant === 'jwt_bearer')`:
    - Require `oa.serviceAccountEmail` and `latest.secrets?.privateKey` (throw a clear actionable error if missing).
    - Require at least one scope in `oa.scopes` (Google rejects empty scope claims for service accounts).
    - Mint assertion with `signJwtBearerAssertion(...)`.
    - Set `formParams = { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }`.
    - Exchange via `_exchangeToken(latest, formParams)` (reusing single-flight locking, `pinnedFetch` SSRF guard, and token persistence).
- Update `_exchangeToken()` (lines 382–425):
  - **Skip** `client_secret_basic` (`Authorization: Basic ...`) and `client_id` / `client_secret` body params when `oa.grant === 'jwt_bearer'` (RFC 7523 authenticates via the signed `assertion` alone; sending an empty `Basic Og==` header causes token exchange failures).
  - Include `formParams.assertion` and `conn.secrets?.privateKey` in the secret redaction list so neither a signed JWT nor PEM content can leak in error strings.
- Update `disconnect()`:
  - Skip `revokeUrl` POST when `oa.grant === 'jwt_bearer'` and clear cached `accessToken` and `expiresAt`.

### Step 5: Multi-Origin URL Resolution & Secret Scrubbing (`src/local-connector/http-client.js`)

- Add an exported helper `isOriginAllowed(targetOrigin, baseOrigin, allowedOrigins)`:
  - Always returns `true` when `targetOrigin === baseOrigin`.
  - Otherwise checks each entry in `allowedOrigins`:
    - Exact match: `entry === targetOrigin`.
    - Wildcard match (`https://*.<domain>`): parses `targetOrigin`, requires `protocol === 'https:'` and `port === ''`, ensures `hostname` ends with `.<domain>` and has at least one non-empty subdomain label before `.<domain>` (so `https://compute.googleapis.com` and `https://us-central1-aiplatform.googleapis.com` match `https://*.googleapis.com`, while `https://evil-googleapis.com`, `https://googleapis.com`, `http://compute.googleapis.com`, and `https://compute.googleapis.com:8443` are rejected).
- Update `resolveConnectionUrl(baseUrl, rawPath, query, options = {})`:
  - Accept optional `options.allowedOrigins` (`string[]`).
  - If `rawPath` is an absolute URL (starts with `https://` or `http://`), parse via `new URL(rawPath)`, reject embedded credentials, validate origin via `isOriginAllowed(parsed.origin, base.origin, options.allowedOrigins)`, normalize `parsed.pathname` via `normalizeRequestPath()`, and merge any explicit `query` params. Throw `'Resolved request URL escaped the connection allowed origins.'` if rejected.
  - Preserve existing behaviour for relative paths (`/v1/...`), joining against `baseUrl` and verifying `target.origin === base.origin`.
- Update `executeRequest()` (line 275):
  - Pass `{ allowedOrigins: conn.allowedOrigins }` to `resolveConnectionUrl(conn.baseUrl, req.path ?? '/', req.query, { allowedOrigins: conn.allowedOrigins })`.
  - Confirm the `401` retry path (lines 346–351) refreshes `jwt_bearer` tokens once via `this._oauth.forceRefresh(conn)` and retries cleanly.
- Keep `privateKey` in `buildSecretScrubList()` / `ConnectionStore.getAllSecretValues()` as defense-in-depth (`scrubSecrets()` uses literal `split/join`, avoiding regex backtracking).

### Step 6: Policy, MCP Tools & Dashboard Controller Routes

- **Policy (`src/local-connector/policy.js`)**:
  - Update `decide()` (lines 419–433): when `path` is an absolute URL and `conn.allowedOrigins?.length > 0`, parse `new URL(path)`, verify `isOriginAllowed(parsed.origin, baseOrigin, conn.allowedOrigins)` (returning `{ allowed: false, reason: ... }` on mismatch), and normalize `parsed.pathname` via `normalizeRequestPath()` for `pathAllowlist` matching. When `allowedOrigins` is empty, preserve the existing rejection of absolute URLs.
  - Update `sanitizeConnectorArgsForAudit()` (lines 527–537): redact keys containing `privatekey`, `serviceaccountjson`, or `assertion`.
- **MCP Tools (`src/local-connector/tools.js`)**:
  - Update `AuthInputSchema` (`.strict()`, lines 24–50): add `'jwt_bearer'` to `oauth2.grant`, plus optional `serviceAccountEmail`, `subject`, `privateKeyId`.
  - Update `connection_add` and `connection_update` (`.strict()`, lines 357–422): accept optional `allowedOrigins: z.array(z.string().max(256)).max(50).optional()`.
  - Update `path` parameter descriptions on `connection_call_api`, `connection_graphql`, `connection_paginate`, and `connection_batch_call` to document relative paths and `allowedOrigins` absolute `https://` URLs.
  - Update `connection_paginate` (lines 896–929): check `isOriginAllowed(nextUrl.origin, baseOrigin, conn.allowedOrigins)` instead of strict `nextUrl.origin !== baseOrigin`, and keep the full `https://origin/path?query` when paginating on a non-base allowed origin.
  - Update `connection_test` (lines 635–659): when `conn.auth.type === 'oauth2' && conn.auth.oauth2?.grant === 'jwt_bearer'` and `preset?.test?.path` is absent, call `deps.getOAuthManager().forceRefresh(conn)` directly, record health, and return `{ ok: true, id: conn.id, grant: 'jwt_bearer', tokenMinted: true, expiresAt }` rather than falling back to `GET /` (which returns 404 on `https://www.googleapis.com/`).
  - Update `connection_oauth_start` (lines 1275–1297): reject connections where `conn.auth.oauth2?.grant !== 'authorization_code'`.
  - Update `connection_oauth_status` (lines 1247–1270): include `hasPrivateKey` and `serviceAccountEmail` for `jwt_bearer` connections.
- **Dashboard Routes & Controller (`src/shared/dashboard-routes/connector-routes.js` & `src/shared/orchestrator.js`)**:
  - Keep `POST /api/connector/connections` (`connectorUpsert`) strictly non-secret (`{ allowSecrets: false }`).
  - Support Service Account JSON import via `POST /api/connector/secrets` (when `secrets.serviceAccountJson` is provided) or a dedicated `POST /api/connector/service-account` route wired in `connector-routes.js` and `orchestrator.js`:
    - Parses and validates the JSON server-side via `parseServiceAccountJson()`.
    - Updates `auth.oauth2` metadata (`serviceAccountEmail`, `privateKeyId`, `tokenUrl` if unset/default) on the connection.
    - Stores `privateKey` via `setSecrets(id, { privateKey, accessToken: '', expiresAt: 0 })`.

### Step 7: Dashboard UI (`src/local-connector/dashboard-view.js`)

- Add `<option value="jwt_bearer">Service Account JSON (JWT Bearer)</option>` to `#conn-oauth-grant`.
- Add conditional fields when `oauthGrant === 'jwt_bearer'`:
  - **Service Account JSON key** textarea + optional file picker reading JSON client-side via `FileReader`; displays status badge (`Key stored: <serviceAccountEmail>` or `No key stored`), clears input after save, and posts key material to `/api/connector/secrets` (or `/api/connector/service-account`) after saving non-secret fields to `/api/connector/connections`.
  - **Subject (optional)** input for Workspace domain-wide delegation.
  - **Scope presets** selector/chips:
    - *Read-only Google Cloud* (`cloud-platform.read-only`)
    - *Full Google Cloud* (`cloud-platform`) with a short inline note: *"Grants the full GCP OAuth scope; actual permissions remain bounded by the service account's IAM roles. Workspace APIs (Gmail, Drive, Sheets, Calendar) require explicit scopes."*
    - Custom scope URLs textarea accepting newline/space/comma-separated scopes (`split(/[\s,]+/)` in both `populateConnectionForm()` and save handler).
  - **Allowed Origins** textarea (one origin or `https://*.googleapis.com` pattern per line) pre-populated from the `google-cloud-sa` preset.
- Hide `authorizeUrl`, `clientId`, `tokenAuthMethod`, Redirect URI notice, and the browser "Connect" button when `grant === 'jwt_bearer'`.
- Update `renderConnectionRowsHtml()` (lines 81–113):
  - Show `Connect` only when `oauth2Cfg.grant === 'authorization_code'`.
  - Show `jwt_bearer (key stored)` / `jwt_bearer (no key)` status badge instead of `oauth2 (no client secret)`.
- Update save validation (around line 1225) so `authorizeUrl` is only required when `oauthGrant === 'authorization_code'`, and `usePkce` is `oauthGrant === 'authorization_code'`.
- Keep all UI styling consistent with existing shared SCSS classes (`src/shared/css/common.scss`).

### Step 8: Automated Tests (`tests/local-connector/` & `tests/shared/`)

Add targeted unit tests covering:
- **`settings-store.js`:**
  - Persisting and reloading `jwt_bearer` auth metadata (`serviceAccountEmail`, `subject`, `privateKeyId`), `allowedOrigins`, and `secrets.privateKey`, and verifying `toPublicConnectorConnection()` strips `privateKey` while setting `secretsConfigured.privateKey = true`.
- **`connection-store` / `presets`:**
  - `google-cloud-sa` preset metadata, defaults, and `listConnectorPresets()` cloning of `allowedOrigins`.
  - `parseServiceAccountJson()` accepts valid RSA service account JSON and rejects missing/malformed/non-RSA `private_key`, wrong `type`, non-HTTPS `token_uri`, or malformed JSON.
  - `jwt_bearer` config validation does not require `authorizeUrl` or `clientId`, clears cached `accessToken`/`expiresAt` when scopes/subject/key change, and never leaks `privateKey` in `getPublic()`.
  - `validateAllowedOrigin()` accepts exact HTTPS origins and `https://*.googleapis.com`; rejects `http://`, bare `*`, `https://*`, `https://*.com`, wildcard ports, paths, queries, and credentials.
- **`oauth.js`:**
  - Generates a valid RS256 JWT assertion (verified against the public key from `crypto.generateKeyPairSync('rsa', ...)`), with accurate `iss`, `aud`, `scope`, `iat`, `exp`, `kid`, and optional `sub`.
  - Sends `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=...` to `tokenUrl` without `Authorization: Basic` or `client_id`/`client_secret`, and caches the returned `access_token`.
  - Rejects `jwt_bearer` with empty scopes or missing `privateKey`.
  - Redacts `assertion` and `privateKey` from token endpoint error messages.
  - Skips `revokeUrl` on `disconnect()`.
- **`http-client.js` & `policy.js`:**
  - `isOriginAllowed()` matches exact origins and subdomain wildcards; rejects lookalike hosts (`https://evil-googleapis.com`), scheme downgrades (`http://compute.googleapis.com`), wildcard ports (`https://compute.googleapis.com:8443`), and bare apex (`https://googleapis.com` against `https://*.googleapis.com`).
  - `policy.decide()` allows absolute URLs matching `allowedOrigins`, enforces `pathAllowlist` against `parsed.pathname`, and rejects unlisted origins; `sanitizeConnectorArgsForAudit()` redacts `privateKey` / `serviceAccountJson` / `assertion`.
  - `resolveConnectionUrl()` resolves absolute URLs in `allowedOrigins` while rejecting unlisted origins.
  - Single minted `jwt_bearer` token is reused across requests to `https://storage.googleapis.com` and `https://compute.googleapis.com`, and refreshes once on `401`.
- **`tools.js`:**
  - `connection_add` / `connection_update` accept `jwt_bearer` and `allowedOrigins`.
  - `connection_test` mints a token for `jwt_bearer` without falling back to `GET /`.
  - `connection_paginate` follows `nextUrl` / `Link` headers across allowed origins and rejects disallowed origins.
  - `connection_oauth_start` rejects `jwt_bearer`; `connection_oauth_status` reports `hasPrivateKey` and `serviceAccountEmail`.
- **Dashboard view:**
  - Renders `jwt_bearer` option, scope preset controls, allowed origins field, hides `Connect` button on `jwt_bearer` rows, and passes existing inline script/markup contract checks.

---

## Verification Gate

Before committing the implementation:

1. `npm run build:check`
2. `npm run check:invariants`
3. `npm run lint`
4. `npm run format:check`
5. `npm run typecheck` (`typecheck.mjs` + `tsc --noEmit`)
6. `npm run test:coverage:ci` (all tests passing, coverage >= 75% lines / branches / functions)
7. Headless Playwright screenshot & overflow check (`1440px` + `390px`) for `dashboard-view.js` changes
8. Verify `git diff` contains no accidental secrets, leftover fixtures, or unrelated changes.

---

## Rollout / Future Follow-Ups

- After shipping, optionally support shared credential profiles if users want to reuse one Service Account JSON key across multiple isolated connections (each with its own `pathAllowlist` and rate limit).
- Optionally add a token expiry indicator in the Local Connector dashboard card showing the cached token's remaining TTL and active scopes.
