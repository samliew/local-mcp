# Agentic Setup Runbook (`AGENT_SETUP.md`)

This runbook is written for AI coding and desktop agents (Antigravity, Claude Code, Codex, Cursor, Gemini CLI) installing, diagnosing, or wiring `@samliew/local-mcp` on a user's machine.

Follow the steps in order. **Never run elevated/administrator commands (`sudo`, UAC elevation, system package installs) without explicit user confirmation.**

---

## 1. Host Probe Commands

Run the read-only probe matching the host OS to inspect Node.js (`>= 22.13`), display server, browser binaries, tunnel CLIs, and default loopback ports (`8931–8933`).

### Windows (PowerShell)

```powershell
node -v
npm -v
where.exe chrome msedge tailscale cloudflared 2>$null
Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8931,8932,8933 -ErrorAction SilentlyContinue | Select-Object LocalPort, State, OwningProcess
```

### Linux / macOS (Bash)

```bash
node -v
npm -v
uname -srm
echo "DISPLAY=${DISPLAY:-<unset>} WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-<unset>}"
for cmd in google-chrome chromium chromium-browser tailscale cloudflared ydotool wtype grim spectacle; do
  command -v "$cmd" >/dev/null 2>&1 && echo "found: $cmd"
done
ss -tln 2>/dev/null | grep -E '127\.0\.0\.1:(8931|8932|8933)\b' || lsof -nP -iTCP:8931-8933 -sTCP:LISTEN 2>/dev/null || true
```

---

## 2. Diagnostic Triage (`doctor --json`)

Run the structured diagnostic command:

```bash
npx @samliew/local-mcp doctor --json
# Or from a local checkout:
node bin/local-mcp.js doctor --json
```

Inspect the returned JSON fields:

- `environment`: `{ platform, arch, nodeVersion, distro, packageManager, displayServer }`
- `readyTier`:
  - `"blocked"` — A required core check failed (e.g., Node `< 22.13`, corrupt keyring, or required tunnel conflict). Resolve all `severity: "required"` items in `recommendations` before starting.
  - `"degraded"` — Core gateway can start, but one or more optional capabilities are missing (e.g., pinned `@playwright/mcp`, `sharp`, Task Agent LLM runner, MeshCentral, MDM sidecar, or Linux Wayland helpers). Proceed or install only the optional dependencies the user actually needs.
  - `"full"` — All enabled service checks passed across the 10 Local MCP services.
- `recommendations`: Array of `{ severity, checkId, summary, command }` with host-specific commands matched to `environment.packageManager`.

---

## 3. Minimal Dependency Installation

Install **only** the missing prerequisites required for the user's goal, and ask for explicit confirmation before running any `sudo` or system package manager command:

- **Node.js `< 22.13`**: Upgrade via `winget install OpenJS.NodeJS.LTS` (Windows), `brew install node@22` (macOS), or `https://nodejs.org/`.
- **Optional Linux Wayland Desktop Input & Capture** (only if `environment.displayServer === "wayland"` and user opts into `allowWaylandInput`):
  - Debian/Ubuntu (`apt`): `sudo apt-get install -y ydotool grim`
  - Fedora (`dnf`): `sudo dnf install -y ydotool grim`
  - Arch (`pacman`): `sudo pacman -S --needed ydotool grim`
  - KDE Plasma users may use `spectacle` instead of `grim`.
- **Optional Sidecars**:
  - Remote desktop (MeshCentral): `npm run setup:meshcentral`
  - Local Download (MDM): `npm run setup:mdm`

---

## 4. Configuration, Client Wiring & Verification

1. **Initialize configuration** (or use `--yes` for non-interactive defaults):
   ```bash
   npx @samliew/local-mcp init
   ```
2. **Generate MCP client config** for the target IDE/agent (`claude-desktop`, `claude-code`, `cursor`, `antigravity`, `codex`, `vscode`, `windsurf`):
   ```bash
   npx @samliew/local-mcp client-config <client>
   ```
3. **Start the gateway** and verify health across enabled services:
   ```bash
   npx @samliew/local-mcp start --daemon
   npx @samliew/local-mcp status --json
   ```
4. **Verify `/mcp` health** (loopback dashboard on `http://127.0.0.1:8933` and MCP gateway on `http://127.0.0.1:8932/mcp`).
