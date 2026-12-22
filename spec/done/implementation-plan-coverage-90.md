# Implementation Plan: Increase Global Test Coverage to 90/80/80

- **Target:** `test:coverage:ci` in `package.json` locked to `--test-coverage-lines=90 --test-coverage-branches=80 --test-coverage-functions=80`.
- **Status:** Completed & Archived (`00330`–`00385`) — CI gates progressively raised and locked from `87/73/76` → `88/74/77` → `89/75/79` → `90/75/79` → `90/79/80` → **`90/80/80`**.
- **Completed Waves:**
  - **Wave 1 (`00330`–`00334`):** Added test seams and full unit coverage for `postgres-driver.js` (35% → 99% lines, 8% → 82% funcs), `mysql-driver.js` (33% → 99% lines, 8% → 82% funcs), `sqlite-driver.js` (44% → 78% branches), `local-db/dashboard-view.js` (13% → 91% branches), `openapi-generator.js` (100/100/100), and `dashboard-api-docs.js` (100/100/100).
  - **Wave 2 (`00335`–`00339`):** Added branch & function coverage for `doctor.js` (69% → 87% lines, 55% → 79% branches, 59% → 76% funcs), `batch-tools.js` (45% → 64% branches, 100% funcs), and `desktop-tray.js` (74% → 79% lines, 87% branches).
  - **Wave 3 (`00340`–`00341`):** Added branch coverage for `shared-dashboard-view.js` (58% → 94% branches, 100% lines/funcs), `pdf-tools.js`, `pdf-worker-tasks.js`, `data-tools.js`, `self-repair.js` (100% lines, 90% branches; removed `.unref()` from awaited `delay()` timer to fix Node 22 event-loop exit), and `audit-store.js`.
  - **Wave 4 (`00342`–`00348`):** Added controller, settings, CRUD, and loopback-guard coverage for `orchestrator.js` (55.5% → 67.4%+ lines, 38.5% → 53.0%+ funcs), `data-worker-tasks.js` (67% → 85% branches), and `local-desktop/tools.js`; raised CI coverage gates to `89/75/79`.
  - **Wave 5 (`00353`–`00357`):** Added branch coverage for `local-download/tools.js` (removed `.unref()` from awaited `sleepWithSignal()` timer to fix Node 22 event-loop exit), `oauth-server.js` (85.9% → 90.1% lines, 64.7% → 73.3% branches), and `fs-tools.js` (60.1% → 62.7% branches); raised CI line gate to **`90/75/79`**.
  - **Waves 6–13 (`00358`–`00375`):** Expanded branch and function coverage across `local-terminal`, `local-browser`, `local-folder`, `local-download`, `local-desktop`, and `shared` modules (`ssrf-guard.js`, `task-agent.js`, `code-intel.js`, `pdf-tools.js`, `fs-tools.js`, `orchestrator.js`, `cloudflare-manager.js`, `tunnel-setup.js`, `force-stop.js`).
  - **Waves 14–15 (`00376`–`00377`):** Added branch coverage for `meshagent-installer.js`, `pdf-worker-tasks.js`, `cpu-worker.js`, `task-agent-runner.js`, `webhook-notifier.js`, `tui/index.js`, `local-download/policy.js`, `aria-resolver.js`, `secret-guard.js`, and `preset-runner.js`; raised CI gate to `90/79/80`.
  - **Waves 16–18 (`00378`–`00385`):** Fixed Node 22 `.unref()` timer bug in `meshagent-installer.js`, locked `test:coverage:ci` to **`90/80/80`**, and added branch coverage for `humanize.js`, `connection-store.js`, `startup-installer.js`, `audit-store.js`, `doc-tools.js`, `tui/ansi.js`, `tray-manager.js`, `recipe-store.js`, `data-tools.js`, and `code-intel.js` (ripgrep + AST search/replace).
- **Final Verified CI Coverage (`00385`, 4/4 GREEN):**
  - `ubuntu-latest`, Node 24: `91.60%` lines / `80.37%` branches / `81.57%` functions
  - `windows-latest`, Node 24: `91.62%` lines / `80.16%` branches / `81.57%` functions
  - `ubuntu-latest`, Node 22: `94.13%` lines / `83.30%` branches / `85.80%` functions
  - `windows-latest`, Node 22: `94.14%` lines / `83.16%` branches / `85.78%` functions
