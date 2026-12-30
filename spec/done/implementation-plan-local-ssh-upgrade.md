# Local SSH Upgrade Plan

**Mode:** Read-only audit across `src/local-ssh/**`, `src/shared/dashboard-routes/ssh-routes.js`, `src/shared/orchestrator.js`, `src/shared/css/common.scss`, `src/shared/mcp-app-base.css`, `src/shared/service-dashboard-helpers.js`, `src/shared/client/service-dashboard-client.js`, and `tests/local-ssh/**` (`v3.4.0` @ `00563`, `13a13d8`). Only this plan file is written.

## Executive Summary & Baseline

- **Baseline test run:** `node --test --experimental-test-coverage --test-coverage-include='src/local-ssh/**' tests/local-ssh/*.test.js`
  - **Node:** `v22.24.0` | **Exit:** `0` — **24 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** across **5 suites** in **2,455.11 ms** (~2.46 s).
  - **Aggregate coverage:** **86.58% lines / 62.13% branches / 80.00% functions**.
  - **Lowest files (L / B / F):** `tools.js` (76.63 / **34.46** / 76.00), `dashboard-view.js` (100.00 / **48.86** / 85.71), `ssh-client.js` (**74.97 / 63.64 / 74.63**), `service.js` (96.18 / **66.67** / 84.00).
  - **Highest files:** `tunnel-manager.js` (77.73 / 83.78 / 84.62), `config-importer.js` (90.00 / 76.87 / 100), `host-store.js` (95.83 / 75.36 / 84.62).
- **Top risks (merged across Tracks A–D):**
  1. **Fail-open operator approval bypass in `ssh_tunnel_open`, `ssh_remote_fs`, and `ssh_sync_dir`:** `LocalSshService._buildToolContext` provides `ctx.requireApproval(toolName, args)`, not `ctx.requestApproval`, so `if (ctx?.requestApproval)` evaluates `false` and silently bypasses approval (`tools.js:537, 629, 797`, `service.js:196`).
  2. **TOCTOU symlink following, root-delete bypass, and byte-budget race:** `ssh_sync_dir` calls `readFile` without `O_NOFOLLOW`, skips post-approval re-validation, and silently no-ops `direction: 'download'` (`tools.js:759-813`); `validateRemotePath(..., { forbidRoot: true })` misses `/.`, `/..`, `/./`, and `/tmp/../..` before `rm -rf` (`tools.js:109-117, 623-624`); `ssh_read_batch` races 4 concurrent workers up to `4× maxTotalBytes` and slices UTF-16 code units with a UTF-8 byte count (`tools.js:675-696`).
  3. **Broken tunnel forwarding backend & stale credential cache:** `LocalSshService` instantiates `new SshTunnelManager()` with no `forwardFactory`, so every incoming TCP connection is immediately destroyed (`service.js:102`, `tunnel-manager.js:96-106`); `computeCredentialFingerprint` omits `privateKey` content and `passphrase`, preventing cooldown reset and pool eviction on key rotation (`ssh-client.js:189-196`).
  4. **Critical test coverage holes:** `tools.js` sits at **34.46% branches** (`ssh_exec_batch`, `ssh_read_file`, `ssh_list_dir`, `ssh_tunnel_close`, happy-path `ssh_upload_file`, and `ssh_sync_dir` `dryRun: false` are 0% covered); `SshTunnelManager` forwarding is 0% exercised; 5 `createTempDir` call sites omit `t` and leak temp dirs.
  5. **Accessibility & UI regressions:** MCP App Hosts `<table>` lacks `aria-label` and keyboard-scrollable `.table-wrap` (`mcp-app/app.js:73-74`); `#ssh-batch-output` lacks bounded scroll container and `aria-live="polite"` (`dashboard-view.js:389`); `.chip-check`, `.tool-toggle-item.pill`, `.lmcp-tab-btn`, and `mcp-app-base.css` controls lack `@media (pointer: coarse)` 44×44 px touch targets (`common.scss:5060-5114`, `mcp-app-base.css:139-180`).

