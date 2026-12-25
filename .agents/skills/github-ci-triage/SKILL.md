---
name: github-ci-triage
description: Poll GitHub Actions workflow runs, download failed job logs across redirects, diagnose lint, typecheck, test, or coverage failures, and verify green matrix builds. Use whenever CI is failing on GitHub, after pushing a commit to verify Actions status, or when debugging OS-specific or Node-version-specific CI failures.
---

# GitHub CI Triage

Efficiently inspect GitHub Actions runs, fetch failed job logs, isolate root causes across OS and runtime matrices, and confirm green builds after pushing fixes.

## When to Use

- The user reports that CI is failing on GitHub
- Verifying a freshly pushed commit when local tooling differs from CI (e.g., different Node version or OS)
- Diagnosing matrix-only failures (Windows vs Ubuntu, Node 22 vs Node 24)

## Steps

1. **Locate the target run.** Query `https://api.github.com/repos/<owner>/<repo>/actions/runs?per_page=6` with the user's GitHub PAT (from memory, never echoed in chat) and match the target commit SHA and workflow name.
2. **List all matrix jobs.** Query `/actions/runs/<run_id>/jobs` and inspect every job's `status`, `conclusion`, and failed step names. Check all failing OS/runtime combinations before pushing a fix so platform-specific issues are resolved in a single commit.
3. **Download failed job logs without leaking auth across redirects.** The endpoint `/actions/jobs/<job_id>/logs` returns a `302` redirect to Azure Blob Storage, which rejects forwarded `Authorization` headers with `401`. Use `curl -sS -L` (which strips `Authorization` on cross-host redirects) or handle the `302` manually without sending `Authorization` to the signed URL.
4. **Extract the exact failure.** Search the downloaded log for:

   - Lint errors (`eslint`, `✖`)
   - Formatting mismatches (`prettier --check`)
   - Typecheck errors (`error TS`)
   - Test failures (`not ok `, `AssertionError`, `cancelledByParent`, `failing tests:`)
   - Coverage gate failures (`all files`, threshold messages)

5. **Fix, pre-check, and re-verify.** Apply fixes for all failing matrix jobs together, run local formatting and syntax checks, commit and push, and poll `/actions/runs` until all matrix jobs reach `conclusion: success`.

## Gotchas

- **Redirect `401` with Python `urllib`:** Default `urllib.request.urlopen` forwards the `Authorization` header to Azure Blob Storage and fails with `HTTP 401`. Use `curl -sS -L` or a custom `NoRedirect` handler that requests the `Location` URL without `Authorization`.
- **Single-job tunnel vision:** When Ubuntu fails early on lint or typecheck, Windows may still have a separate path or symlink failure. Once lint/typecheck pass, inspect both Ubuntu and Windows jobs before concluding.
- **Check `git status -s` before API uploads:** Only upload tracked/intended source files so gitignored build artefacts (e.g. `src/shared/css/dist/common.css`) are not committed.
- **No secret leakage:** Never print or log tokens, and always clean up temporary `GIT_ASKPASS` files via `trap`.

## Bundled Scripts

- Poll a commit's CI run and print failed job log snippets in one call:
  `GITHUB_TOKEN=<token> python3 .agents/skills/github-ci-triage/scripts/ci-status.py samliew/local-mcp <sha> --wait`
