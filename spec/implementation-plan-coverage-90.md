# Implementation Plan: Increase Global Test Coverage to 90%

- **Target:** `test:coverage:ci` in `package.json` (`--test-coverage-lines=90 --test-coverage-branches=90 --test-coverage-functions=90`).
- **Status:** In Progress — CI gates raised from `87/73/76` to `88/74/77` (verified on both Node 22: `91.80% / 77.83% / 82.69%` and Node 24: `88.82% / 74.12% / 77.54%`).
- **Completed Waves:**
  - **Wave 1 (`00330`–`00334`):** Added test seams and full unit coverage for `postgres-driver.js` (35% → 99% lines, 8% → 82% funcs), `mysql-driver.js` (33% → 99% lines, 8% → 82% funcs), `sqlite-driver.js` (44% → 78% branches), `local-db/dashboard-view.js` (13% → 91% branches), `openapi-generator.js` (100/100/100), and `dashboard-api-docs.js` (100/100/100).
  - **Wave 2 (`00335`–`00339`):** Added branch & function coverage for `doctor.js` (69% → 87% lines, 55% → 79% branches, 59% → 76% funcs), `batch-tools.js` (45% → 64% branches, 100% funcs), and `desktop-tray.js` (74% → 79% lines, 87% branches).
- **Remaining Scope to Reach `90 / 90 / 90` Across Node 22 & 24:**
  1. `tests/shared/`: `bin/local-mcp.js`, `orchestrator.js`, `shared-dashboard-view.js`, `tunnel-setup.js`, `cloudflare-manager.js`, `force-stop.js`, `oauth-server.js`, `task-agent-runner.js`, `scripts/*.mjs`.
  2. `tests/local-terminal/`: `pty-manager.js`, `tools.js`, `client.js`, `index.js`.
  3. `tests/local-folder/`: `fs-tools.js`, `pdf-tools.js`, `data-tools.js`, `code-intel.js`.
  4. `tests/local-desktop/`: `tools.js`.
- **Verification:** `npm run ci` exits `0` locally and on GitHub Actions (`ubuntu-latest` + `windows-latest`, Node 22 & 24).