## Assumptions & Resolved Defaults

- **Resolved defaults (non-blocking):**
  - Use only Node 22 built-ins and already-installed repo packages (`ssh2@^2.0.0`, `tinyglobby@^0.2.17`) — zero new runtime npm dependencies.
  - Keep existing tool names and response envelopes backward-compatible while closing approval, TOCTOU, and path-validation holes.
  - Dashboard contrast already passes WCAG 2.2 AA (`common.scss` and `mcp-app-base.css`); defer colour-token churn.
  - Note: `npm run check:invariants` currently warns `[active-plan-count] Found >4 active plans in spec/` while read-only audit plans coexist; do not archive or remove unrelated plans during implementation unless instructed.
- **Signed-off decisions (`1a, 2a, 3a` — approved 2026-12-30):**
  1. **`ssh_tunnel_open` forwarding backend (`SshTunnelManager` `forwardFactory`):**
     - **1a. Wire `forwardFactory` in `LocalSshService` using `_sshClient.withConnection` + `conn.forwardOut` with approval, post-approval re-checks, and `remoteHost` validation (Recommended)** — *Turns a currently dead feature (every connection destroyed) into a working, audited loopback port forwarder using already-installed `ssh2`.*
     - **1b. Disable/remove `ssh_tunnel_open` until a dedicated remote-target allowlist policy is designed** — *Eliminates dead surface area and lateral-movement risk immediately, at the cost of removing port forwarding.*
  2. **`ssh_sync_dir` `direction: 'download'`:**
     - **2a. Implement bounded SFTP recursive download (with SecretGuard, symlink skipping, `O_NOFOLLOW`, `assertNotInsideLocalMcpDataDir`, and concurrency/size caps) alongside hardened upload (Recommended)** — *Completes the declared tool contract instead of silently returning `fileCount: 0`.*
     - **2b. Throw an explicit unsupported error for `direction: 'download'` and harden upload only** — *Smaller diff (`S`), but leaves download unimplemented.*
  3. **SSH Agent auth (`SSH_AUTH_SOCK` / Windows named pipe) & ProxyJump bastion pooling:**
     - **3a. Include opt-in SSH Agent auth, TCP keepalives (`15s` / `3`), and ProxyJump bastion pooling in this upgrade (Recommended)** — *Unblocks passphrase-protected keys without storing secrets in the vault and prevents repeated bastion handshakes/fail2ban triggers with zero new dependencies.*
     - **3b. Defer SSH Agent auth and ProxyJump pooling; ship only TCP keepalives now** — *Tighter scope focused purely on hardening.*

## Ordered Atomic Phases

### - [ ] Phase 1: Approval Fail-Closed, Path/TOCTOU Hardening & Client Safety
- **Files:**
  - `src/local-ssh/tools.js`
  - `src/local-ssh/service.js`
  - `src/local-ssh/ssh-client.js`
  - `src/local-ssh/host-store.js`
  - `src/local-ssh/config-importer.js`
  - `src/shared/orchestrator.js`
  - `src/shared/dashboard-routes/ssh-routes.js`
