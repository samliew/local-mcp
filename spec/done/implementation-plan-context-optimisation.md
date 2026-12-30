# Implementation Plan: Context & Token Optimisation

> **Status**: Completed (`00563` — All 4 phases shipped and verified)  
> **Baseline**: `main` at `v3.4.0` (`256ee9f61bccc248cd59c546fad5047938c663ae`)

## 1. Goal & Anti-Bloat Governance Rule

Reduce always-loaded and on-demand agent context overhead across `AGENTS.md`, `spec/`, `.agents/skills/`, and the MCP tool surface without losing any security, parity, or reliability guardrail.

### Mandatory Anti-Bloat Rule (Net-Zero Policy)

> **Every addition to `AGENTS.md` or shared rules (`spec/rules.md`, `.agents/skills/*/SKILL.md`) MUST trim, deduplicate, or move an equal-or-larger amount of prose into a domain spec, bundled script, or deterministic CI/invariant check (`scripts/check-invariants.mjs` / ESLint).**

Single-source-of-truth ownership boundaries:

| Surface | Owns | Must NOT Contain |
| --- | --- | --- |
| `AGENTS.md` | Stack summary, top commands, on-demand routing index, and non-CI-caught rules only | Rules already enforced by `check-invariants.mjs`, multi-line checklists, or skill-specific recipes |
| `spec/rules.md` | Canonical architecture & security guardrails | Copies of skill step lists or mechanical checks already enforced by CI |
| `spec/architecture.md` / `spec/requirements.md` | Domain boundaries, port/data contracts, and product scope | Per-file mirrors or manual file trees (use `scripts/find-symbol.mjs`) |
| `.agents/skills/*/SKILL.md` | Task-scoped workflows and non-automatable gotchas | Inline Python/Node boilerplate (>15 lines → `scripts/`) or rules duplicated from `AGENTS.md` / `spec/rules.md` |
| `scripts/check-invariants.mjs` | Every mechanical/static rule (budgets, regex/AST checks, naming, parity) | — |

## 2. Baseline Context & Token Audit (`v3.4.0`)

Token estimates use the standard ~4 bytes/token heuristic (`Math.round(bytes / 4)`).

### 2.1 Documentation, Rules & Skills Footprint

| Category / File | Bytes | Lines | Est. Tokens | Current CI Cap | Utilisation / Notes |
| --- | ---: | ---: | ---: | ---: | --- |
| `AGENTS.md` (always loaded) | 6,020 | 51 | ~1,505 | 8,192 B (8 KB) | 73.5% — repeats 8+ CI-enforced rules |
| `spec/rules.md` | 4,924 | 28 | ~1,231 | None | Uncapped; overlaps `AGENTS.md` & 3 skills |
| `spec/architecture.md` | 5,668 | 50 | ~1,417 | 12,288 B (12 KB) | 46.1% — clean domain spec |
| `spec/requirements.md` | 9,122 | 31 | ~2,280 | None | Uncapped; clean domain spec |
| `spec/task.md` | 1,943 | 11 | ~486 | 8,192 B (8 KB) | 23.7% — keeps 2 completed `[x]` entries |
| `spec/context.md` | 11,450 | 16 | ~2,862 | 12,288 B (12 KB) | 93.2% — near cap (`00415`–`00562`) |
| `.agents/skills/*/SKILL.md` (5 files) | 23,643 | 224 | ~5,912 | 6,144 B each | All 5 under 6 KB; high cross-doc duplication |
| `.agents/skills/*/scripts/*` (5 scripts) | 10,181 | 273 | ~2,546 | — | Executed on demand, not loaded into prompt |
| `spec/implementation-plan-*.md` (8 active) | 208,550 | 1,745 | ~52,138 | None | **6–7 plans (~149–163 KB) are already shipped** |
| `spec/drafts/*.md` (2 drafts) | 32,526 | 337 | ~8,132 | None | Deferred drafts (`discord-bot`, `rust-browser`) |
| `spec/done/*.md` (39 archived plans) | 693,392 | 6,573 | ~173,345 | — | Archived; excluded from active scanning |
| `spec/archive/*.md` (2 archive files) | 43,160 | 64 | ~10,790 | — | Archived history |
| `README.md` | 25,741 | 354 | ~6,435 | None | Public user/API overview |

