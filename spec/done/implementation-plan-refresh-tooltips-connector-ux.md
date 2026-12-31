# Implementation Plan: Refresh `insertBefore` Fix, Pill Tooltips & Local Connector UI/UX

## Goal Description

Address three issues across the `local-mcp` loopback dashboard and Local Connector service:

1. **Fix `"Refresh failed: Failed to execute 'insertBefore' on 'Node': The new child element contains the parent."`** occurring on button clicks across all 8 service dashboards due to `Idiomorph.morph(curEl, nextEl, { morphStyle: 'innerHTML' })` being passed a same-`id` element.
2. **Extend hover & long-press tooltips to pill labels** (`.pill`) with explanatory copy on ambiguous status/capability pills, truncated-text hover fallback, touch long-press support, and fixes for existing tooltip bugs.
3. **Audit & fix Local Connector UI/UX, forms, modals, and data-model parity** — eliminating P0 silent data loss / broken preset wiring bugs, tightening section structure, and aligning UI fields with backend models.

## Confirmed Design Decisions

1. **Pill Tooltips:** Show desktop hover tooltips on `.pill` elements that have explicit `data-tooltip`/`title` OR are visually truncated (`scrollWidth > clientWidth`); add concise explanatory `data-tooltip` copy to ambiguous pills across views; allow touch long-press fallback on all `.pill` elements.
2. **Local Connector Sections:** Keep **Built-in Presets** as a compact quick-launch section whose **Use** button opens the Wizard pre-selected on that preset; keep **External MCP Servers** as a dedicated section (collapsed/hidden when no MCP connections exist); trim duplicate toolbar CTAs between Overview and Connections.
3. **Local Connector Data-Model Parity:** Persist `notes` in `ConnectionStore.upsert()`; align UI `rateLimitPerMin` max to `600` (matching backend clamp); expose key missing backend fields (`allowRemoteMcp`, `allowPrivate`, `defaultHeaders`, `circuitBreaker.enabled`, and MCP federation options) in the Advanced Editor alongside `webhookSecret` and `tokenAuthMethod`.

## Work Tracks

- **Track 1 (`refresh-investigator`):** `src/shared/client/service-dashboard-client.js`, `tests/shared/service-dashboard-morph.test.js`
- **Track 2 (`tooltip-auditor`):** `src/shared/client/dashboard-shell-client.js`, `src/shared/css/common.scss`, `src/shared/shared-dashboard-view.js`, `src/local-{automation,db,desktop,download,folder,ssh,terminal}/dashboard-view.js`, `tests/shared/pill-tooltips.test.js`
- **Track 3 (`connector-ux-reviewer`):** `src/local-connector/{connection-store,dashboard-view,wizard-view}.js`, `src/local-connector/mcp-app/app.js`, `src/shared/dashboard-server.js`, `tests/local-connector/connector-dashboard.test.js`
- **Verification (`verifier`):** `npm run build`, `npm run format`, `npm run check:invariants`, `npm run ci`, headless Playwright verification at `1440px` + `390px`.
