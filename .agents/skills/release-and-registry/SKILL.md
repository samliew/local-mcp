---
name: release-and-registry
description: Bump versions, verify manifests, and prepare or publish releases of @samliew/local-mcp to GitHub Releases, npm (OIDC Trusted Publishing), and the Official MCP Registry. Use when bumping the local-mcp version, writing release notes, checking server.json parity, or cutting a new tag/release.
---

# Release and Registry

Execute a lockstep release of `@samliew/local-mcp` across npm, GitHub Releases, GitHub Pages, and the Official MCP Registry.

## When to Use

- Bumping the `@samliew/local-mcp` version (`patch`, `minor`, or `major`)
- Verifying `package.json`, `package-lock.json`, `server.json`, and MCP App version parity
- Preparing release notes or triggering `.github/workflows/release.yml`

## Steps

1. **Two-step gate — never bump or release in the same commit as code changes.** Confirm all 4 CI matrix jobs (`ubuntu-latest` + `windows-latest`, Node 22 & 24) pass on `main` first.
2. **Verify live remote version:** Query `GET /repos/samliew/local-mcp/releases/latest` and `package.json` on remote `main` before bumping or reverting (never trust a stale local checkout after API pushes).
3. **Bump in lockstep across all 3 locations:** `package.json` (`version`), `package-lock.json` (root + `packages[""]`), and `server.json` (`version` + `packages[0].version`), then run `npm run build` so git-tracked MCP App HTML bundles receive the new `package.json` version automatically (dashboard footers and API docs also read `package.json` dynamically).
4. **Update history & docs:** Append the release entry to `spec/context.md` (keep `< 12 KB`) and verify `README.md` covers any new tools or CLI flags.
5. **Verify parity, packaging & CI:**
   - Run `node .agents/skills/release-and-registry/scripts/check-version-parity.mjs`.
   - Run `node .agents/skills/local-mcp-dev/scripts/ship-check.mjs` and `node --test tests/shared/registry-manifest.test.js`.
   - Check `npm pack --dry-run` to ensure no secrets or runtime files leak into the tarball.
6. **Push bump commit & publish release:** Push `00XXX Bump version to X.Y.Z` (including git-tracked rebuilt `src/*/mcp-app/*.html` and `src/shared/mcp-app/*.html`, never gitignored `common.css`), wait for 4/4 CI green, then publish GitHub Release `vX.Y.Z`. `.github/workflows/release.yml` (Node 24) automatically publishes to npm via OIDC Trusted Publishing and submits `server.json` via pinned `mcp-publisher` SHA-256 verification.

## Rollback Procedure (Premature Release)

1. Confirm `Verify CI suite` failed in `Publish Release to NPM` (nothing reached npm or the MCP Registry).
2. Delete the GitHub Release (`DELETE /releases/<id>`) and tag (`DELETE /git/refs/tags/vX.Y.Z`).
3. Fix CI on `main` at the real latest release version before re-bumping and re-releasing.
