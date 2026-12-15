# Task Tracking & Implementation Roadmap

## Milestone: `v0.1.0` – `v0.5.0` (Local Browser MCP Foundation) — COMPLETED
- [x] `v0.1.0` (`00001`–`00002`): Initial Playwright MCP proxy, path-token auth, Tailscale Funnel coexistence, loopback audit dashboard, and security hardening.
- [x] `v0.2.0` (`00003`–`00004`): Persistent `config.json`, `PolicyEngine`, `ApprovalQueue`, Brotli/Gzip compression, daily-rotated JSONL audit logs, desktop tray/notifications, `--daemon` mode, and QR/snippet dashboard.
- [x] `v0.3.0` (`00005`): `sharp` screenshot optimization, `ScreenshotGallery`, telemetry percentiles, stale-session auto-recovery, `doctor`, and Windows startup autostart.
- [x] `v0.4.0` (`00006`–`00009`): Local/cloud LLM `browser_run_task`, zero-LLM `browser_batch_steps`, `{{secret}}` substitution, and behavioral humanization.
- [x] `v0.5.0` (`00010`–`00038`): ESLint/Prettier/strict `tsc` CI pipeline, adversarial security suite, deterministic fast-path + self-healing recipes, SEP-1865 MCP App (`ui://`), Extension/Profile auto-detect, combo tools, and portable settings export/import.

## Milestone: `v0.6.0` (Multi-Service `local-mcp` Platform) — COMPLETED
- [x] (`00039`–`00043`): Multi-service `GatewayServer` (`127.0.0.1:8932`), root OAuth 2.1 + PKCE + DCR, Master Keyring (`lmcp_…`), Cloudflare + Tailscale `TunnelManager`, `LocalFolderService` (`/folder`), per-service tray icons, and unified dashboard shell (`/` + `/browser` + `/folder`).
- [x] (`00044`–`00057`): Full UI/UX, CSS (`common.scss`) & accessibility audit; `local-folder` ripgrep, git, code-intel, `batch_edit`, web extraction, resources, prompts, pagination cursors, and SDK conformance tests.
- [x] (`00058`–`00060`): Extracted shared `McpServiceBase` (`src/shared/mcp-service-base.js`), `cursor.js`, and `perf.js`; implemented **Local Terminal** (`/terminal`) and **Local Desktop** (`/desktop`) with unified auto-saving dashboards and Shared (`/`) service cards.
- [x] (`00061`–`00064`): Documented Windows daemon lifecycle rules, expanded Browser telemetry, masked Master Keyring keys & Shared Connector URLs, added 30s click-to-reveal QR codes, aligned Setup Guide/Overview/Telemetry cards, flipped Terminal `Disable ApprovalQueue` (enabled by default), removed redundant Desktop `Allow Clipboard Write`, synced Read-Only & Screen Capture tool checkboxes, and reordered Browser Task Agent settings.

## Milestone: `v0.7.0` (Tunnel Recovery, OpenAPI/REST Actions, & Terminal UI) — COMPLETED
- [x] **Phase 1 (`00106`)**: Quick-Tunnel health probing (`TunnelHealthMonitor`), exponential backoff auto-recovery, `CloudflareManager.regenerate()`, `POST /api/tunnel/regenerate`, dashboard health/regenerate UI, `--tunnel-health-interval` / `--no-tunnel-health-check`, and `local-mcp tunnel setup` Named Tunnel wizard.
- [x] **Phase 2 (`00107`)**: Opt-in OpenAPI 3.1 / REST Action endpoints (`openapi-generator.js`, `rest-router.js` on `GatewayServer`), `--enable-openapi`, and per-service OpenAPI toggles + masked schema URLs across all 4 service dashboards.
- [x] **Phase 3 (`00108`)**: Terminal UI (`src/shared/tui/*`, `local-mcp tui`, `--tui`), interactive Folder Navigator (`--pick-folder`, `[D]`) with safety blocklist (`validateMountPathSafety`), and live `/api/folder/mounts` + `/api/folder/snapshots` + `/rollback` endpoints.

## Milestone: `v0.8.0` (MeshCentral Remote Desktop Integration) — IN PROGRESS
- [x] **Phase 1 (`00119`)**: Installed `meshcentral` in `package.json` (`loadavg-windows`/`node-windows` in `optionalDependencies`, no `postinstall` hook), cleaned stray root directories, added idempotent `scripts/setup-meshcentral.mjs` (`ensureMeshCentralBootstrapped`, `syncMeshCentralConfigFile`, `ensureDefaultDeviceGroup`, `npm run setup:meshcentral`), added `services.desktop.meshcentral` defaults/validation (`port` 1024–65535, `defaultDurationMinutes` 5–480, `consentMode` `'notify' | 'prompt'`) and `meshcentralDir` in `settings-store.js`/`config.js`, and blocked `mcp-loginkey.txt`, `meshcentral-data/`, and `meshcentral-files/` in `secret-guard.js` and `.gitignore`.
- [ ] **Phase 2**: `MeshCentralManager` process supervisor, non-blocking startup, revoke-on-stop, and Desktop/Global Quick & Full Restart hooks.
- [ ] **Phase 3**: Safe `meshctrl.js` wrapper (host-pinned resolution, LAN URL rewriting, redaction) and 6 Desktop remote desktop MCP tools (`remote_desktop_status`, `remote_desktop_devices`, `remote_desktop_share_create`, `remote_desktop_share_list`, `remote_desktop_share_revoke` with `readOnlyAllowed: true`, `remote_desktop_toast`).
- [ ] **Phase 4**: Local Desktop dashboard UI (`#sec-desktop-meshcentral`, Overview card, Setup Guide one-click Install/Uninstall MeshAgent, popup-safe Launch button, split autosave/explicit-save settings, and Per-Tool Access) and `/api/desktop/remote/*` routes.
- [ ] **Phase 5**: Unit, security, and end-to-end verification tests.
