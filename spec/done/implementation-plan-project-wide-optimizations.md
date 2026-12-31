# Implementation Plan: Project-Wide Optimizations (3 Phases)

## Phase 1: Static Gate Parallelization, Local Tool Caches & Slow Test Speedup

### 1A. Parallel Static Gates & Local `.cache/`
- Add `.cache/` to `.gitignore`.
- Add `scripts/run-static-checks.mjs` (native Node.js ESM, `// @ts-check`) that runs `build:check` (unless `--skip-build-check`), `check:invariants`, `lint`, `format:check`, and `typecheck` concurrently, prints per-check durations and failure logs cleanly, and exits non-zero if any check fails.
- Update `package.json`:
  - `lint`: `eslint --cache --cache-location .cache/eslint .`
  - `format:check`: `prettier --cache --cache-location .cache/prettier --check .`
  - `typecheck`: `node scripts/typecheck.mjs && npx --no-install tsc --noEmit` (with `tsconfig.json` enabling `"incremental": true, "tsBuildInfoFile": ".cache/tsconfig.tsbuildinfo"`).
  - Add `ci:static`: `node scripts/run-static-checks.mjs` (and `--no-cache` flag for CI clean runs).
  - Update `ci`: `npm run ci:static && npm run test:coverage:ci`.
- Update `.github/workflows/ci.yml` `static-checks` job to run `node scripts/run-static-checks.mjs --skip-build-check --no-cache` (since `npm run build` already ran right before it, and CI stays uncached/clean).

### 1B. Slowest Unit Tests Optimization & Integration Split
- Profile the top slowest `tests/**/*.test.js` files via `node --test`.
- Inject short poll/backoff intervals and stub unnecessary sleeps/external probes in slow unit tests (`MeshCentral`, `MdmManager`, `PlaywrightManager`, `BrowserTaskAgent`, `check-invariants`, etc.) without weakening assertions.
- Move heavy child-process / CLI-spawn tests (e.g. CLI stop/daemon spawn tests, MeshCentral process spawn tests) into `tests/integration/` where appropriate, **strictly verifying `npm run test:coverage:ci` stays comfortably above 80/80/80 (target >=81.5% branches for Node 24 jitter headroom)**.

### Phase 1 Verification & Ship
- `npm run format`, `npm run ci`, `npm run test:integration` (for moved tests).
- Commit with next 5-digit prefix, push to `origin main`, poll GitHub Actions until all CI jobs pass.

---

## Phase 2: On-Demand Heavy Runtimes (`node_modules` Slimming) & Lazy Service Loading

### 2A. On-Demand Runtime Installer (`meshcentral`, `@duckdb/node-api`, `tesseract.js`)
- Create `src/shared/optional-runtime.js` (`// @ts-check`, strict JSDoc):
  - Manages `~/.local-mcp/optional-deps/` (`package.json` + `node_modules`) with locked/serialized installs (`npm install --no-audit --no-fund --prefix <dir> <pkg>@<version>`), path resolution via `createRequire` / `pathToFileURL`, and status reporting.
  - Supports **auto-install on first use** for `@duckdb/node-api` and `tesseract.js` (with clear progress/timeout logging and graceful fallback if offline/failed).
  - Supports **explicit opt-in install** for `meshcentral` via `scripts/setup-meshcentral.mjs` (which also runs `patchMeshCentral()` against the installed path) and the existing dashboard Install button / `local-mcp setup:meshcentral`.
- Remove `meshcentral`, `@duckdb/node-api`, and `tesseract.js` from `dependencies` in `package.json` (and clean up `overrides.meshcentral` if no longer needed; keep `scripts/patch-meshcentral.mjs` invoked on-demand by `setup-meshcentral.mjs` and safe no-op in `postinstall` if not installed).
- Update `src/local-db/drivers/duckdb-driver.js`, `src/local-desktop/tools.js` (OCR), `src/local-desktop/meshcentral-manager.js`, `scripts/setup-meshcentral.mjs`, and tests to resolve from local `node_modules` OR `~/.local-mcp/optional-deps/node_modules` cleanly (mocked cleanly in unit tests so CI passes without installing 376 MB of optional runtimes).

### 2B. Lazy Service Loading & Hot-Enable in `orchestrator.js` + Lazy `@orama/orama`
- Refactor `src/shared/orchestrator.js` so disabled services are NOT statically imported at startup; instead, use a lazy service loader map (`() => import('../local-*/service.js')`) invoked:
  - At startup for enabled services.
  - Dynamically at runtime when a user toggles a disabled service ON in the dashboard (hot-enable without restart!).
- Switch static `import { ... } from '@orama/orama'` in `src/local-folder/semantic-index.js` to lazy dynamic `import('@orama/orama')` on first semantic index/query operation.

### Phase 2 Verification & Ship
- Verify `node_modules` size reduction (~376 MB saved), cold import speedup of `orchestrator.js`, `npm run format`, `npm run ci`.
- Commit, push to `origin main`, poll GitHub Actions until all CI jobs pass.

---

## Phase 3: Monolithic File Decomposition (`orchestrator.js` & `dashboard-server.js`)

### 3A. Decompose `src/shared/orchestrator.js` (6,200 lines)
- Extract cohesive domain controllers/helpers (e.g., `src/shared/orchestrator-tunnels.js`, `src/shared/orchestrator-updates.js`, `src/shared/orchestrator-services.js`, `src/shared/orchestrator-state.js`) while keeping `Orchestrator` class public methods, events, and re-exports 100% backward-compatible.

### 3B. Decompose `src/shared/dashboard-server.js` (3,837 lines)
- Extract cohesive route groups and static-asset/compression helpers (e.g., `src/shared/dashboard-static.js`, `src/shared/dashboard-api-routes.js`, `src/shared/dashboard-service-routes.js`) while keeping `DashboardServer` public API and exports 100% backward-compatible.

### Phase 3 Verification & Ship
- `npm run build`, `npm run format`, `npm run ci`, headless Playwright check (`1440px` + `390px`) if any view/HTML path is touched.
- Move this plan to `spec/done/implementation-plan-project-wide-optimizations.md`.
- Commit, push to `origin main`, poll GitHub Actions until all CI jobs pass.
