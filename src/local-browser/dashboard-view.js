// @ts-check
/**
 * Dedicated Local Browser dashboard view module (`src/local-browser/dashboard-view.js`).
 * Delegates directly to `renderDashboardHtml` (which renders the shared `toolsetProfile`
 * bar and WeakSet-guarded interactive listeners inside `#sec-security`).
 */

import { renderDashboardHtml } from '../shared/dashboard-ui.js';

/**
 * Renders the dedicated `/browser` dashboard view HTML.
 *
 * @param {Parameters<typeof renderDashboardHtml>[0]} navItems
 * @param {Record<string, unknown>} state
 * @returns {string}
 */
export function renderBrowserDashboardView(navItems, state = {}) {
  return renderDashboardHtml(
    navItems,
    /** @type {Parameters<typeof renderDashboardHtml>[1]} */ (/** @type {unknown} */ (state))
  );
}
