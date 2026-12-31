# Implementation Plan: Local Connector Guided Setup Wizard & Shared Credential Profiles Upgrade

## Goal

1. Reduce friction in the `/connector` "Add Connection" experience by adding an optional, step-by-step **Guided Setup Wizard** alongside the existing full **Advanced Form** modal.
2. Bring **Shared Credential Profiles** (`#conn-credentials-modal` & `CredentialProfileStore`) to full parity with per-connection auth—including **Google Service Account JSON (JWT Bearer)** upload/paste, OAuth 2.0, and HTTP Basic fields.
3. Add a server-side **Copy / Promote Connection Auth to Shared Credential Profile** workflow so existing connections (like `amazing-facts-sa`) can be promoted to reusable shared profiles without re-uploading or exposing plaintext secrets to the browser.

## Design Principles & Invariants

- **Non-breaking dual mode**: Keep the existing `#conn-editor-modal` (Advanced Form) intact for power users and editing existing connections; add a one-click mode switch (`Guided Wizard` ↔ `Advanced Form`) and remember the user's preferred "Add Connection" mode in `localStorage` (`lmcp.connector.addMode`, defaulting to `'wizard'` for new connections).
- **Zero plaintext secret round-trips**: Copying auth from an existing connection to a Shared Credential Profile happens **strictly server-side** via a new loopback endpoint (`POST /api/connector/credentials/copy-from-connection`), never returning decrypted keys/tokens to the browser.
- **API catalog & CSP parity**:
  - Register `POST /api/connector/credentials/copy-from-connection` in both `src/shared/dashboard-routes/connector-routes.js` and `src/shared/api-docs-catalog.js` in lockstep (enforced by CI route-parity tests).
  - All wizard and credential-modal styles live in `src/shared/css/common.scss` (no inline `<style>` tags).
  - Use `<dialog>` via `renderFormModalHtml({ id, errorId, ... })`, `.toggle-list` / `.switch` / `.chip-check` / `.btn` / `.btn-sm` tokens, `font-weight <= 500`, `font-size >= 12px`, `44px` close touch targets, and mobile-safe flex wrapping (`<=640px`).
  - Preserve open `<dialog open>` state across Idiomorph refreshes (`data-idiomorph-ignore` / `lmcp:view-refreshed`).
  - Clear all secret inputs immediately on modal close or successful save.
  - Keep `npm run build` in sync (compiled CSS is gitignored; verify `npm run build:check`).

## Part A: Guided Setup Wizard Flow (4 Steps, Adaptive)

### Step 1: Choose Service (Preset vs. Custom)
- **Built-in Presets** (searchable/grouped grid of cards rendered from `CONNECTOR_PRESETS`):
  - Cloud & Productivity: Google Cloud Service Account (JWT), Google APIs, GitHub, Slack, Notion, Airtable
  - Automation & Messaging: Discord, Make, n8n, Zapier
- **Custom Connection** (4 cards):
  - Custom REST API (`generic-rest`)
  - Custom GraphQL API (`generic-graphql`)
  - Custom Webhook (`generic-webhook`)
  - External MCP Server (`mcp-stdio` / `mcp-http`)
- Selecting a card highlights it and enables **Next** (double-click or Enter advances).

### Step 2: Connection & Auth Method *(Conditionally Skipped)*
- **Auto-skip rule**: If the chosen preset has `authTypes.length === 1` (e.g. `google-cloud-sa` → `oauth2` / `jwt_bearer`) and a fixed `kind`, skip Step 2 automatically and advance straight to Step 3 (stepper marks Step 2 as auto-configured; clicking **Back** from Step 3 returns to Step 1).
- **When shown**:
  - Presets with multiple `authTypes` (e.g. GitHub: `Personal Access Token` vs `OAuth 2.0`; Discord: `Bot Token` vs `Bearer Token` vs `OAuth 2.0`; Google APIs: `OAuth 2.0 User Consent` vs `Bearer Token` vs `API Key`; Zapier/n8n: `API Key` vs `Bearer` vs `No Auth`) show plain-English radio cards with a "Recommended" badge on `preset.authTypes[0]`.
  - Custom MCP Server chooses transport: **Local Command (`mcp-stdio`)** vs **Remote HTTP (`mcp-http`)**, plus optional auth method for `mcp-http`.
  - Custom REST/GraphQL with `oauth2` chooses grant type: `Authorization Code`, `Client Credentials`, or `Google Service Account (JWT)`.

### Step 3: Name, Endpoint & Credentials
Shows **only** the fields required for the Step 1 + Step 2 selection:
- **Identity**: `Connection Name` + auto-slugged `Connection ID` (editable; validated against `^[a-z0-9][a-z0-9-]{0,47}$`).
- **Endpoint** (conditional):
  - Hidden when `preset.baseUrlEditable === false` (shown as a read-only summary chip, e.g. `https://api.notion.com/v1`).
  - Editable `Base URL` when `baseUrlEditable === true` or Custom REST/GraphQL/MCP HTTP.
  - `Command`, `Arguments`, and `Working Directory` when `mcp-stdio`.
