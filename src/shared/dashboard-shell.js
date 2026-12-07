// @ts-check
/**
 * Shared HTML shell for the unified `local-mcp` loopback dashboard.
 * Renders the top-left clickable `<h1>` service-selector dropdown that navigates
 * between Shared Settings (`/`), Local Browser (`/browser`), and Local Folder (`/folder`),
 * connects `/api/events` SSE for live updates, and displays global OAuth & tool approval banners.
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
        <span class="pill" id="shell-sse-pill"><span id="shell-sse-label">Connecting…</span></span>
        ${options.topbarActionsHtml ?? ''}
      </div>
    </header>
    <main>
      <div id="global-oauth-banner" class="card" style="display:none;border-color:var(--accent);"></div>
      <div id="global-approval-banner" class="card" style="display:none;border-color:var(--amber);"></div>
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

      window.escapeHtml = function (str) {
        return String(str ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      };

      window.showToast = function (msg) {
        const el = document.getElementById('toast');
        if (!el) return;
        el.textContent = String(msg ?? '');
        el.classList.add('show');
        clearTimeout(window.__toastTimer);
        window.__toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
      };

      window.lmcpPostJson = async function (url, body) {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      };

      let pendingApprovals = [];
      let pendingOAuth = [];

      function renderGlobalOAuthBanner() {
        const box = document.getElementById('global-oauth-banner');
        if (!box) return;
        if (!Array.isArray(pendingOAuth) || pendingOAuth.length === 0) {
          box.style.display = 'none';
          box.innerHTML = '';
          return;
        }
        box.style.display = 'block';
        box.innerHTML =
          '<h2 style="color:var(--accent);">Pending OAuth 2.1 Sign-In Requests (' + pendingOAuth.length + ')</h2>' +
          pendingOAuth
            .map((p) => {
              const reqId = window.escapeHtml(p.requestId);
              const scopes = (p.requestedScopes || [])
                .map(
                  (s) =>
                    '<label class="pill" style="cursor:pointer;"><input type="checkbox" class="oauth-scope-cb" data-request-id="' +
                    reqId +
                    '" value="' +
                    window.escapeHtml(s) +
                    '" checked style="width:auto;" /> ' +
                    window.escapeHtml(s) +
                    '</label>'
                )
                .join(' ');
              return (
                '<div class="row" style="justify-content:space-between;padding:8px 0;border-top:1px solid var(--border);">' +
                '<div><strong>' +
                window.escapeHtml(p.clientName) +
                '</strong> <span class="pill info mono">' +
                window.escapeHtml(p.userCode) +
                '</span><div class="row" style="margin-top:6px;">' +
                scopes +
                '</div></div>' +
                '<div class="row">' +
                '<button type="button" class="btn primary" data-global-oauth="approve" data-request-id="' +
                reqId +
                '">Approve</button>' +
                '<button type="button" class="btn danger" data-global-oauth="deny" data-request-id="' +
                reqId +
                '">Deny</button>' +
                '</div></div>'
              );
            })
            .join('');
      }

      function renderGlobalApprovalBanner() {
        const box = document.getElementById('global-approval-banner');
        if (!box) return;
        if (!Array.isArray(pendingApprovals) || pendingApprovals.length === 0) {
          box.style.display = 'none';
          box.innerHTML = '';
          return;
        }
        box.style.display = 'block';
        box.innerHTML =
          '<h2 style="color:var(--amber);">Pending Tool Approvals (' + pendingApprovals.length + ')</h2>' +
          pendingApprovals
            .map((a) => {
              const id = window.escapeHtml(a.id);
              return (
                '<div class="row" style="justify-content:space-between;padding:8px 0;border-top:1px solid var(--border);">' +
                '<div><strong class="mono">' +
                window.escapeHtml(a.toolName) +
                '</strong> <span class="muted">' +
                window.escapeHtml(a.reason || '') +
                '</span></div>' +
                '<div class="row">' +
                '<button type="button" class="btn primary" data-global-approval="approve" data-approval-id="' +
                id +
                '">Approve</button>' +
                '<button type="button" class="btn danger" data-global-approval="deny" data-approval-id="' +
                id +
                '">Deny</button>' +
                '</div></div>'
              );
            })
            .join('');
      }

      document.addEventListener('click', async (ev) => {
        const target = ev.target instanceof Element ? ev.target.closest('[data-global-oauth],[data-global-approval]') : null;
        if (!target) return;
        const oauthAction = target.getAttribute('data-global-oauth');
        if (oauthAction) {
          const requestId = target.getAttribute('data-request-id') || '';
          const approve = oauthAction === 'approve';
          const grantedScopes = Array.from(
            document.querySelectorAll('.oauth-scope-cb[data-request-id="' + CSS.escape(requestId) + '"]:checked')
          ).map((el) => el.value);
          try {
            await window.lmcpPostJson('/api/oauth/pending/' + encodeURIComponent(requestId), {
              approve,
              grantedScopes: approve ? grantedScopes : undefined,
            });
            pendingOAuth = pendingOAuth.filter((p) => p.requestId !== requestId);
            renderGlobalOAuthBanner();
            window.showToast(approve ? 'OAuth approved' : 'OAuth denied');
          } catch (err) {
            window.showToast('Error: ' + err.message);
          }
          return;
        }
        const approvalAction = target.getAttribute('data-global-approval');
        if (approvalAction) {
          const approvalId = target.getAttribute('data-approval-id') || '';
          const approve = approvalAction === 'approve';
          try {
            await window.lmcpPostJson('/api/approvals/' + encodeURIComponent(approvalId), { approve });
            pendingApprovals = pendingApprovals.filter((a) => a.id !== approvalId);
            renderGlobalApprovalBanner();
            window.showToast(approve ? 'Tool approved' : 'Tool denied');
          } catch (err) {
            window.showToast('Error: ' + err.message);
          }
        }
      });

      function safeParse(raw) {
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      }

      function refreshGlobalBanners() {
        fetch('/api/shared/status')
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (!data) return;
            if (Array.isArray(data.pendingOAuth)) {
              pendingOAuth = data.pendingOAuth;
              renderGlobalOAuthBanner();
            }
          })
          .catch(() => {});
        fetch('/api/approvals')
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (!data) return;
            if (Array.isArray(data.pending)) {
              pendingApprovals = data.pending;
              renderGlobalApprovalBanner();
            }
          })
          .catch(() => {});
      }

      refreshGlobalBanners();

      if (typeof EventSource !== 'undefined') {
        const es = new EventSource('/api/events');
        const pill = document.getElementById('shell-sse-pill');
        const label = document.getElementById('shell-sse-label');
        es.onopen = () => {
          if (pill) pill.className = 'pill ok';
          if (label) label.textContent = 'Live';
        };
        es.onerror = () => {
          if (pill) pill.className = 'pill warn';
          if (label) label.textContent = 'Reconnecting';
        };
        es.addEventListener('state', (ev) => {
          const detail = safeParse(ev.data);
          if (!detail) return;
          if (Array.isArray(detail.pendingOAuth)) {
            pendingOAuth = detail.pendingOAuth;
            renderGlobalOAuthBanner();
          }
          window.dispatchEvent(new CustomEvent('lmcp:state', { detail }));
        });
        es.addEventListener('entry', (ev) => {
          const detail = safeParse(ev.data);
          if (detail) window.dispatchEvent(new CustomEvent('lmcp:entry', { detail }));
        });
        es.addEventListener('cleared', () => {
          window.dispatchEvent(new CustomEvent('lmcp:cleared'));
        });
        es.addEventListener('approval_requested', (ev) => {
          const item = safeParse(ev.data);
          if (!item) return;
          pendingApprovals = [item, ...pendingApprovals.filter((a) => a.id !== item.id)];
          renderGlobalApprovalBanner();
          window.showToast('Approval requested: ' + (item.toolName || 'tool'));
          window.dispatchEvent(new CustomEvent('lmcp:approval_requested', { detail: item }));
        });
        es.addEventListener('approval_resolved', (ev) => {
          const item = safeParse(ev.data);
          if (!item) return;
          pendingApprovals = pendingApprovals.filter((a) => a.id !== item.id);
          renderGlobalApprovalBanner();
          window.dispatchEvent(new CustomEvent('lmcp:approval_resolved', { detail: item }));
        });
      }
    })();
  </script>
  ${options.scriptHtml ?? ''}
</body>
</html>`;
}
