# Elio-Inspired Security, Portability, SSH & Terminal Features — Implementation Plan

> **Status**: Planned
> **Date**: 2026-12-25
> **Baseline**: `v2.1.0` (`a86c8ae` on `main`, 8 services, 9 MCP App panels)
> **Scope**: 7 phased workstreams inspired by `localtonet/elio` adapted to `local-mcp`'s multi-service MCP gateway, security model, and loopback web dashboard.

## 1. Architectural Overview & Phase Ordering

Phases are ordered so foundational security primitives (Local vs Remote exposure gating and credential-failure circuit breaking) land **before** `local-ssh`, allowing the new SSH/SFTP service to inherit both protections from day one.

| Phase | Feature | Primary Modules | New Deps | Complexity |
| --- | --- | --- | --- | --- |
| **Phase 1** | Separate "Local vs Remote AI" Exposure Gate (Per Target) | `gateway-server.js`, `unified-mcp.js`, `mcp-service-base.js`, `mount-manager.js`, `local-db`, `local-connector`, `local-automation` | None | Medium |
| **Phase 2** | Failed-Auth Cooldown / Account-Lockout Guard | `src/shared/auth-cooldown.js`, `local-db`, `local-connector` (and later `local-ssh`) | None | Low–Medium |
| **Phase 3** | Encrypted Backup & Restore Bundle (`AES-256-GCM` + `scrypt`) | `src/shared/backup-manager.js`, `dashboard-server.js`, `shared-dashboard-view.js`, `bin/local-mcp.js` | None (`node:crypto`) | Medium |
| **Phase 4** | Parameterised Command Presets (`{{param:default}}`) | `src/shared/preset-runner.js`, `local-folder`, `local-terminal`, `service-dashboard-helpers.js` | None | Low–Medium |
| **Phase 5** | Managed SSH / SFTP Service (`local-ssh` — 9th Service) | `src/local-ssh/*`, `orchestrator.js`, `gateway-server.js`, `dashboard-server.js`, `unified-mcp.js` | `ssh2` | High |
| **Phase 6** | Detached Local PTY Supervisor (Shells Surviving Restarts) | `src/local-terminal/pty-supervisor.js`, `pty-manager.js`, `orchestrator.js` | None | Medium–High |
| **Phase 7** | Live System Metrics Strip, Signed Self-Updates & Portable Mode | `local-terminal/dashboard-view.js`, `update-manager.js`, `config.js`, `dashboard-routes` | None | Medium |

### Cross-Cutting Invariants (All Phases)
- **Fail-closed defaults**: Remote AI exposure defaults to `false` for newly sensitive targets; unknown/changed SSH host keys are always refused for AI tool calls; backup files without valid auth tags fail closed.
- **Zero plaintext secret leaks**: Secrets never appear in `/api/settings/export`, audit logs, SSE events, MCP tool responses, or DOM attributes.
- **Cross-platform CI parity**: Every phase must pass `format`, `build`, `check:invariants`, `lint`, `typecheck`, and `test:coverage:ci` (`>= 75/75/75`) on both `ubuntu-latest` and `windows-latest` (Node 22 & 24).
- **Dashboard UI rules**: All CSS lives in `src/shared/css/common.scss` (compiled via `npm run build`), `font-weight <= 500`, `font-size >= 12px`, `scope="col"`/`scope="row"` on all `<th>` elements, and accessible labels on all interactive controls.

---

## 2. Phase 1 — Separate "Local vs Remote AI" Exposure Gate (Per Target)

### Objective
Allow operators to keep local AI clients (stdio / loopback `127.0.0.1` / `::1`) working with sensitive Folder mounts, DB connections, Connector endpoints, Automation workflows, and future SSH hosts while **completely hiding** unapproved targets from remote/tunneled AI clients (e.g. Claude on the web, ChatGPT, or mobile clients arriving via Cloudflare Tunnel / Tailscale Funnel / LAN).

### Request Context Propagation
1. **Classify request locality in `src/shared/gateway-server.js`**:
   - Compute `isRemoteClient: boolean` using existing `isSameMachineRequest(req)` from `src/shared/rate-limiter.js`, plus checking for tunnel proxy headers (`cf-connecting-ip`, `tailscale-user-login`, or non-loopback `x-forwarded-for`).
   - Attach `{ isRemoteClient, clientIp, authMethod }` to the request context passed into `UnifiedMcpGateway`, `McpServiceBase`, and `RestRouter`.
   - Local stdio / loopback requests with no forwarded public IP get `isRemoteClient: false`; all tunneled, OAuth-from-internet, or non-loopback requests get `isRemoteClient: true`.