- **Credential Source & Inline Credentials**:
  - Option to **Use an existing Shared Credential Profile** (filtered to compatible auth type & origin) OR **Enter credentials inline** (with an optional toggle: *"Also save as a reusable Shared Credential Profile"*).
  - **`jwt_bearer` / `google-cloud-sa`**: Drag-and-drop / file picker (`.json`) or paste textarea for Google Service Account JSON. Client-side parses `client_email`, `project_id`, and `token_uri` to show a verified summary badge and auto-fill `Name`/`ID` if blank. Includes `.tool-toggle-grid` + `.chip-check` quick-select checkboxes from `GOOGLE_SCOPE_PRESETS` (extended with Drive, Sheets, and YouTube scopes) plus a custom scopes field.
  - **`bearer` / `apiKey`**: Single masked credential input with preset-aware label (e.g. `Bot Token`, `Personal Access Token`, `X-N8N-API-KEY`). Custom `apiKey` shows Header/Query location, Header Name, and Prefix.
  - **`webhook`**: Masked Webhook URL input.
  - **`basic`**: Username + masked Password inputs.
  - **`oauth2` (`authorization_code` / `client_credentials`)**: Client ID, masked Client Secret, Scopes, and (for `authorization_code`) a copyable Redirect/Callback URI box.
  - **`none`**: Brief note (*"No credentials required for this connection."*).
  - **"Skip credentials for now"** checkbox to create a connection shell and add secrets later.

### Step 4: Access Policy, Review & Save + Test
- **3-card Access Policy selector**:
  1. **Read-Only** (`readOnly: true`, `requireApproval: 'writes'`)
  2. **Read + Write (approve writes)** (`readOnly: false`, `requireApproval: 'writes'`) — default
  3. **Read + Write (no prompts)** (`readOnly: false`, `requireApproval: 'off'`)
- **Collapsible "Advanced Options" `<details>`**: Allowed Origins, Path Allowlist, Rate Limit (`/min`), and Remote AI Exposure (`allowRemoteMcp`).
- **Review Summary**: Compact key-value recap (Service, Auth, Endpoint, Credential Source, Scopes, Policy).
- **Footer Actions**:
  - `Back`
  - `Save Only` (secondary button)
  - `Save & Test Connection` (primary button): sequences `POST /api/connector/credentials` (if saving as shared profile) → `POST /api/connector/connections` → `POST /api/connector/secrets` (if inline) → `POST /api/connector/test` (or **"Connect OAuth Account"** for `authorization_code`). Retries are idempotent via tracked `createdId` in wizard state.

## Part B: Shared Credential Profiles — Full Auth Parity & Copy from Existing Connection

### 1. Service Account JSON (JWT) & Auth-Specific Fields in `#conn-credentials-modal`
- Dynamically show auth-specific inputs based on `#conn-cred-auth-type`:
  - `bearer` / `apiKey`: Masked token/key input (plus API key location/header/prefix for `apiKey`).
  - `basic`: Username + masked Password inputs.
  - `oauth2`: Grant selector (`authorization_code`, `client_credentials`, `jwt_bearer`):
    - When `jwt_bearer`: **Google Service Account JSON** file picker / drag-and-drop / paste textarea (with live `client_email` + `project_id` preview, auto-filling Profile ID/Name and `https://*.googleapis.com` in Allowed Token Origins if empty) + Google Scope Preset checkboxes + optional custom scopes.
    - When `authorization_code` / `client_credentials`: Token URL, Authorize URL (if auth code), Client ID, masked Client Secret, and Scopes.
- Backend (`src/local-connector/service.js` & `src/shared/orchestrator.js`):
  - Extend `connectorSetCredentialSecrets` / `importCredentialServiceAccountJson(profileId, rawJson)` to parse `serviceAccountJson` via `parseServiceAccountJson()`, update the profile's `auth.oauth2` metadata (`grant: 'jwt_bearer'`, `serviceAccountEmail`, `privateKeyId`, `tokenUrl`), encrypt `privateKey` in the profile's secrets, and invalidate cached OAuth tokens for any connections bound to that profile.