### 2.2 Per-Skill Breakdown

| Skill File | Bytes | Lines | Est. Tokens | Primary Bloat Source |
| --- | ---: | ---: | ---: | --- |
| `.agents/skills/service-hardening/SKILL.md` | 5,131 | 37 | ~1,283 | Repeats `.unref()`, `createTempDir()`, `zodSchema`, scoped caching |
| `.agents/skills/dashboard-and-mcp-app-ui/SKILL.md` | 5,123 | 39 | ~1,281 | Repeats CI-enforced parity rules + `innerHTML` / `beforeunload` prose |
| `.agents/skills/local-mcp-dev/SKILL.md` | 4,735 | 47 | ~1,184 | Repeats `spec/rules.md` + `AGENTS.md` (`.unref()`, `createTempDir()`, batch standard, `validateOutboundUrl()`) |
| `.agents/skills/github-ci-triage/SKILL.md` | 4,723 | 53 | ~1,181 | Contains inline Python Git Data API push boilerplate (~1.8 KB) |
| `.agents/skills/release-and-registry/SKILL.md` | 3,931 | 48 | ~983 | Does not reference its own bundled `scripts/check-version-parity.mjs` |

### 2.3 MCP Tool Surface & Large-File Footprint

- **Static MCP tool descriptions**: 237 tool entries across 9 services + shared = **27,299 B (~6,825 tokens)** in `description` strings alone (excluding `inputSchema`, `outputSchema`, and `annotations` JSON overhead).
  - Heaviest services by description bytes: `local-folder` (62 tools, 6,053 B), `local-desktop` (36 tools, 4,959 B), `local-connector` (35 tools, 4,243 B), `local-download` (24 tools, 4,063 B).
  - Longest descriptions exceed 220–267 bytes (~56–67 tokens each), e.g. `remote_desktop_guided_handoff` (267 B), `remote_desktop_handoff` (250 B), `db_execute` (243 B), `download_run_task` (239 B), `download_extract_archive` (239 B).
  - `src/shared/unified-mcp.js` supports `toolProfile` filtering (10 occurrences), while `toolsetProfile` and `outputSchema` rollout remain tracked in `spec/implementation-plan-quick-wins-and-mcp2-prep.md`.
- **Large source monoliths (>2,000 lines)**: 12 files exceed 2,000 lines (led by `src/shared/orchestrator.js` at 5,969 L / ~66.6K tok and `src/shared/dashboard-server.js` at 4,399 L / ~45.1K tok). `scripts/find-symbol.mjs` already prevents full-file reads when used consistently.

## 3. Audit Findings Across the 4 Pillars