- **Specs:**
  - **Approval fail-closed & TOCTOU (`tools.js:532-552, 629-632, 797-803`, `service.js:196`):**
    - Replace all three `if (ctx?.requestApproval)` blocks in `ssh_tunnel_open`, `ssh_remote_fs`, and `ssh_sync_dir` with unconditional `await ctx.requireApproval(toolName, { ... })` passing structured args (including exact `remoteHost:remotePort` for tunnels).
    - Re-run `resolveAuthorisedHost`, `options.getReadOnly()`, and mount/data-dir checks immediately after `requireApproval` returns.
  - **Root-delete bypass (`tools.js:109-117, 623-624`):**
    - Normalise with `path.posix.normalize(p)` before checking for root (`/`, `/.`, `/..`, `/*`) and reject `..` segments when `forbidRoot` is true.
  - **Sync-dir symlink TOCTOU & bounded reads (`tools.js:760-822`):**
    - Open each upload file with `O_RDONLY | (O_NOFOLLOW ?? 0)`, verify `fh.stat().isFile()`, re-check `checkSecretGuard(item.relPath)` and `assertNotInsideLocalMcpDataDir`, and read via a bounded chunk loop capping both file size and remaining `maxTotalBytes`.
    - Create missing remote parent directories (`sftp.mkdir` recursive helper) and propagate `signal: ctx.signal` to `execCommand` (`ssh_remote_fs:633`) and `sftpWriteFile` / `sftpReadBytes` (`ssh_sync_dir:809`).
    - Align `ssh_remote_fs` timeout/output cap with `cfg.defaultTimeoutMs` and `cfg.maxOutputBytes` (`tools.js:633, 641`).
  - **Read-batch budget race & UTF-8 slicing (`tools.js:675-698`, `ssh-client.js:796-815`):**
    - Reserve byte budget synchronously before dispatching each worker and refund unused bytes upon settlement; stop calling `text.slice(0, used)` (UTF-16) on UTF-8-capped output.
    - Document or fix the `sftpReadBytes` inclusive `end: maxBytes` `+1` probe cleanly.
  - **Client pooling, fingerprint, truncation & hygiene (`ssh-client.js:189-196, 657-662, 810`, `host-store.js:460-479`, `orchestrator.js:1973-1976, 2010, 2023`, `ssh-routes.js:183`, `config-importer.js:61-73`):**
    - Hash resolved `privateKey` buffer (SHA-256) and `secrets.passphrase || ''` inside `computeCredentialFingerprint`.
    - Add a short grace timer (250–500 ms) after truncation `stream.destroy()` in `execCommand` and `sftpReadBytes` so stalled remotes settle promptly with `truncated: true` and ignore late `error` events.
    - Call `this.sshService.sshClient.evictHost(id)` inside `orchestrator.js:sshDeleteHost`.
    - Reject storing non-empty secrets for unknown `hostId`s in `setHostSecrets` (still allowing clearing missing IDs).
    - Enforce `rawHosts.length > 10` in `ssh-routes.js:183` (matching `ssh_exec_batch` schema), increment `commandsExecuted` only after `execCommand` resolves (`orchestrator.js:2023`), and replace sync `realpathSync.native` with async `realpath` in `defaultReadInclude` (`config-importer.js:61-73`).
- **Acceptance criteria:**
  - `ssh_tunnel_open`, `ssh_remote_fs`, and `ssh_sync_dir` invoke `ctx.requireApproval` and abort on denial or post-approval read-only flip.
  - `ssh_remote_fs` `rm` rejects `/.`, `/..`, `/./`, and `/tmp/../..`.
  - Rotating a host's private key or passphrase immediately changes `computeCredentialFingerprint` and evicts stale pooled connections.
  - `ssh_read_batch` never exceeds `maxTotalBytes` across concurrent workers and never corrupts multi-byte UTF-8 text.
- **Verification commands:**
  - `node --test tests/local-ssh/ssh-tools.test.js tests/local-ssh/tunnels-and-fs.test.js tests/local-ssh/host-store-and-importer.test.js tests/local-ssh/ssh-routes.test.js`

### - [ ] Phase 2: Tunnel Backend, Sync Download, SSH Agent, ProxyJump Pooling & Glob Includes
- **Files:**
  - `src/local-ssh/service.js`
  - `src/local-ssh/tunnel-manager.js`
  - `src/local-ssh/ssh-client.js`
  - `src/local-ssh/tools.js`
  - `src/local-ssh/config-importer.js`
