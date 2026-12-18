# Implementation Plan: Increase Global Test Coverage to 90%

- **Target:** `test:coverage:ci` in `package.json` (`--test-coverage-lines=90 --test-coverage-branches=90 --test-coverage-functions=90`).
- **Scope:**
  1. `tests/shared/`: `bin/local-mcp.js`, `orchestrator.js`, `tunnel-setup.js`, `cloudflare-manager.js`, `doctor.js`, `force-stop.js`, `oauth-server.js`, `task-agent-runner.js`, `views/*.js`, `folder-picker.js`, and `scripts/*.mjs`.
  2. `tests/local-terminal/`: `pty-manager.js`, `tools.js`, `client.js`, `index.js`.
  3. `tests/local-folder/`: `fs-tools.js`, `code-intel.js`.
  4. `tests/local-desktop/`: `tools.js`, `desktop-tray.js`.
- **Verification:** `npm run ci` exits `0` locally and on GitHub Actions (`ubuntu-latest` + `windows-latest`).