### Pillar 1: Rules Budget & Cross-Document Duplication
1. **`AGENTS.md` carries ~1.5 KB of redundant prose**: Line 47 (560 B) lists 7 dashboard parity rules already enforced by `scripts/check-invariants.mjs` (`dashboard-parity-*`, `render-tool-toggles-groups`, `dashboard-table-label`) and duplicated in `dashboard-and-mcp-app-ui/SKILL.md`. Lines 46 and 50 similarly restate `no-edge-test-files` and `no-cross-service-import`.
2. **Rules duplicated 2–4× across docs**:
   - Node 22 timer `.unref()` trap: `AGENTS.md` L45, `local-mcp-dev/SKILL.md` L37, `service-hardening/SKILL.md` L36 (3×)
   - `createTempDir()` / Windows 8.3 paths: `AGENTS.md` L46, `local-mcp-dev/SKILL.md` L38, `service-hardening/SKILL.md` L36 (3×)
   - Scoped caching only (`resolvePath`, `listDevices`): `spec/rules.md` L25, `local-mcp-dev/SKILL.md` L41, `service-hardening/SKILL.md` L26 (3×)
   - MCP tool contract (`zodSchema`, `inputSchema`, `outputSchema`, 4 boolean annotations): `spec/rules.md` L9 & L12, `local-mcp-dev/SKILL.md` L21–22, `service-hardening/SKILL.md` L20 (4×)
   - `validateOutboundUrl()` non-throwing `{ ok, reason }` contract: `spec/rules.md` L23, `local-mcp-dev/SKILL.md` L35 (2×)
   - Batch tool standard & `parseConfig` CLI flags: `spec/rules.md` L10 & L13, `local-mcp-dev/SKILL.md` L26 & L34 (2×)
   - `HUB_HTML_CSP` scoping & `data-no-autosave="true"`: duplicated between `spec/rules.md`, `service-hardening/SKILL.md`, and `dashboard-and-mcp-app-ui/SKILL.md` (2× each)
3. **Uncapped rule/spec files**: `spec/rules.md` (4,924 B) and `spec/requirements.md` (9,122 B) have no `doc-budget` cap in `scripts/check-invariants.mjs`, while `AGENTS.md`'s 8 KB cap leaves excessive headroom for bloat.

### Pillar 2: Domain Specs Over Per-File Docs
1. **Core domain specs are healthy**: `spec/architecture.md` (5.5 KB) and `spec/requirements.md` (8.9 KB) remain concise, domain-scoped, and free of per-file doc mirrors.
2. **Stale shipped plans pollute active `spec/`**: Six clearly completed plans (plus one largely superseded plan) remain in `spec/` instead of `spec/done/`:
   - `spec/implementation-plan-code-test-ui-audit.md` (36,251 B — marked `[x]` in `spec/task.md`)
   - `spec/implementation-plan-dashboard-audit.md` (43,327 B — shipped `v3.2.0`)
   - `spec/implementation-plan-dashboard-ux-a11y-toggles.md` (13,040 B — shipped `v3.3.0`)
   - `spec/implementation-plan-pre-release-hardening-tests-and-ui.md` (9,718 B — shipped `v3.3.1`)
   - `spec/implementation-plan-performance-optimisations.md` (17,122 B — shipped `v3.4.0`)
   - `spec/implementation-plan-local-connector-upgrade.md` (30,006 B — shipped `v3.4.0`)
   - `spec/implementation-plan-dashboard-ui-and-lan-access.md` (13,972 B — verify remaining items vs `v3.3.1` and archive if complete)
3. **`spec/task.md`** retains two completed `[x]` bullets that belong in `spec/context.md` / `spec/done/`.

### Pillar 3: Deterministic Linter / CI Enforcement Over Prose
`scripts/check-invariants.mjs` already enforces 23 rules cleanly, but 6 mechanical rules still rely on repeated prose:
1. **`no-raw-mkdtemp`**: Ban `mkdtemp` / `mkdtempSync` in `tests/` outside `tests/helpers/test-utils.js` (replaces prose in 3 files).
2. **`no-versioned-plan-filename`**: Ban `v\d+` / `\d+\.\d+` in `spec/implementation-plan-*.md` filenames (replaces prose in 2 files).
3. **`no-innerhtml-in-mcp-app`**: Ban `.innerHTML` in `src/*/mcp-app/*.js` and `src/shared/mcp-app/*.js` (replaces prose in `dashboard-and-mcp-app-ui/SKILL.md`).
4. **`no-duplicate-beforeunload`**: Ban `addEventListener('beforeunload', ...)` in service dashboard views (owned by `dashboard-shell.js`; replaces prose in `dashboard-and-mcp-app-ui/SKILL.md`).
5. **`validate-outbound-url-checked`**: Flag bare `validateOutboundUrl(...)` calls whose return value is not assigned/checked (replaces prose in 2 files).
6. **`doc-budget` expansion**: Add caps for `spec/rules.md` (`5 KB`), `spec/requirements.md` (`10 KB`), tighten `AGENTS.md` (`8 KB` → `5 KB`), and add a warning/check when `spec/implementation-plan-*.md` exceeds 4 active files.