- **Specs:**
  - Per decision `1a`: construct `_sshClient` before `_tunnelManager` in `service.js:102-109` and pass a `forwardFactory` that resolves the host via `_hostStore.resolveHost(hostId)`, acquires a pooled connection via `_sshClient.withConnection(...)`, and returns `conn.forwardOut('127.0.0.1', 0, remoteHost, remotePort, cb)` with socket cleanup on close/error (or disable `ssh_tunnel_open` under `1b`).
  - Per decision `2a`: implement `ssh_sync_dir` `direction: 'download'` with recursive SFTP walk, bounded `runWithConcurrency`, `checkSecretGuard`, `assertNotInsideLocalMcpDataDir`, symlink skipping, `O_NOFOLLOW` writes, and `maxFiles`/`maxTotalBytes` caps; run upload transfers with bounded concurrency (e.g., 4) after deduplicated parent `mkdir` (or throw explicit unsupported error under `2b`).
  - Per decision `3a`: add optional SSH Agent auth (`process.env.SSH_AUTH_SOCK` on POSIX, `\\.\pipe\openssh-ssh-agent` on Win32, included in `credFingerprint`), TCP keepalives (`keepaliveInterval: 15_000`, `keepaliveCountMax: 3`), and ProxyJump bastion connection pooling with `inFlight` refcounting and parent-drop eviction (or keepalives-only under `3b`).
  - Enable glob `Include` patterns (`~/.ssh/config.d/*.conf`) in `config-importer.js:139-142` using already-installed `tinyglobby` (or Node 22 `fs.promises.glob`) strictly scoped to `~/.ssh/` with `followSymbolicLinks: false`, deterministic sort, and existing `MAX_INCLUDE_COUNT` / `MAX_INCLUDE_DEPTH` caps.
  - Expose `activeTunnelCount` / `activeTunnels` and `pooledConnectionCount` in `buildPanelState`, `getHealth`, and `getStatus` (`service.js:138-159, 273-313`).
- **Acceptance criteria:**
  - An opened SSH tunnel forwards TCP traffic end-to-end and cleans up sockets on close/idle timeout (under `1a`).
  - `ssh_sync_dir` downloads and uploads nested directories safely within caps (under `2a`).
  - `Include config.d/*.conf` resolves safely inside `~/.ssh/` without following symlinks outside it.
- **Verification commands:**
  - `node --test tests/local-ssh/tunnels-and-fs.test.js tests/local-ssh/host-store-and-importer.test.js tests/local-ssh/ssh-tools.test.js`

### - [ ] Phase 3: Dashboard & MCP App Accessibility, Touch Targets & State Consistency
- **Files:**
  - `src/local-ssh/dashboard-view.js`
  - `src/local-ssh/mcp-app/app.js`
  - `src/local-ssh/mcp-app/template.html`
  - `src/shared/css/common.scss`
  - `src/shared/mcp-app-base.css`
  - `src/shared/service-dashboard-helpers.js`
  - `src/shared/client/service-dashboard-client.js`
