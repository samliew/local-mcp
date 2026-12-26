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

1. **Confirm `main` is green first.** Verify that the latest commit on `main` has passed all 4 GitHub Actions CI matrix jobs (`ubuntu-latest` and `windows-latest` on Node 22 and 24).
2. **Bump versions in lockstep across all locations:**

   - `package.json` (`version`)
   - `package-lock.json` (root `version` and `packages[""].version`)
   - `server.json` (`version` and `packages[0].version`)
   - `src/shared/mcp-app-shell.js` (client version string, then run `npm run build` so bundled MCP App HTMLs stay in sync)
   - Grep for hardcoded client versions in per-service `src/*/mcp-app/app.js` panels and `src/local-connector/mcp-federation.js` (`new Client({ name: 'local-mcp-federation', version: ... })`)

3. **Update release history and docs.** Append the release entry to `spec/context.md`, check `package.json` `description` for newly shipped services, and check `README.md` for any unmentioned tools or CLI flags.
4. **Verify manifests, packaging, and CI:**

   - Run `npm run format:check`, `npm run build:check`, and `tests/shared/registry-manifest.test.js` (or full `npm run ci` on Node 22/24).
   - Check `npm pack --dry-run` to ensure only intended files are included and no secrets or runtime state leak into the tarball.

5. **Commit, push, and cut the GitHub Release.** Commit with the next 5-digit sequential prefix (`00XXX Bump version to X.Y.Z`), push to `origin/main`, wait for CI to go green, and publish the GitHub Release (`vX.Y.Z`) with concise release notes. The release workflow (`release.yml` on Node 24) automatically publishes to npm via OIDC Trusted Publishing and submits `server.json` to the Official MCP Registry via pinned `mcp-publisher`.

## Gotchas

- **Version mismatch breaks CI:** `tests/shared/registry-manifest.test.js` fails if `package.json` and `server.json` versions drift.
- **Node 24 OIDC requirement:** Keep `.github/workflows/release.yml` on Node 24 for npm OIDC Trusted Publishing and preserve the pinned `mcp-publisher` SHA-256 verification.
- **MCP App bundle drift:** Updating the version string in `src/shared/mcp-app-shell.js` or any `src/*/mcp-app/app.js` requires rebuilding all 9 MCP App HTML bundles (`npm run build`) before pushing.
- **v3.0.0 pre-release signing key:** Before tagging `v3.0.0`, generate an offline Ed25519 keypair outside any git repo with `node scripts/generate-release-key.mjs <path-to-key.pem>`, upload the private key as `RELEASE_SIGNING_KEY_PEM` (`gh secret set`), and replace the placeholder `PINNED_RELEASE_PUBLIC_KEY_PEM` in `src/shared/update-manager.js`.
- **v3.0.0 breaking default:** `local-folder` mounts now default `allowRemoteMcp` to `false` (fail-closed opt-in matching other services); call this out in the `v3.0.0` release notes.

## Bundled Scripts

- Verify version parity across `package.json`, `package-lock.json`, and `server.json`:
  `node .agents/skills/release-and-registry/scripts/check-version-parity.mjs`
- Generate offline Ed25519 release signing keypair (outside git repo, mode `0600`):
  `node scripts/generate-release-key.mjs <path-to-private-key.pem>`
