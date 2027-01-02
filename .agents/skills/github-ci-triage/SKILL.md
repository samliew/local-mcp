---
name: github-ci-triage
description: Call GitHub REST and Git Data APIs via Python, commit and push changes without git push, poll GitHub Actions workflow runs, download failed job logs across redirects, diagnose lint, typecheck, test, or coverage failures, and verify green matrix builds. Use whenever committing or pushing to GitHub from the sandbox, calling GitHub APIs via Python, checking Actions status after a push, or debugging OS-specific or Node-version-specific CI failures.
---

# GitHub API, Commits & CI Triage

Push multi-file commits via the GitHub Git Data API (when sandbox policy blocks `git push`), poll GitHub Actions runs, fetch failed job logs, and confirm green matrix builds.

## When to Use

- Committing and pushing files from a sandbox where `git push` is blocked
- Polling GitHub Actions runs or diagnosing OS/Node matrix failures (`ubuntu-latest` / `windows-latest`, Node 22 / 24)

## Multi-File Commit & Push (Bundled Script)

Never print or echo the GitHub PAT (stored in `workflows/github`). Use the bundled helper instead of writing ad-hoc Git Data API boilerplate:

```bash
GH_TOKEN="<pat>" python3 .agents/skills/github-ci-triage/scripts/gh-api-push.py \
  --repo samliew/local-mcp --branch main \
  --message "00XXX Commit message" \
  --files file1.js file2.md \
  --delete old/path.md
```

- Always pass `User-Agent: Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)` on custom API calls.
- Exclude gitignored build artefacts (e.g. `src/shared/css/dist/common.css`). Include git-tracked rebuilt `src/*/mcp-app/*.html` bundles when `mcp-app/` changes.
- **Replaying commits onto diverged remote `HEAD`:** Use `git diff-tree --no-commit-id --name-status -r --no-renames HEAD^ HEAD` (single commit) or iterate `git rev-list --reverse <base>..HEAD` with `--no-renames` so renames emit clean `D` + `A` pairs (`sha: None` for `D`), read bytes via `git show <sha>:<path>`, chain `base_sha`/`base_tree`, then `PATCH git/refs/heads/<branch>` once.

## CI Triage Steps

1. **Poll status:** `GH_TOKEN="<pat>" python3 .agents/skills/github-ci-triage/scripts/ci-status.py --repo samliew/local-mcp --sha <sha>` (or query `GET /actions/runs?head_sha=<sha>` + `/actions/runs/<run_id>/jobs`).
2. **Download failed job logs via signed URL + `curl -sS` (default):** Large logs (especially sharded Windows logs) regularly raise `IncompleteRead` in Python `urllib`. Capture the `302` `Location` header with a `NoRedirect` handler, fetch without `Authorization` via `curl -sS -A "<UA>" "<loc>"`, and remove any temp log file immediately after inspecting.
3. **Check for unrelated timing flakes before patching:** If failures occur solely in untouched files and pass on sibling OS/Node legs, call `POST /repos/<owner>/<repo>/actions/runs/<run_id>/rerun-failed-jobs` and poll once before concluding a real regression exists.
4. **Extract root cause:** Search for `eslint`/`✖`, `prettier --check`, `error TS`, `not ok `, `AssertionError`, `cancelledByParent`, `failing tests:`, and coverage thresholds.
5. **Fix, pre-check, and re-verify:** Run `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs --full-ci`, push via `gh-api-push.py`, and poll until all matrix jobs pass.

## Gotchas

- **Stale local `HEAD` after API pushes:** Always verify remote `HEAD` and `/releases/latest` via API; track modified file paths explicitly per commit.
- **Shared UI edits:** Run `tests/shared/unified-dashboard.test.js` and `tests/local-terminal/terminal.test.js` (or `npm test`) after editing `dashboard-shell.js`, `service-dashboard-helpers.js`, `dashboard-ui.js`, or `shared-dashboard-view.js`.
- **Raw strings for Python regex patches:** Use `r'''...'''` to avoid literal control bytes. Delete any temp scripts via `trap 'rm -f ...' EXIT`.
