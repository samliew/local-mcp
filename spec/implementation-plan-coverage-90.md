# Implementation Plan: Increase Global Test Coverage to 90%

- **Target:** `test:coverage:ci` in `package.json` (`--test-coverage-lines=90 --test-coverage-branches=90 --test-coverage-functions=90`).
- **Status:** In Progress — CI gates raised from `87/73/76` → `88/74/77` → `89/75/79` (Node 24 verified at `89.5%+ / 75.0%+ / 79.0%+`; Node 22 above `92% / 78% / 84%`).
- **Completed Waves:**
  - **Wave 1 (`00330`–`00334`):** Added test seams and full unit coverage for `postgres-driver.js` (35% → 99% lines, 8% → 82% funcs), `mysql-driver.js` (33% → 99% lines, 8% → 82% funcs), `sqlite-driver.js` (44% → 78% branches), `local-db/dashboard-view.js` (13% → 91% branches), `openapi-generator.js` (100/100/100), and `dashboard-api-docs.js` (100/100/100).
  - **Wave 2 (`00335`–`00339`):** Added branch & function coverage for `doctor.js` (69% → 87% lines, 55% → 79% branches, 59% → 76% funcs), `batch-tools.js` (45% → 64% branches, 100% funcs), and `desktop-tray.js` (74% → 79% lines, 87% branches).
  - **Wave 3 (`00340`–`00341`):** Added branch coverage for `shared-dashboard-view.js` (58% → 94% branches, 100% lines/funcs), `pdf-tools.js`, `pdf-worker-tasks.js`, `data-tools.js`, `self-repair.js` (100% lines, 90% branches; removed `.unref()` from awaited `delay()` timer to fix Node 22 event-loop exit), and `audit-store.js`.
  - **Wave 4 (`00342`–`00348`):** Added controller, settings, CRUD, and loopback-guard coverage for `orchestrator.js` (55.5% → 67.4%+ lines, 38.5% → 53.0%+ funcs), `data-worker-tasks.js` (67% → 85% branches), and `local-desktop/tools.js`; raised CI coverage gates to `89/75/79`.
- **Remaining Scope to Reach `90 / 90 / 90` Across Node 22 & 24:**
  1. `tests/shared/`: `bin/local-mcp.js`, `orchestrator.js`, `shared-dashboard-view.js`, `tunnel-setup.js`, `cloudflare-manager.js`, `force-stop.js`, `oauth-server.js`, `task-agent-runner.js`, `scripts/*.mjs`.
  2. `tests/local-terminal/`: `pty-manager.js`, `tools.js`, `client.js`, `index.js`.
  3. `tests/local-folder/`: `fs-tools.js`, `pdf-tools.js`, `data-tools.js`, `code-intel.js`.
  4. `tests/local-desktop/`: `tools.js`.
- **Verification:** `npm run ci` exits `0` locally and on GitHub Actions (`ubuntu-latest` + `windows-latest`, Node 22 & 24).
