// @ts-check
/**
 * Shared HTML shell for the unified `local-mcp` loopback dashboard.
 * Renders the top-left clickable `<h1>` service-selector dropdown that navigates
 * between Shared Settings (`/`), Local Browser (`/browser`), and Local Folder (`/folder`).
 */

/**
 * Escapes HTML special characters.
 *
 * @param {string} str
 * @returns {string}
 */
export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * @typedef {Object} DashboardNavItem
 * @property {string} id - 'shared' | 'browser' | 'folder' | future service IDs.
 * @property {string} label - Display label (e.g. 'Local MCP (Shared)', 'Local Browser', 'Local Folder').
 * @property {string} href - Route path (e.g. '/', '/browser', '/folder').
 * @property {string} [badge] - Optional status pill text (e.g. 'RUNNING', 'STOPPED').
 */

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
 * }} options
 * @returns {string}
 */
export function renderDashboardShell(options) {
  const activeItem = options.navItems.find((n) => n.id === options.activeId) ?? options.navItems[0];
  const extraCss = (options.extraStylesheets ?? [])
    .map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}" />`)
    .join('\n  ');

  const menuItemsHtml = options.navItems
    .map((item) => {
      const isActive = item.id === options.activeId;
      const badgeHtml = item.badge ? `<span class="pill">${escapeHtml(item.badge)}</span>` : '';
      return `<a class="brand-menu-item${isActive ? ' active' : ''}" href="${escapeHtml(item.href)}" role="menuitem">
        <span>${escapeHtml(item.label)}</span>
        ${badgeHtml}
      </a>`;
    })
    .join('\n        ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(options.title)} — Local MCP</title>
  <link rel="stylesheet" href="/assets/common.css" />
  ${extraCss}
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="brand-switcher">
        <button
          type="button"
          id="brand-switcher-btn"
          class="brand-h1-btn"
          aria-haspopup="menu"
          aria-expanded="false"
        >
          <h1 style="margin:0;font-size:inherit;font-weight:inherit;">${escapeHtml(activeItem?.label ?? 'Local MCP')}</h1>
          <span class="chevron" aria-hidden="true">▼</span>
        </button>
        <div id="brand-switcher-menu" class="brand-menu" role="menu">
          ${menuItemsHtml}
        </div>
      </div>
      <div class="topbar-actions">
        ${options.topbarActionsHtml ?? ''}
      </div>
    </header>
    <main>
      ${options.bodyHtml}
    </main>
  </div>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>
  <script>
    (function () {
      const btn = document.getElementById('brand-switcher-btn');
      const menu = document.getElementById('brand-switcher-menu');
      if (btn && menu) {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const open = menu.classList.toggle('open');
          btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        document.addEventListener('click', () => {
          menu.classList.remove('open');
          btn.setAttribute('aria-expanded', 'false');
        });
      }
      window.showToast = function (msg) {
        const el = document.getElementById('toast');
        if (!el) return;
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(window.__toastTimer);
        window.__toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
      };
    })();
  </script>
  ${options.scriptHtml ?? ''}
</body>
</html>`;
}