- **Specs:**
  - **High-severity fixes:**
    - Add `aria-label="SSH Host Library"` to the MCP App Hosts `<table>` and `tabindex="0" role="region" aria-label="SSH Host Library"` to its `.table-wrap` (`mcp-app/app.js:73-74`); render the new `activeTunnelCount` / `pooledConnectionCount` summary row cleanly.
    - Style `#ssh-batch-output` with a bounded scroll container (e.g., `.lmcp-playground-output` or shared `.code-output`) and add `aria-live="polite"` plus `aria-busy="true"` during execution (`dashboard-view.js:389, 870-893`).
    - Add `min-height: 44px; min-width: 44px;` under `@media (pointer: coarse)` for `.chip-check`, `.tool-toggle-item.pill`, `.lmcp-tab-btn`, and `mcp-app-base.css` buttons/inputs (`common.scss:5060-5114`, `mcp-app-base.css:139-180`); increase `.tool-toggle-grid` row gap under `pointer: coarse` (or adjust `.switch.switch-sm::after` inset at `common.scss:5110`) to prevent overlapping hit areas.
  - **Medium & low cleanups:**
    - Fix optimistic Read-Only OFF state flicker by reading `data-ro-off-label` / `data-ro-off-class` from `renderSecurityPostureCardHtml()` (`service-dashboard-client.js:1009-1013` vs `dashboard-view.js:163-164`).
    - Standardise all 3 SSH modals to display validation/server errors in the inline `role="alert"` box without duplicate error toasts (`dashboard-view.js:669-840`).
    - Remove redundant `aria-label` overrides on `#ssh-import-format`, `#ssh-import-content`, and `#ssh-batch-toggle-all` (WCAG 2.5.3, `dashboard-view.js:292, 299, 364`).
    - Replace native `title="..."` on fingerprints and Read-Only lock hints (`dashboard-view.js:58, 402, 409, 416`) with `data-tooltip` / `aria-describedby` / inline `.lock-hint`.
    - Add `role="status" aria-live="polite"` to `#hosts-wrap` empty/loading state (`mcp-app/template.html:57`).
    - Restore `prevDisabled` in `toggle-tool` (`service-dashboard-client.js:1338`, matching `toggle-tool-group:1365`).
    - Toggle `aria-invalid="true"` (clearing on `input`/`change`) on `#ssh-host-hostname` / `#ssh-host-port` validation errors (`dashboard-view.js:252, 668-685`), add explicit `id`/`for=` pairs to `.chip-check` (`:377`) and `renderToolTogglesHtml` switches (`service-dashboard-helpers.js:567, 584`), add visible `<label for="ssh-batch-cmd">Command</label>` (`dashboard-view.js:383`), and replace local `fetchJsonWithTimeout` wrapper (`:642-654`) with direct `window.lmcpPostJson`.
  - **`[Live-Browser Check]`** Verify 5-column Host Library table wrapping/scrollability, `#ssh-batch-output` JSON readability, focus rings, `.danger-state` fields, and 44×44 px touch hit-boxes at 375 px, 768 px, and 1280 px+.
- **Acceptance criteria:**
  - MCP App Hosts table is keyboard-scrollable and announced cleanly; `#ssh-batch-output` stays bounded on 375 px viewports.
  - Read-Only OFF toggle does not flicker between `STANDARD` and `PROTECTED`.
  - Zero duplicate modal + toast error announcements and zero WCAG 2.5.3 label mismatches.
- **Verification commands:**
  - `node --test tests/local-ssh/ssh-dashboard.test.js tests/shared/dashboard-ui.test.js tests/shared/dashboard-script-syntax.test.js`
  - Run repo stylesheet build/check script configured in `package.json`.

### - [ ] Phase 4: Test Suite Hardening & Branch Coverage Closure
- **Files:**
  - `tests/local-ssh/tunnels-and-fs.test.js`
  - `tests/local-ssh/ssh-tools.test.js`
  - `tests/local-ssh/ssh-dashboard.test.js`
  - `tests/local-ssh/host-store-and-importer.test.js`
  - `tests/local-ssh/ssh-routes.test.js`