2. **Per-target opt-in flag (`allowRemoteMcp`)**:
   - **Folder mounts (`src/local-folder/mount-manager.js`)**: Add optional `allowRemoteMcp: boolean` per mount (default `true` on legacy migration for backwards compatibility, or configurable global policy `remoteMcpDefaultAllow: false` for newly added mounts). When `isRemoteClient === true`, `list_mounts` omits mounts with `allowRemoteMcp === false`, and every path-resolving tool (`read_file`, `search_files`, `write_file`, `git_*`, etc.) returns a uniform `403 / Mount not available to remote clients` error without leaking mount existence.
   - **Database connections (`src/local-db/connection-store.js`)**: Add `allowRemoteMcp: boolean` (default `false` for new connections). Remote clients cannot list, inspect, or query connections where `allowRemoteMcp !== true`.
   - **Connector endpoints & federated MCP servers (`src/local-connector/connection-store.js`)**: Add `allowRemoteMcp: boolean` (default `false` for new connections). Remote clients cannot list or call disabled-for-remote connections or federated tools.
   - **Automation workflows (`src/local-automation/workflow-store.js`)**: Add `allowRemoteMcp: boolean` (default `false` for new workflows) controlling whether `macro_<id>` is exposed in `tools/list` and callable over remote MCP.
3. **Global kill-switch & Dashboard UX**:
   - Add `settings.enforceRemoteTargetOptIn` (default `true`) in `src/shared/settings-store.js`.
   - Add a compact **"Remote AI"** toggle switch (`aria-label="Allow remote AI clients for <name>"`) on each mount row (`/folder`), DB connection row (`/db`), Connector row (`/connector`), and Workflow card (`/automation`), plus a subtle `Local-only` badge when off.
   - Include `isRemoteClient` in `AuditEntry` metadata (`remote: true/false`) so operators can distinguish local vs tunneled calls in the Audit Log.

### Tests & Verification
- `tests/shared/remote-exposure-gate.test.js`: Verify `isRemoteClient` classification (direct loopback vs `X-Forwarded-For` vs `cf-connecting-ip` vs Tailscale headers), target filtering in `list_*` tools, fail-closed rejection on direct tool calls by ID/name, and audit log tagging.

---

## 3. Phase 2 — Failed-Auth Cooldown / Account-Lockout Guard

### Objective
Prevent AI agent retry loops from triggering corporate/VPS account lockouts or IP bans when a saved password, database credential, or API token is rejected by an upstream target.

### Design (`src/shared/auth-cooldown.js`)
1. **Shared `AuthCooldownTracker` class**:
   - Keyed by `(serviceId, targetId, credentialFingerprint)` where `credentialFingerprint` is a short SHA-256 hash of the current secret/password value (never storing the raw secret).
   - Default cooldown window: **15 minutes** (`900_000 ms`, configurable via `settings.authCooldownMs`, bounded `60_000`–`3_600_000`).
   - API:
     - `check(serviceId, targetId, credentialFingerprint)` → `{ blocked: boolean, remainingMs: number, reason: string | null }`
     - `recordAuthFailure(serviceId, targetId, credentialFingerprint, reason)` → records timestamp and emits an audit/dashboard warning event.
     - `clearTarget(serviceId, targetId)` → called automatically whenever the user saves/rotates credentials in the dashboard so updated credentials work immediately without waiting 15 minutes.
     - `listActiveCooldowns()` → exposed in `/api/status` and service status endpoints for dashboard visibility + manual "Clear Cooldown" button.
2. **Service integrations**:
   - **`local-db`**: Trigger cooldown on Postgres `28P01`/`28000`, MySQL `ER_ACCESS_DENIED_ERROR` (`1045`), and Redis `WRONGPASS`/`NOAUTH` errors. Clear cooldown on `POST /api/db/connections` update.
   - **`local-connector`**: Trigger cooldown on upstream HTTP `401 Unauthorized` when using stored static credentials (excluding expired OAuth tokens that can be refreshed once). Clear cooldown on connection credential update.
   - **`local-ssh` (Phase 5)**: Trigger cooldown on SSH `All configured authentication methods failed` / password rejection. Clear immediately when the operator updates the host password or key.