### 2. Copy / Promote Existing Connection Auth to a Shared Credential Profile
- **Backend endpoint**: `POST /api/connector/credentials/copy-from-connection`
  - Request body: `{ sourceConnectionId, id, name, allowedTokenOrigins?, bindSourceConnection? }`
  - Behaviour (strictly server-side):
    1. Validates `sourceConnectionId` exists, has non-`none` inline auth (not already referencing a `credentialId`), and does not conflict with an existing profile `id`.
    2. Derives default `allowedTokenOrigins` from the connection's `allowedOrigins` (or `new URL(conn.baseUrl).origin`) when omitted, and validates via `normalizeAllowedTokenOrigins()`.
    3. Deep-copies `conn.auth` and `conn.secrets` (including `privateKey`, `token`, `clientSecret`, `username`/`password`, OAuth refresh tokens) into a new `ConnectorCredentialProfile` via `CredentialProfileStore`.
    4. When `bindSourceConnection: true`, updates the source connection to set `credentialId: profile.id` and clears its redundant inline `secrets` so credentials live in one place.
    5. Returns the sanitized public profile + updated connection (`toPublic`), never exposing plaintext secrets.
- **Dashboard UI entry points**:
  - In `#conn-credentials-modal`: a **"Copy auth from existing connection…"** dropdown + button at the top when creating a new profile, which pre-fills Profile ID, Name, Auth Type, and Allowed Token Origins and submits via `/api/connector/credentials/copy-from-connection` (with a switch: *"Link source connection to this shared profile"*).
  - In the Connections table row (or Secrets modal): a **"Share Auth…"** action on connections with inline credentials that opens `#conn-credentials-modal` pre-selected to copy from that connection.

## Implementation Phases

### Phase 1: Preset Metadata & Scope Presets (`src/local-connector/presets.js`)
- Add optional UI metadata to `CONNECTOR_PRESETS` (`category`, `description`, `authLabels`).
- Expand `GOOGLE_SCOPE_PRESETS` with Drive, Sheets, YouTube, and YouTube Upload scopes alongside existing GCP scopes.

### Phase 2: Backend Credential Profile Parity & Copy/Promote API
- `src/local-connector/service.js`: Add `importCredentialServiceAccountJson(profileId, rawJson)` and `copyConnectionAuthToCredentialProfile(opts)`.
- `src/shared/orchestrator.js`: Wire `connectorSetCredentialSecrets` (`serviceAccountJson` handling) and `connectorCopyCredentialFromConnection`.
- `src/shared/dashboard-routes/connector-routes.js`: Add `POST /api/connector/credentials/copy-from-connection` (and ensure `POST /api/connector/credentials` / `secrets` handle `serviceAccountJson`).
- `src/shared/api-docs-catalog.js`: Register the new endpoint in lockstep.

### Phase 3: Wizard & Shared Credential Modal UI (`src/local-connector/dashboard-view.js`, `src/shared/css/common.scss`)
- Build `#conn-wizard-modal` (4-step adaptive wizard + header mode toggle + Step 3 shared profile picker/creator).
- Upgrade `#conn-credentials-modal` with dynamic auth-type fields (including Google Service Account JSON upload/paste + scope presets) and the **"Copy from existing connection"** flow.
- Add `.wizard-*` and `.cred-copy-*` dark-mode-native styles in `src/shared/css/common.scss`.

### Phase 4: Tests, Build & Visual Verification
- `tests/local-connector/connector-wizard.test.js`:
  - Backend tests for `importCredentialServiceAccountJson` and `copyConnectionAuthToCredentialProfile` (with `bindSourceConnection: true` and `false`, origin validation, duplicate ID rejection, zero secret leakage in responses).
  - Route tests for `POST /api/connector/credentials/copy-from-connection` and API docs catalog parity.
  - Markup + `node:vm` tests for `#conn-wizard-modal` (single-auth auto-skip, multi-auth selection, Service Account JSON auto-fill, Save & Test sequence, Advanced Form handoff) and upgraded `#conn-credentials-modal`.
- Run `npm run build`, `npm run check:invariants`, `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run test:coverage:ci`, and headless Chromium visual/console checks at `1440px` and `390px`.

## Files to Modify / Create

- `src/local-connector/presets.js` — preset categories, descriptions, friendly auth labels, expanded `GOOGLE_SCOPE_PRESETS`.
- `src/local-connector/service.js` — `importCredentialServiceAccountJson()` and `copyConnectionAuthToCredentialProfile()`.
- `src/shared/orchestrator.js` — controller wiring for shared credential Service Account import and copy-from-connection.
- `src/shared/dashboard-routes/connector-routes.js` — `POST /api/connector/credentials/copy-from-connection`.
- `src/shared/api-docs-catalog.js` — register new endpoint for route-parity CI check.
- `src/local-connector/dashboard-view.js` — `#conn-wizard-modal`, upgraded `#conn-credentials-modal`, and client-side controllers.
- `src/shared/css/common.scss` — `.wizard-*` styles (dark-mode, WCAG AA, `<=640px` responsive layout).
- `tests/local-connector/connector-wizard.test.js` — unit, route, and `node:vm` behavioural tests.