### Pillar 4: Scripts & Lean MCP Tooling
1. **Skill script gaps**:
   - Extract the ~1.8 KB inline Python Git Data API push snippet in `.agents/skills/github-ci-triage/SKILL.md` into `.agents/skills/github-ci-triage/scripts/gh-api-push.py` so agents invoke a single CLI command instead of re-reading and re-generating boilerplate.
   - Wire `.agents/skills/release-and-registry/SKILL.md` Step 5 to call its existing `.agents/skills/release-and-registry/scripts/check-version-parity.mjs` script.
   - Add a compact `scripts/context-budget-report.mjs` (or `--report` flag on `check-invariants.mjs`) that prints exact bytes/tokens for `AGENTS.md`, `spec/`, `.agents/skills/`, and `tools/list` descriptions in <15 lines.
2. **Lean MCP tool descriptions**: Trim tool descriptions over 180 chars (starting with the top 15–20 verbose entries in `local-desktop`, `local-download`, `local-connector`, `local-db`) to concise 1-sentence descriptions without changing parameter semantics, and enforce a soft/hard max description length (e.g. `<= 200` chars) in `check-invariants.mjs` to prevent future `tools/list` bloat.

## 4. Proposed Changes (Phased Execution Plan)

### Phase 1: Archive Shipped Plans & Clean `spec/task.md`
1. Move the 6 shipped plans (`code-test-ui-audit`, `dashboard-audit`, `dashboard-ux-a11y-toggles`, `pre-release-hardening-tests-and-ui`, `performance-optimisations`, `local-connector-upgrade`) — plus `dashboard-ui-and-lan-access` after confirming zero remaining unchecked items — from `spec/` to `spec/done/`.
2. Prune the two completed `[x]` entries from `spec/task.md`.
3. Update `spec/context.md` if needed to stay safely below `11 KB`.

### Phase 2: Graduate Mechanical Prose into `scripts/check-invariants.mjs`
1. Add the 5 deterministic checks (`no-raw-mkdtemp`, `no-versioned-plan-filename`, `no-innerhtml-in-mcp-app`, `no-duplicate-beforeunload`, `validate-outbound-url-checked`) to `scripts/check-invariants.mjs` plus unit tests in `tests/shared/`.
2. Expand `doc-budget` in `scripts/check-invariants.mjs`:
   - Tighten `MAX_AGENTS_BYTES` from `8 * 1024` to `5 * 1024`.
   - Add `MAX_RULES_BYTES = 5 * 1024` (`spec/rules.md`) and `MAX_REQUIREMENTS_BYTES = 10 * 1024` (`spec/requirements.md`).
   - Add `active-plan-count` check capping active `spec/implementation-plan-*.md` files (e.g. `<= 4` files) so completed plans are archived promptly.
3. Add optional `mcp-tool-desc-budget` check (`<= 220` chars per tool description after trimming).

### Phase 3: Deduplicate `AGENTS.md`, `spec/rules.md` & `.agents/skills/*/SKILL.md`
1. **Trim `AGENTS.md`** (`6,020 B` → target `~4,000–4,400 B`):
   - Remove rules already enforced by `check-invariants.mjs` (dashboard parity list on L47, `no-edge-test-files`, `no-cross-service-import`), keeping only a single pointer (`npm run check:invariants` enforces 28 static rules) plus the non-CI-caught Playwright visual check.
   - Add a 1-line Anti-Bloat Rule under Non-Negotiable Rules (net reduction ≥ 1,600 B).