3. **Actionable AI error message**:
   - When blocked, return a deterministic MCP tool error: `"Authentication for '<target>' is paused for <N>m after a rejected credential to prevent account lockout. Ask the operator to verify or update the saved credential in the Local MCP dashboard."`

### Tests & Verification
- `tests/shared/auth-cooldown.test.js`: Cooldown activation, immediate bypass when credential hash changes (password updated), expiry after window, manual clear, and integration tests for `local-db` and `local-connector` 401/auth-failure paths.

---

## 4. Phase 3 — Encrypted Backup & Restore Bundle (`AES-256-GCM` + `scrypt`)

### Objective
Provide a portable, passphrase-encrypted backup archive containing settings **and** reversible secrets (LLM API keys, DB passwords, Connector credentials/OAuth tokens, Cloudflare tunnel token, Playwright extension token, and Phase 5 SSH keys/passwords), plus an offline/CLI inspection command so Sam can recover a forgotten reversible token with the backup passphrase without overwriting a live setup.

### Design (`src/shared/backup-manager.js`)
1. **File format (`local-mcp-backup-v1.enc.json`)**:
   ```json
   {
     "format": "local-mcp-encrypted-backup",
     "version": 1,
     "createdAt": "2026-12-25T15:00:00.000Z",
     "appVersion": "2.1.0",
     "kdf": { "name": "scrypt", "N": 32768, "r": 8, "p": 1, "salt": "<base64-32B>", "keyLen": 32 },
     "cipher": { "name": "aes-256-gcm", "iv": "<base64-12B>", "tag": "<base64-16B>" },
     "ciphertext": "<base64>"
   }
   ```
   - Uses Node.js built-in `node:crypto` (`crypto.scrypt` with `maxmem: 128 * 1024 * 1024` and `aes-256-gcm`) — zero native binary build dependencies across Windows/macOS/Linux.
   - Minimum passphrase length: 10 characters (enforced in API and CLI).
   - **What is included**: `settings.json` (normalised), `llm-secrets`, `db` connection secrets, `connector` secrets, `automation` workflow definitions (non-hashed metadata), `ssh` host profiles & vault identities (Phase 5).
   - **What is excluded / preserved**: One-way hashed Master Keyring tokens (`keys.json` hashes can optionally be migrated as-is, with a clear UI note that raw bearer tokens cannot be recovered from hashes); existing known SSH host keys / TLS pins on the target machine are **never overwritten** by an older backup (additive merge only, matching Elio's safety rule).
2. **Loopback-only Dashboard API routes (`src/shared/dashboard-server.js`)**:
   - `POST /api/backup/export` (loopback-only): accepts `{ passphrase, includeSecrets: true }`, returns `application/json` download with `Content-Disposition: attachment; filename="local-mcp-backup-YYYYMMDD.enc.json"`.
   - `POST /api/backup/inspect` (loopback-only): accepts `{ backup, passphrase }`, decrypts in memory and returns a structured manifest (and masked/revealable reversible secret entries) **without mutating disk state**.
   - `POST /api/backup/restore` (loopback-only): accepts `{ backup, passphrase, mode: 'merge' | 'replace' }`, validates schema and auth tag before writing atomically (`0o600`), then triggers live store reloads.
3. **CLI commands (`bin/local-mcp.js`)**:
   - `local-mcp backup export [--out <file>]` (prompts securely for passphrase via `@clack/prompts` password input).
   - `local-mcp backup inspect <file> [--secret <path>]` (decrypts and prints manifest or a specific reversible token so Sam can retrieve a forgotten API key or password directly).
   - `local-mcp backup restore <file> [--merge|--replace]`.
4. **Dashboard UI (`src/shared/shared-dashboard-view.js`)**:
   - Extend the existing **Export / Import** card with an **Encrypted Full Backup (Includes Secrets)** subpanel: Export Encrypted Backup, Inspect Backup (modal with click-to-reveal per secret), and Restore Encrypted Backup, alongside the existing plain secret-free config export.

### Tests & Verification
- `tests/shared/backup-manager.test.js`: Round-trip encrypt/decrypt, wrong passphrase rejection (`ERR_OSSL_EVP_BAD_DECRYPT` / auth tag mismatch), tampered ciphertext/IV/tag rejection, passphrase length validation, loopback-only enforcement on HTTP routes, additive host-key preservation on restore, and CLI `backup inspect` redaction/reveal behaviour.

---

## 5. Phase 4 — Parameterised Command Presets (`{{param:default}}`)

### Objective
Upgrade static allowlisted presets in `local-folder` and `local-terminal` to support named parameters with optional defaults (e.g. `git checkout {{branch:main}}`, `npm test -- --test-name-pattern {{pattern}}`) while strictly preserving `shell: false` argument safety and never breaking literal brace templates like `docker ps --format '{{.Names}}'`.

### Design (`src/shared/preset-runner.js`)
1. **Strict placeholder parser (`parsePresetPlaceholders(args)`)**:
   - Recognises only `{{name}}` or `{{name:defaultValue}}` where `name` matches `/^[A-Za-z_][A-Za-z0-9_-]{0,39}$/`.
   - Any other brace syntax (e.g. `{{.Names}}`, `{{ $x }}`) is left verbatim as literal text.
   - Optional per-parameter validation rules in preset definition: `params: { branch: { pattern: '^[A-Za-z0-9._/-]+$', description: 'Git branch name', default: 'main' } }`.
2. **Safe substitution (`resolvePresetArgs(rawArgs, paramValues, paramDefs)`)**:
   - Substitutes values **per `argv` element** after splitting — never re-parsing through a shell (`shell: false` remains mandatory).
   - Rejects NUL bytes (`\0`), CR/LF control characters, and values failing an optional regex `pattern`, or values starting with `-` when `allowLeadingDash !== true` (prevents option injection into tools like `git` or `rg`!).
   - Missing required parameter (no default and not provided) fails closed with a clear list of missing parameter names.
3. **MCP Tool & Dashboard Integration**:
   - Update `folder_run_preset` and `terminal_run_preset` input schemas to accept optional `params: Record<string, string>`.
   - Update `preset` listing/descriptions so AI agents see the declared parameter names and defaults.
   - In the dashboard Presets table (`/folder` and `/terminal`), clicking **Run** on a parameterised preset opens a clean `window.lmcpConfirm`-style parameter form modal pre-filled with defaults before executing.

### Tests & Verification
- `tests/shared/preset-params.test.js`: Placeholder extraction, Go/Docker `{{.Names}}` preservation, default fallback, missing required param error, leading-dash option-injection rejection, control-character rejection, and `shell: false` argv isolation tests.

---

## 6. Phase 5 — Managed SSH / SFTP Service (`local-ssh` — 9th Service)

### Objective
Add a dedicated, security-hardened **Local SSH** service (`src/local-ssh/`) letting AI agents and operators run commands and transfer files over SSH/SFTP on explicitly approved hosts (e.g. `pq-vps` or home-lab servers) with `~/.ssh/config` & Ansible import, strict host-key TOFU pinning, separate command vs file-transfer permissions, and multi-host fan-out execution.

### Dependency & Module Layout
- **Runtime dependency**: `ssh2` (pure JS/optional crypto, MIT license, battle-tested SSH2 + SFTP client for Node.js 22+).
- **New directory**: `src/local-ssh/`
  - `host-store.js`: Encrypted host & identity vault (`~/.local-mcp/ssh-hosts.json` + `ssh-known-hosts.json`, `0o600`), nested groups with inherited defaults (user, port, identity, jump host, keep-alive), per-host `allowAiCommands: boolean` (default `false`), `allowAiFiles: boolean` (default `false`), `allowRemoteMcp: boolean` (default `false`, integrates with Phase 1), and operator notes (never sent to AI tools).
  - `config-importer.js`: Safe, idempotent importers for `~/.ssh/config` (supporting `Include`, `Host`, `HostName`, `User`, `Port`, `IdentityFile`, `ProxyJump`, `SetEnv`) and Ansible INI/YAML inventories. Rejects UNC/network key paths (`\\host\share\...`), never imports plaintext passwords from third-party files, and flags `ProxyCommand` entries for explicit operator approval before first use.
  - `ssh-client.js`: Connection pool with jump-host chaining (`ProxyJump`), strict TOFU host-key verification against `ssh-known-hosts.json` (AI calls **refuse** unknown or changed host keys — only operator-initiated dashboard test/connect can pin a new host key), Phase 2 `AuthCooldownTracker` integration, and bounded command timeout (default 30s, max 120s) + 64 KB output cap.
  - `tools.js`: 7 MCP tools:
    1. `ssh_list_hosts` (read-only; lists approved hosts, groups, tags, never passwords/keys/notes; filtered by `isRemoteClient`)
    2. `ssh_exec` (runs a single command on one approved host; requires `allowAiCommands`; returns exit code, stdout/stderr capped at 64 KB, duration)
    3. `ssh_exec_batch` (multi-host fan-out across up to 10 approved hosts with bounded concurrency; returns structured per-host exit codes, durations, and output, plus failed-host list)
    4. `ssh_read_file` (read-only; reads up to 64 KB over SFTP or POSIX `head -c`; requires `allowAiCommands` or `allowAiFiles`)
    5. `ssh_list_dir` (read-only; lists remote directory over SFTP)
    6. `ssh_upload_file` (write; requires `allowAiFiles` + ApprovalQueue; local path must be inside an approved `local-folder` mount and never inside `~/.local-mcp/`)
    7. `ssh_download_file` (write; requires `allowAiFiles` + ApprovalQueue; destination must be inside an approved `local-folder` mount)
  - `service.js`: `LocalSshService extends McpServiceBase`, wired into `orchestrator.js`, `gateway-server.js` (`/ssh/mcp`), `unified-mcp.js`, `dashboard-server.js` (`/ssh` + `/api/ssh/*`), and `api-docs-catalog.js`.
  - `dashboard-view.js` & `mcp-app/`: `/ssh` dashboard page (matching `common.scss` and shared components: Setup Guide, Overview, Host Library table with group/tag filter, Test Connection & TOFU Host-Key Pinning modal, Import `~/.ssh/config` / Ansible wizard, Multi-Host Command Runner with "Retry Failed" button, Per-Tool Access, Audit Log) + 10th Antigravity MCP App panel.

### Security Invariants
- Two independent opt-ins required for AI commands (global SSH AI toggle + per-host `allowAiCommands`), two separate opt-ins for SFTP file transfers (`allowAiFiles`), and a third opt-in (`allowRemoteMcp`) for remote/tunneled AI clients.
- Local paths in `ssh_upload_file` / `ssh_download_file` are strictly confined to mounted `local-folder` workspaces via `MountManager` + `path-safety.js` (never raw arbitrary filesystem paths, never `~/.local-mcp/`).
- No `ProxyCommand` shell execution without explicit per-device operator consent hash.

### Tests & Verification
- `tests/local-ssh/host-store-and-importer.test.js`: `~/.ssh/config` parsing (`Include`, `ProxyJump`, UNC path rejection), Ansible INI/YAML parsing, group default inheritance, idempotent re-import.
- `tests/local-ssh/ssh-tools.test.js`: Mock SSH/SFTP server tests for TOFU host-key rejection on unknown/changed keys, `allowAiCommands` vs `allowAiFiles` vs `allowRemoteMcp` isolation, `AuthCooldownTracker` 15-min lockout on bad password, `ssh_exec_batch` partial failure & retry, and `local-folder` mount confinement on SFTP transfers.
- `tests/local-ssh/ssh-dashboard.test.js`: `/ssh` HTML contract, inline script syntax check, and `/api/ssh/*` route tests.

---

## 7. Phase 6 — Detached Local PTY Supervisor (Shells Surviving Restarts)

### Objective
Decouple `local-terminal` PTY lifetimes from the main `local-mcp` daemon process so interactive shells, dev servers, and long-running builds keep running across `Quick Restart`, `Full Restart`, and self-updates, and automatically reattach in the xterm.js dashboard and MCP tools.

### Design (`src/local-terminal/pty-supervisor.js`)
1. **Lightweight Detached Sidecar Worker**:
   - Spawned detached (`detached: true`, `stdio: 'ignore'`, `unref()`) as a single Node.js child process (`src/local-terminal/pty-supervisor-worker.js`) listening on a local Unix domain socket (`~/.local-mcp/run/pty-supervisor.sock`, `0o600`) on Linux/macOS or a per-user named pipe (`\\.\pipe\local-mcp-pty-<uidHash>`) on Windows, protected by a per-boot/persisted 32-byte IPC token (`~/.local-mcp/run/pty-supervisor.json`, `0o600`).
   - Holds the `node-pty` instances and ring-buffered scrollback (capped at 512 KB per session).
2. **Protocol & Reattachment**:
   - Line-delimited JSON-RPC over IPC socket: `create`, `write`, `resize`, `read`, `list`, `kill`, `subscribe` (streaming output chunks back to `PtyManager` for xterm.js WebSocket/SSE).
   - On `local-mcp` startup, if `settings.services.terminal.persistSessionsAcrossRestarts === true` (opt-in toggle in `/terminal` settings, default `false` initially for safe rollout), `PtyManager` connects to an existing healthy supervisor socket, adopts all live sessions, and restores their scrollback into `/terminal`.
   - On `local-mcp stop` (explicit user stop, not restart/update), if `persistSessionsAcrossRestarts` is false, gracefully terminate the supervisor; if true, leave running sessions alive and show a clear notice (with a **"Stop All Persistent Shells"** button in `/terminal`).
3. **Fallback & Safety**:
   - If the supervisor cannot start or IPC fails, `PtyManager` falls back cleanly to in-process `node-pty` with a diagnostic warning.
   - `Elevated` terminal sessions are **never** persisted across daemon restarts (always terminated on restart for least-privilege hygiene).

### Tests & Verification
- `tests/local-terminal/pty-supervisor.test.js`: Spawn detached supervisor, create session, disconnect client, reconnect new `PtyManager` instance, verify session survives with buffered output intact, verify IPC token rejection on unauthorised socket clients, and verify elevated sessions are excluded from persistence.

---

## 8. Phase 7 — Live System Metrics Strip, Signed Self-Updates & Portable Data Mode

### Objective
Bundle three high-polish operational upgrades from Elio into a clean final phase:
1. **Live System Metrics Strip in `local-terminal`**:
   - Add `GET /api/terminal/host-metrics` (loopback/dashboard-only, cached 5s) returning strictly numeric `{ cpuPct, memUsedBytes, memTotalBytes, diskUsedPct, loadAvg: [1, 5, 15], uptimeSec }` using Node's `node:os` (`cpus()`, `totalmem()`, `freemem()`, `loadavg()`, `uptime()`) plus `fs.statfs()` for root/mount disk usage (zero shell spawning!).
   - Render a compact status strip under the xterm.js container in `src/local-terminal/dashboard-view.js`: `CPU 12% · Memory 3.1 / 16 GB · Disk 61% · Load 0.42` (updating every 5s when the `/terminal` tab is visible via `document.visibilityState`, pausing when hidden).
2. **Signed Self-Update Verification (`src/shared/update-manager.js`)**:
   - Embed Local MCP's pinned Ed25519 release public key in `src/shared/update-manager.js`.
   - Before `executeUpdate()` extracts a downloaded tarball, fetch the accompanying release checksum/signature asset (`SHA256SUMS` + `SHA256SUMS.sig` from GitHub Releases) and verify both the Ed25519 signature (`crypto.verify(null, ...)`) and the tarball's SHA-256 digest.
   - Support `settings.requireSignedUpdates` (default `true` for GitHub release tarballs; cleanly falls back with a clear operator warning or disables one-click apply if running from a package manager/unsigned dev build).
3. **Portable Data Mode (`src/shared/config.js`)**:
   - Before falling back to `~/.local-mcp`, check if a `data/` directory exists alongside the resolved package/install root (and `LOCAL_MCP_DATA_DIR` is not explicitly set).
   - When active, keep all config, logs, SQLite audit DB, caches, and backups inside `./data/`, and surface a `Portable Mode` pill in `/hub?tab=system`.

### Tests & Verification
- `tests/shared/host-metrics-and-portable.test.js`: Numeric-only metrics schema validation, `fs.statfs` fallback handling, portable `./data` detection precedence vs `LOCAL_MCP_DATA_DIR`.
- `tests/shared/update-signature.test.js`: Valid Ed25519 signature + SHA-256 match passes; tampered tarball, wrong key, or missing signature fails closed when `requireSignedUpdates` is enabled.

---

## 9. Rollout & Commit Checklist

For each phase (`1` through `7`):
1. Implement code changes with strict `// @ts-check` JSDoc types and `common.scss` styling.
2. Add targeted unit and integration tests covering happy paths, security boundaries, and cross-platform (Windows + POSIX) edge cases.
3. Run `npm run format && npm run build && node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci` and confirm `0` failures and coverage `>= 75/75/75`.
4. Commit to `main` with the next sequential 5-digit prefix (`00477+`) and verify all 4 GitHub Actions CI matrix jobs (`ubuntu-latest` & `windows-latest`, Node 22 & 24) pass green before moving to the next phase.
