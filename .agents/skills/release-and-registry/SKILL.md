---
name: release-and-registry
description: Bump versions, verify manifests, and prepare or publish releases of @samliew/local-mcp to GitHub Releases, npm (OIDC Trusted Publishing), and the Official MCP Registry. Use when bumping the local-mcp version, writing release notes, checking server.json parity, or cutting a new tag/release.
---

# Release and Registry

Execute a clean, lockstep release of `@samliew/local-mcp` across npm, GitHub Releases, GitHub Pages, and the Official MCP Registry.

## When to Use

- Bumping the `@samliew/local-mcp` package version (`patch`, `minor`, or `major`)
- Verifying `package.json`, `package-lock.json`, `server.json`, and MCP App version parity
- Preparing consolidated release notes or triggering `.github/workflows/release.yml`

## Steps

1. **Enforce a hard two-step gate — never bump or release in the same commit as code changes.** First push feature/fix commits to `main` and confirm all 4 GitHub Actions CI matrix jobs (`ubuntu-latest` and `windows-latest` on Node 22 and 24) report `conclusion: success`. Only then bump the version and cut the release.
2. **Verify the live remote version before bumping or reverting.** Never trust a stale local checkout after Git Data API pushes. Query `GET /repos/<owner>/<repo>/releases/latest` (and `package.json` on `main`) so version bumps and rollbacks always start from the real latest release.
3. **Bump versions in lockstep across all four locations:**

   - `package.json` (`version`)
   - `package-lock.json` (root `version` and `packages[""].version`)
   - `server.json` (`version` and `packages[0].version`)
   - `src/shared/mcp-app-shell.js` (client version string, then run `npm run build` so bundled MCP App HTMLs stay in sync)

4. **Update release history and docs.** Append the release entry to `spec/context.md` and check `README.md` for any unmentioned tools or CLI flags.
5. **Verify manifests, packaging, and CI:**

   - Run `npm run format:check`, `npm run build:check`, and `tests/shared/registry-manifest.test.js` (or full `npm run ci` on Node 22/24).
   - Check `npm pack --dry-run` to ensure only intended files are included and no secrets or runtime state leak into the tarball.

6. **Commit, push, and cut the GitHub Release.** Commit with the next 5-digit sequential prefix (`00XXX Bump version to X.Y.Z`), push to `origin/main` (including the **git-tracked** rebuilt `src/*/mcp-app/*.html` and `src/shared/mcp-app/*.html` bundles, never gitignored `src/shared/css/dist/common.css`), wait for CI to go green, and publish the GitHub Release (`vX.Y.Z`) with concise release notes. The release workflow (`release.yml` on Node 24) automatically publishes to npm via OIDC Trusted Publishing and submits `server.json` to the Official MCP Registry via pinned `mcp-publisher`.

## Rollback Procedure (Premature Release)

If a GitHub Release is created before CI is green:

1. Inspect `Publish Release to NPM` and confirm `Verify CI suite` failed (nothing reached npm or the MCP Registry).
2. Delete both the GitHub Release (`DELETE /releases/<id>`) and its tag (`DELETE /git/refs/tags/vX.Y.Z`).
3. Fix CI on `main` while holding the version at the real latest release from `/releases/latest`. Only re-bump and re-release after all 4 CI matrix jobs pass.

## Gotchas

- **Version mismatch breaks CI:** `tests/shared/registry-manifest.test.js` fails if `package.json` and `server.json` versions drift.
- **Node 24 OIDC requirement:** Keep `.github/workflows/release.yml` on Node 24 for npm OIDC Trusted Publishing and preserve the pinned `mcp-publisher` SHA-256 verification.
- **MCP App bundle drift:** Updating the version string in `src/shared/mcp-app-shell.js` requires rebuilding and committing all git-tracked MCP App HTML bundles (`npm run build`) before pushing.
- **Stale local checkout:** After API pushes, local `package.json` may lag behind GitHub's latest release; always verify remote `/releases/latest` first.