- **Specs:**
  - Add real TCP forwarding tests for `SshTunnelManager` (mock `forwardFactory` returning echo duplex stream, `net.connect`, `bytesIn`/`bytesOut`, active connection count, port refusal after `closeTunnel`/`closeAll`, and idle timeout) (`tunnels-and-fs.test.js:13-35`).
  - Add approval-denial and post-approval TOCTOU tests for `ssh_tunnel_open`, `ssh_remote_fs` (including `/.`/`/..` root-delete rejection), and `ssh_sync_dir` (`dryRun: false`) wired through real `LocalSshService._buildToolContext` (`tunnels-and-fs.test.js:82-129`).
  - Cover all previously untested tool handlers in `ssh-tools.test.js`: `ssh_exec_batch`, `ssh_read_file`, `ssh_list_dir`, `ssh_upload_file` (success + `~/.local-mcp/` block + non-regular file), `ssh_tunnel_close`, and `ssh_sync_dir` (upload + download + caps).
  - Cover `ManagedSshClient` `execCommand` timeout/abort/UTF-8 truncation grace settlement, `sftpListDir` (>500 truncation), `sftpReadFile`, `sftpWriteFile`, `computeCredentialFingerprint` key/passphrase rotation, SSH Agent config, and ProxyJump pooling.
  - Strengthen `ssh_read_batch` mock to respect `maxBytes` and assert per-file statuses and exhaustion errors (`tunnels-and-fs.test.js:67-71, 102-107`).
  - Update `ssh-dashboard.test.js:89-109` to assert all 13 SSH tools + 2 panel tools, and replace fragile snippet regexes (`:14-87`) with structural/DOM-harness assertions lifting `dashboard-view.js` above 75% branches.
  - Add direct unit tests for `SshHostStore.deleteHost()` (clearing secrets), `removeKnownHostKey()`, `setHostSecrets` unknown-host rejection, and glob `Include` resolution (`host-store-and-importer.test.js`).
  - Fix temp-dir leaks by passing `t` to all 5 `createTempDir(..., t)` call sites (`host-store-and-importer.test.js:279, 359`, `ssh-tools.test.js:389, 490, 551`), split the 1,019 ms ProxyJump monolith (`ssh-tools.test.js:387-486`) using mock timers where safe, remove swallowed symlink `.catch(() => {})` (`host-store-and-importer.test.js:363`), and standardise `describe`/`it` + static imports across all 5 files.
- **Acceptance criteria:**
  - All 13 SSH tools + 2 MCP App tools have direct behavioural tests.
  - Every file in `src/local-ssh/` meets `>= 75%` L/B/F coverage (lifting `tools.js` from 34.46% B and `dashboard-view.js` from 48.86% B).
  - Zero temp-dir leaks and faster deterministic ProxyJump tests.
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/local-ssh/**' tests/local-ssh/*.test.js`

### - [ ] Phase 5: Docs & Final Verification Sweep
- **Files:**
  - `README.md` or Local SSH docs (only where behaviour changed: approval on tunnels/remote_fs/sync_dir, `ssh_sync_dir` download, SSH Agent / ProxyJump pooling, glob `Include`)
  - `spec/implementation-plan-local-ssh-upgrade.md` (check off completed phases and record final baseline)
- **Specs:**
  - Run full Local SSH suite with coverage gates (`>= 75/75/75`), Prettier check, and `npm run check:invariants`.
- **Acceptance criteria:**
  - All Local SSH tests green, coverage `>= 75/75/75`, diff strictly scoped to planned files.
- **Verification commands:**
  - `node --test --experimental-test-coverage --test-coverage-include='src/local-ssh/**' tests/local-ssh/*.test.js`
  - `npx prettier --check spec/implementation-plan-local-ssh-upgrade.md`
  - `npm run check:invariants`

## Rollback & Risk Notes

- **Approval tightening:** Any existing caller invoking `ssh_tunnel_open`, `ssh_remote_fs` (write), or `ssh_sync_dir` (`dryRun: false`) will now prompt `ApprovalQueue` instead of bypassing it. Ensure automated scripts use explicit grants or approvals.
- **ProxyJump pooling lifecycle (`3a`):** Bastion connection drops must deterministically evict all dependent target-host pool entries to avoid half-open channels; keep a clear `bypassPool` escape hatch on `withConnection` for rollback.
- **Shared CSS/client blast radius:** Changes to `service-dashboard-client.js` (`data-ro-off-label`/`prevDisabled`), `common.scss`, and `mcp-app-base.css` affect sibling dashboards; run `tests/shared/dashboard-ui.test.js` and spot-check one sibling panel in Phase 3.
- **Rollback strategy:** Each phase is atomic and revertible via `git revert <sha>`.
- **Pre-existing invariant note:** `npm run check:invariants` flags active plan count (`>4` in `spec/`) while read-only audit plans coexist; this is not a code defect from Local SSH.
