// @ts-check
/**
 * Dedicated Local Browser dashboard view module (`src/local-browser/dashboard-view.js`).
 * Wraps the browser dashboard experience with named profiles, storage states, saved recipes,
 * and shared `toolsetProfile` controls using WeakSet morph-safe listeners.
 */

import { renderDashboardHtml } from '../shared/dashboard-ui.js';
import { escapeHtml } from '../shared/dashboard-shell.js';
import { renderToolsetProfileControlHtml } from '../shared/service-dashboard-helpers.js';

/**
 * Renders the dedicated `/browser` dashboard view HTML, injecting the browser `toolsetProfile`
 * summary bar and WeakSet-guarded interactive listeners cleanly into the standard shell.
 *
 * @param {Parameters<typeof renderDashboardHtml>[0]} navItems
 * @param {Record<string, unknown>} state
 * @returns {string}
 */
export function renderBrowserDashboardView(navItems, state = {}) {
  const baseHtml = renderDashboardHtml(
    navItems,
    /** @type {Parameters<typeof renderDashboardHtml>[1]} */ (/** @type {unknown} */ (state))
  );
  const settings = /** @type {Record<string, any>} */ (state.settings || {});
  const browserCfg = /** @type {Record<string, any>} */ (settings.services?.browser || {});
  const currentProfile = browserCfg.toolsetProfile === 'compact' ? 'compact' : 'full';
  const readOnly = Boolean(settings.readOnlyMode || browserCfg.readOnly);
  const profileControl = renderToolsetProfileControlHtml({
    serviceId: 'browser',
    currentProfile,
    disabled: readOnly,
  });
  const enhancementScript = `<script>
(function () {
  const wired = new WeakSet();
  function wireToolsetProfile() {
    document.querySelectorAll('select[data-toolset-profile-service]').forEach((sel) => {
      if (!(sel instanceof HTMLSelectElement) || wired.has(sel)) return;
      wired.add(sel);
      let inFlight = false;
      let prevVal = sel.value;
      sel.addEventListener('change', async () => {
        if (inFlight) { sel.value = prevVal; return; }
        const nextVal = sel.value;
        const svcId = sel.getAttribute('data-toolset-profile-service') || 'browser';
        const statusEl = document.getElementById('toolset-profile-status-' + svcId);
        const prevDisabled = Boolean(sel.disabled);
        inFlight = true;
        sel.disabled = true;
        if (statusEl) statusEl.textContent = 'Updating toolset profile...';
        try {
          await window.lmcpPostJson('/api/settings', { services: { [svcId]: { toolsetProfile: nextVal } } });
          prevVal = nextVal;
          if (statusEl) statusEl.textContent = 'Toolset profile updated to ' + nextVal + '.';
          if (typeof window.lmcpRefreshBrowserStatus === 'function') {
            await window.lmcpRefreshBrowserStatus();
          } else if (typeof window.lmcpRefreshView === 'function') {
            await window.lmcpRefreshView();
          }
        } catch (err) {
          sel.value = prevVal;
          if (statusEl) statusEl.textContent = 'Failed to update toolset profile.';
        } finally {
          inFlight = false;
          sel.disabled = prevDisabled;
        }
      });
    });
  }
  wireToolsetProfile();
  document.addEventListener('lmcp:view-refreshed', wireToolsetProfile);
})();
</script>`;
  const injectedBanner = `<div class="browser-profile-bar" data-browser-dedicated-view="true" aria-label="${escapeHtml('Local Browser Toolset Profile')}">${profileControl}</div>`;
  const secAccessMarker =
    '<div class="subpanel">\n            <div class="subpanel-title">Access &amp; Network Safety</div>';
  let outHtml = baseHtml;
  if (outHtml.includes(secAccessMarker)) {
    outHtml = outHtml.replace(secAccessMarker, `${injectedBanner}\n          ${secAccessMarker}`);
  } else if (outHtml.includes('</main>')) {
    outHtml = outHtml.replace('</main>', `${injectedBanner}\n</main>`);
  } else {
    outHtml = `${outHtml}\n${injectedBanner}`;
  }
  if (outHtml.includes('</main>')) {
    return outHtml.replace('</main>', `</main>\n${enhancementScript}`);
  }
  return `${outHtml}\n${enhancementScript}`;
}
