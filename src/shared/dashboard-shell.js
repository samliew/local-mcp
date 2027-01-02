// @ts-check
import { getVersionedAssetUrl } from './static-assets.js';
import { escapeHtml } from './audit-formatter.js';
import {
  getCommandPaletteClientScript,
  renderCommandPaletteHtml,
  renderCommandPaletteTriggerHtml,
} from './dashboard-command-palette.js';
import { ICONS } from './dashboard-icons.js';

import { PACKAGE_VERSION } from './version.js';

export { escapeHtml };

/**
 * Shared HTML shell for the unified `local-mcp` loopback dashboard.
 * Renders the top-left clickable `<h1>` service-selector dropdown that navigates
 * between Shared Settings (`/`), Local Browser (`/browser`), and Local Folder (`/folder`),
 * connects `/api/events` SSE for live updates, and displays global OAuth & tool approval banners.
 */

/**
 * Compact clipboard copy SVG icon for icon-only Copy buttons.
 */
export const COPY_ICON_SVG = ICONS.copy;

/**
 * Compact refresh SVG icon for Refresh buttons.
 */
export const REFRESH_ICON_SVG = ICONS.refresh;

/**
 * Masks the path token segment in an MCP/SSE connector URL for safe display.
 *
 * @param {string | null | undefined} url
 * @returns {string}
 */
export function maskConnectorUrl(url) {
  if (!url) return '';
  return String(url).replace(/(\/(?:mcp|sse|messages|t|openapi\.json)\/)([A-Za-z0-9_-]+)/gi, '$1••••••••••••••••');
}

/**
 * @typedef {Object} DashboardNavItem
 * @property {string} id - 'shared' | 'browser' | 'folder' | future service IDs.
 * @property {string} label - Display label (e.g. 'Local MCP Dashboard', 'Local Browser', 'Local Folder').
 * @property {string} href - Route path (e.g. '/', '/browser', '/folder').
 * @property {string} [badge] - Optional status pill text (e.g. 'RUNNING', 'READ-ONLY', 'STOPPED').
 * @property {string} [badgeClass] - Optional pill variant class (e.g. 'ok', 'warn', 'err').
 */

/**
 * Resolves the status pill text and CSS variant class for a service.
 *
 * @param {import('./service-plugin.js').ServiceHealthStatus} svc
 * @param {boolean} [paused=false]
 * @returns {{ text: string, pillClass: 'ok' | 'warn' | 'err' }}
 */
export function resolveServiceStatusPill(svc, paused = false) {
  if (paused) return { text: 'STOPPED', pillClass: 'warn' };
  if (svc.enabled === false) return { text: 'DISABLED', pillClass: 'warn' };
  if (svc.state === 'not_installed') return { text: 'NOT INSTALLED', pillClass: 'warn' };
  if (svc.state === 'running') {
    return svc.details?.readOnly ? { text: 'READ-ONLY', pillClass: 'warn' } : { text: 'RUNNING', pillClass: 'ok' };
  }
  return {
    text: String(svc.state || 'stopped')
      .toUpperCase()
      .replace(/_/g, ' '),
    pillClass: svc.state === 'error' ? 'err' : 'warn',
  };
}

/**
 * Builds unified dashboard dropdown navigation items from service health snapshots.
 *
 * @param {import('./service-plugin.js').ServiceHealthStatus[]} services
 * @param {boolean} [paused=false]
 * @returns {DashboardNavItem[]}
 */
export function buildServiceNavItems(services, paused = false) {
  return [
    { id: 'shared', label: 'Local MCP Dashboard', href: '/' },
    ...services.map((s) => {
      const pill = resolveServiceStatusPill(s, paused);
      return {
        id: s.id,
        label: s.name,
        href: s.dashboardPath,
        badge: pill.text,
        badgeClass: pill.pillClass,
      };
    }),
  ];
}

/**
 * @param {string} version
 * @returns {string}
 */
