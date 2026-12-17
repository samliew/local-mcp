# Implementation Plan: Cap Dashboard & UI Font-Weights at 500

## Goal Description

Enforce a maximum `font-weight` of `500` across all Local MCP UI surfaces—the unified loopback dashboard (`src/shared/css/common.scss`), the Local Browser MCP App inspector (`src/local-browser/mcp-app/template.html`), and the OAuth 2.1 consent page (`src/shared/oauth-server.js`)—and add an automated regression test in `tests/shared/dashboard-ui.test.js` so no `font-weight > 500`, `bold`, or `bolder` is reintroduced.

## Proposed Changes

1. **`src/shared/css/common.scss`** (+ rebuilt `src/shared/css/dist/common.css`):
   - Add a base rule `strong, b, th, h1, h2, h3, h4, h5, h6 { font-weight: 500; }`.
   - Replace all 32 `font-weight: 600` / `font-weight: 700` declarations with `font-weight: 500`.
2. **`src/local-browser/mcp-app/template.html`** (+ rebuilt `src/local-browser/mcp-app/inspector.html`):
   - Add `strong, b, th, h1, h2, h3, h4, h5, h6 { font-weight: 500; }`.
   - Update `.title`, `.badge`, and `.kv-val` from `600` to `500`.
3. **`src/shared/oauth-server.js`**:
   - In `_renderConsentHtml()`, add `strong, b, th, h1, h2, h3, h4, h5, h6 { font-weight: 500; }` and change `.code` (`700` -> `500`) and `button` (`600` -> `500`).
4. **`tests/shared/dashboard-ui.test.js`**:
   - Add a regression test asserting no `font-weight > 500`, `bold`, or `bolder` exists in `common.scss`, `dist/common.css`, `template.html`, `inspector.html`, or `oauth-server.js`.

## Verification

- `npm run build`
- `npm run format`
- `node --test tests/shared/dashboard-ui.test.js`
- `npm run ci`