2. **Deduplicate `spec/rules.md`** (`4,924 B` → target `~3,800–4,200 B`):
   - Remove rules graduated to `check-invariants.mjs` (`no-cross-service-import`, `validateOutboundUrl()` return-check, `zodSchema`/annotation basics) and keep only semantic architecture/security contracts.
3. **Deduplicate the 5 `.agents/skills/*/SKILL.md` files** (`23,643 B` → target `~16,500–18,000 B`):
   - `local-mcp-dev/SKILL.md`: drop duplicates of `AGENTS.md` / `spec/rules.md` and point to `spec/rules.md` §1 for MCP/batch contracts.
   - `service-hardening/SKILL.md`: drop duplicates of `.unref()` / `createTempDir()` / `zodSchema`.
   - `dashboard-and-mcp-app-ui/SKILL.md`: drop rules now caught by `check-invariants.mjs` (`innerHTML`, `beforeunload`, parity checks).
   - `github-ci-triage/SKILL.md`: move inline Git Data API push Python code into `.agents/skills/github-ci-triage/scripts/gh-api-push.py`.
   - `release-and-registry/SKILL.md`: replace manual version-parity bullet with `node .agents/skills/release-and-registry/scripts/check-version-parity.mjs`.

### Phase 4: Lean Scripts & MCP Tool Description Hygiene
1. Add `.agents/skills/github-ci-triage/scripts/gh-api-push.py` (supports multi-file Git Data API commit & push from CLI flags/stdin).
2. Add `scripts/context-budget-report.mjs` (compact 1-screen byte/token report for rules, specs, skills, and MCP tool descriptions).
3. Trim the ~15–20 MCP tool descriptions exceeding 200 chars to concise 1-sentence descriptions (no behavioural or schema changes) and verify all tool-metadata tests pass.

## 5. Expected Impact

| Surface | Baseline Bytes (Est. Tokens) | Target Bytes (Est. Tokens) | Reduction |
| --- | --- | --- | --- |
| `AGENTS.md` (always loaded every turn) | 6,020 B (~1,505 tok) | ~4,200 B (~1,050 tok) | **-30%** (-455 tok/session) |
| `spec/rules.md` | 4,924 B (~1,231 tok) | ~4,000 B (~1,000 tok) | **-19%** (-231 tok) |
| `.agents/skills/*/SKILL.md` (5 skills combined) | 23,643 B (~5,912 tok) | ~17,000 B (~4,250 tok) | **-28%** (-1,662 tok) |
| Active `spec/implementation-plan-*.md` | 208,550 B (~52,138 tok) | ~45,000–59,000 B (~11–15K tok) | **-72% to -78%** (-37–41K tok) |
| MCP tool descriptions (`tools/list`, 237 tools) | 27,299 B (~6,825 tok) | ~24,500 B (~6,125 tok) | **-10%** (-700 tok/session) |
| Deterministic CI invariants (`check-invariants.mjs`) | 23 rules | 29 rules (+6 automated) | **+26% automated enforcement** |

## 6. Verification Checks

Once approved and implemented, verify with:

1. `node scripts/context-budget-report.mjs` — confirm every target meets its byte/token budget and net-zero anti-bloat rule.
2. `npm run check:invariants` — confirm all 29 invariant checks pass (including tighter `AGENTS.md` 5 KB cap, new `spec/rules.md` / `spec/requirements.md` caps, active-plan count cap, and the 5 newly graduated static checks).
3. `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci` — full `build:check`, `check:invariants`, `eslint .`, `prettier --check .`, `typecheck`, and `test:coverage:ci` (≥75/75/75 gates, zero regressions).
4. `node .agents/skills/release-and-registry/scripts/check-version-parity.mjs` — confirm parity script executes cleanly.
5. `python3 .agents/skills/github-ci-triage/scripts/gh-api-push.py --help` — confirm extracted push helper runs without syntax errors.
6. Confirm GitHub Actions CI passes 4/4 (`ubuntu-latest` & `windows-latest` on Node 22 & 24) after pushing.