function buildDashboardFooterHtml(version) {
  return `<footer class="dashboard-footer">
      <a href="/hub?tab=system" class="footer-version-link" id="shell-version-link" data-tooltip="View runtime info and software updates">
        <span>Local MCP v${escapeHtml(version)}</span>
        <span id="shell-update-dot" class="footer-update-dot hidden" role="img" aria-label="Update available"></span>
      </a>
    </footer>`;
}

const CACHED_DEFAULT_FOOTER_HTML = buildDashboardFooterHtml(PACKAGE_VERSION);

/**
 * Renders the shared, reusable Local MCP page footer with the startup-cached
 * package version from `package.json` unless explicitly overridden.
 *
 * @param {{ version?: string }} [options]
 * @returns {string}
 */
export function renderDashboardFooterHtml(options = {}) {
  const customVersion = typeof options?.version === 'string' ? options.version.trim() : '';
  if (!customVersion || customVersion === PACKAGE_VERSION) {
    return CACHED_DEFAULT_FOOTER_HTML;
  }
  return buildDashboardFooterHtml(customVersion);
}

/**
 * Renders the unified dashboard HTML shell wrapping a view's body content.
 *
 * @param {{
 *   title: string,
 *   activeId: string,
 *   navItems: DashboardNavItem[],
 *   extraStylesheets?: string[],
 *   topbarActionsHtml?: string,
 *   bodyHtml: string,
 *   scriptHtml?: string,
 *   paused?: boolean,
 *   version?: string,
 *   canRunMaintenance?: boolean,
 *   advancedMode?: boolean,
 * }} options
 * @returns {string}
 */
export function renderDashboardShell(options) {
  const baseNav = Array.isArray(options.navItems) ? [...options.navItems] : [];
  if (!baseNav.some((n) => n.id === 'hub')) {
    baseNav.push({ id: 'hub', label: 'Developer Hub', href: '/hub' });
  }
  const navItems = baseNav;
  const activeItem = navItems.find((n) => n.id === options.activeId) ?? navItems[0];
  const extraCss = (options.extraStylesheets ?? [])
    .filter((href) => typeof href === 'string' && href.trim().length > 0)
    .map((href) => `\n  <link rel="stylesheet" href="${escapeHtml(href.trim())}" />`)
    .join('');
  const topbarActions = options.topbarActionsHtml ? `\n        ${options.topbarActionsHtml}` : '';
  const extraScript = options.scriptHtml ? `\n  ${options.scriptHtml}` : '';

  const menuItemsHtml = navItems
    .map((item) => {
      const isActive = item.id === options.activeId;
      const badgeClass = item.badgeClass ? ` ${escapeHtml(item.badgeClass)}` : '';
      const dotClass =
        item.badgeClass === 'ok'
          ? 'dot-ok'
          : item.badgeClass === 'warn'
            ? 'dot-warn'
            : item.badgeClass === 'err' || item.badgeClass === 'error'
              ? 'dot-err'
              : 'dot-muted';
      const showTextTag = item.badge && !/^(RUNNING|ACTIVE)$/i.test(item.badge);
      const badgeHtml = item.badge
        ? `<span class="nav-status-wrap" data-nav-badge="${escapeHtml(item.id)}" data-tooltip="${escapeHtml(item.label)}: ${escapeHtml(item.badge)}"><span class="nav-status-dot ${dotClass}" aria-hidden="true"></span>${showTextTag ? `<span class="nav-status-tag${badgeClass}">${escapeHtml(item.badge)}</span>` : `<span class="visually-hidden"> (${escapeHtml(item.badge)})</span>`}</span>`
        : '';
      return `<a class="brand-menu-item${isActive ? ' active' : ''}" href="${escapeHtml(item.href)}" role="menuitem"${isActive ? ' aria-current="page"' : ''}>
        <span>${escapeHtml(item.label)}</span>
        ${badgeHtml}
      </a>`;
    })
    .join('\n        ');

  const isAdvanced = Boolean(options.advancedMode);
  return `<!doctype html>
<html lang="en"${isAdvanced ? ' data-advanced="true"' : ''}>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(options.title)} — Local MCP</title>
  <link rel="stylesheet" href="${getVersionedAssetUrl('/assets/common.css')}" />
  <link rel="stylesheet" href="${getVersionedAssetUrl('/assets/uplot.css')}" />${extraCss}
</head>
<body data-service="${escapeHtml(options.activeId || 'shared')}">
  <div class="container">
    <a href="#main-content" class="skip-link">Skip to main content</a>
    <header class="topbar">
      <div class="topbar-brand">
        <nav class="brand-switcher" aria-label="Services">
          <h1 class="brand-h1">
            <button
              type="button"
              id="brand-switcher-btn"
              class="brand-h1-btn"
              aria-haspopup="menu"
              aria-expanded="false"
              aria-controls="brand-switcher-menu"
            >
              <span>${escapeHtml(activeItem?.label ?? 'Local MCP')}</span>
              <span class="chevron" aria-hidden="true">▼</span>
            </button>
          </h1>
          <div id="brand-switcher-menu" class="brand-menu" role="menu" aria-labelledby="brand-switcher-btn">
            ${menuItemsHtml}
          </div>
        </nav>
        <span class="pill sse-pill" id="shell-sse-pill" role="status" aria-live="polite" data-tooltip="Live server event stream"><span class="sse-dot" aria-hidden="true"></span><span id="shell-sse-label" class="sse-label-text">Connecting…</span></span>
      </div>
      <div class="topbar-actions">
        <button type="button" id="lmcp-advanced-toggle" class="btn btn-sm advanced-toggle-btn${isAdvanced ? ' active' : ''}" aria-label="Toggle Advanced Mode" aria-pressed="${isAdvanced ? 'true' : 'false'}" data-tooltip="Toggle Advanced Mode (show telemetry, per-tool toggles, and developer tools)"><svg class="lmcp-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="2.5" y1="4" x2="13.5" y2="4"/><circle cx="5.5" cy="4" r="1.5" fill="currentColor"/><line x1="2.5" y1="8" x2="13.5" y2="8"/><circle cx="10.5" cy="8" r="1.5" fill="currentColor"/><line x1="2.5" y1="12" x2="13.5" y2="12"/><circle cx="6.5" cy="12" r="1.5" fill="currentColor"/></svg><span class="btn-label-hide-sm">Advanced</span></button>${renderCommandPaletteTriggerHtml()}<button type="button" id="lmcp-assistant-btn" class="btn btn-icon lmcp-assistant-trigger" aria-label="Operator Assistant" aria-haspopup="dialog" aria-controls="lmcp-assistant-dialog" data-tooltip="Operator Assistant (Ctrl+Shift+A)">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.5l1.4 3.4L13 6.3l-3.6 1.4L8 11.1 6.6 7.7 3 6.3l3.6-1.4L8 1.5z"/><path d="M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z"/></svg>
        </button>${topbarActions}
        <button type="button" id="lmcp-mobile-nav-btn" class="btn btn-icon mobile-nav-trigger hidden" aria-label="On this page" aria-haspopup="dialog" aria-controls="lmcp-mobile-nav-dialog" data-tooltip="Page sections">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><line x1="2.5" y1="4" x2="13.5" y2="4"/><line x1="2.5" y1="8" x2="13.5" y2="8"/><line x1="2.5" y1="12" x2="13.5" y2="12"/></svg>
        </button>
      </div>
    </header>
    <div class="page-layout" id="lmcp-page-layout">
      <aside id="lmcp-section-rail" class="section-rail hidden" aria-label="On this page">
        <div class="section-rail-inner">
          <div class="section-rail-header">
            <span class="section-rail-title">On this page</span>
            <button type="button" id="lmcp-rail-toggle" class="section-rail-toggle" aria-label="Collapse section rail" aria-expanded="true" data-tooltip="Toggle compact dot rail">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3L5 8l5 5"/></svg>
            </button>
          </div>
          <nav class="section-rail-nav" id="lmcp-section-rail-list" aria-label="Page sections"></nav>
        </div>
      </aside>
      <main id="main-content" tabindex="-1">
      <div id="global-paused-banner" role="alert" class="banner${options.paused ? ' show' : ''}">
        <span>Local MCP is paused — incoming requests from AI services are blocked while background services stay running.</span>
        <button type="button" id="btn-global-resume" class="btn success" data-tooltip="Resume accepting requests from AI services.">Resume</button>
      </div>
      <div id="global-oauth-banner" role="status" aria-live="polite" class="card banner-card banner-accent"></div>
      <div id="global-approval-banner" role="alert" class="card banner-card banner-warn"></div>
      <div id="global-diagnostics-banner" role="status" aria-live="polite" class="card banner-card banner-diagnostics"></div>
      <div id="global-update-banner" role="status" aria-live="polite" class="card banner-card banner-update"></div>
      ${options.bodyHtml}
      </main>
    </div>
    ${renderDashboardFooterHtml({ version: options.version })}
  </div>
  <dialog id="lmcp-mobile-nav-dialog" class="lmcp-section-drawer" aria-modal="true" aria-labelledby="lmcp-mobile-nav-title">
    <div class="lmcp-section-drawer-header">
      <h2 id="lmcp-mobile-nav-title" class="lmcp-section-drawer-title">On this page</h2>
      <button type="button" id="lmcp-mobile-nav-close" class="btn btn-sm" aria-label="Close section menu">Close</button>
    </div>
    <nav class="lmcp-section-drawer-list" id="lmcp-mobile-nav-list" aria-label="Page sections"></nav>
  </dialog>
  <dialog id="lmcp-approval-preview-dialog" class="lmcp-payload-dialog lmcp-diff-dialog" aria-modal="true" aria-labelledby="lmcp-diff-dialog-title">
    <div class="lmcp-diff-header">
      <div class="lmcp-diff-title-row">
        <div class="lmcp-diff-title-wrap">
          <h2 id="lmcp-diff-dialog-title" class="lmcp-diff-title">Approval Preview</h2>
          <div id="lmcp-diff-meta" class="muted mono"></div>
        </div>
        <button type="button" class="btn btn-sm lmcp-diff-close-btn" id="lmcp-diff-close-btn">Close</button>
      </div>
      <div id="lmcp-diff-mode-toggle" class="row hidden">
        <button type="button" class="btn btn-sm primary" data-diff-mode="split" aria-pressed="true">Side-by-Side</button>
        <button type="button" class="btn btn-sm" data-diff-mode="unified" aria-pressed="false">Unified</button>
      </div>
    </div>
    <div id="lmcp-diff-body" class="lmcp-diff-body" tabindex="0" role="region" aria-label="Approval preview content"></div>
    <div class="lmcp-diff-footer">
      <div id="lmcp-diff-truncated-note" class="muted hidden">Preview truncated to 64 KB for safety.</div>
      <div class="row" id="lmcp-diff-actions"></div>
    </div>
  </dialog>
  <dialog id="lmcp-assistant-dialog" class="lmcp-assistant-drawer" aria-modal="true" aria-labelledby="lmcp-assistant-title" data-idiomorph-ignore="true">
    <div class="lmcp-assistant-header">
      <div class="lmcp-assistant-title-wrap">
        <h2 id="lmcp-assistant-title" class="lmcp-assistant-title">Operator Assistant</h2>
        <span id="lmcp-assistant-provider-pill" class="pill">Checking AI…</span>
      </div>
      <div class="lmcp-assistant-header-actions">
        <button type="button" id="lmcp-assistant-reset" class="btn" data-tooltip="Clear conversation history">Reset</button>
        <button type="button" id="lmcp-assistant-close" class="btn" aria-label="Close Operator Assistant">Close</button>
      </div>
    </div>
    <div id="lmcp-assistant-messages" class="lmcp-assistant-messages" role="log" aria-live="polite" tabindex="0"></div>
    <div id="lmcp-assistant-starters" class="lmcp-assistant-starters">
      <button type="button" class="btn lmcp-assistant-chip" data-assistant-prompt="/status">System status</button>
      <button type="button" class="btn lmcp-assistant-chip" data-assistant-prompt="/doctor">Run diagnostics</button>
      <button type="button" class="btn lmcp-assistant-chip" data-assistant-prompt="How do I connect Cursor?">Connect Cursor</button>
      <button type="button" class="btn lmcp-assistant-chip" data-assistant-prompt="/version --check">Check for updates</button>
    </div>
    <div id="lmcp-assistant-progress" class="lmcp-assistant-progress hidden" role="status" aria-live="polite"></div>
    <form id="lmcp-assistant-form" class="lmcp-assistant-form">
      <textarea id="lmcp-assistant-input" class="lmcp-assistant-input" rows="2" placeholder="Ask about status, setup, repair, or type /help…" aria-label="Ask the Operator Assistant"></textarea>
      <div class="lmcp-assistant-form-footer">
        <span class="muted">Slash commands: <code>/status</code> <code>/doctor</code> <code>/setup</code> <code>/repair</code> <code>/help</code></span>
        <div class="row row-gap-8">
          <button type="button" id="lmcp-assistant-stop" class="btn hidden">Stop</button>
          <button type="submit" id="lmcp-assistant-send" class="btn primary">Send</button>
        </div>
      </div>
    </form>
  </dialog>
  ${renderCommandPaletteHtml()}
  <div id="toast" class="toast" popover="manual" role="status" aria-live="polite"></div>
  <div id="lmcp-longpress-tooltip" class="lmcp-tooltip" popover="hint" role="tooltip"></div>
  <script type="application/json" id="lmcp-shell-config">${JSON.stringify({ canRunMaintenance: options.canRunMaintenance !== false }).replace(/</g, '\\u003c')}</script>
  <script src="${getVersionedAssetUrl('/assets/dashboard-shell.bundle.js')}" data-idiomorph-ignore="true"></script>
  <script src="${getVersionedAssetUrl('/assets/uplot.bundle.js')}" data-idiomorph-ignore="true"></script>
  <script src="${getVersionedAssetUrl('/assets/service-dashboard.bundle.js')}" data-idiomorph-ignore="true"></script>
  <script src="${getVersionedAssetUrl('/assets/idiomorph.bundle.js')}"></script>
  <script src="${getVersionedAssetUrl('/assets/ufuzzy.bundle.js')}"></script>
  <script>
    (function () {
      let editorPromise = null;
      window.lmcpLoadEditor = function () {
        if (window.LmcpEditor) return Promise.resolve(window.LmcpEditor);
        if (editorPromise) return editorPromise;
        editorPromise = new Promise((resolve) => {
          const s = document.createElement('script');
          s.src = '${getVersionedAssetUrl('/assets/editor.bundle.js')}';
          s.async = true;
          s.onload = () => resolve(window.LmcpEditor || null);
          s.onerror = () => {
            editorPromise = null;
            resolve(null);
          };
          document.head.appendChild(s);
        });
        return editorPromise;
      };
      if (document.querySelector('textarea[data-lmcp-editor]')) {
        window.lmcpLoadEditor().then((ed) => {
          if (ed && typeof ed.enhanceAll === 'function') ed.enhanceAll(document);
        });
      }
    })();
  </script>
  ${getCommandPaletteClientScript()}${extraScript}
</body>
</html>`;
}
