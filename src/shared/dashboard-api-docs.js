// @ts-check
import { API_DOC_CATEGORIES, API_DOCS_VERSION, API_ENDPOINTS } from './api-docs-catalog.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from './dashboard-shell.js';
import { renderTableWrapHtml } from './dashboard-icons.js';

/**
 * Renders the reusable body markup and client script for the API Reference view
 * (embedded by the Developer Hub `/hub?tab=api` and standalone wrapper).
 *
 * @returns {{ bodyHtml: string, scriptHtml: string }}
 */
export function renderApiDocsParts() {
  const categoriesJson = JSON.stringify(API_DOC_CATEGORIES).replace(/</g, '\\u003c');
  const endpointsJson = JSON.stringify(API_ENDPOINTS).replace(/</g, '\\u003c');
  const methodOrder = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  const presentMethods = Array.from(new Set(API_ENDPOINTS.map((ep) => String(ep.method || 'GET').toUpperCase()))).sort(
    (a, b) => {
      const ia = methodOrder.indexOf(a);
      const ib = methodOrder.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    }
  );
  const methodFilterButtonsHtml = [
    '<button type="button" class="btn apidocs-method-filter active" data-method="ALL" aria-pressed="true">All</button>',
    ...presentMethods.map(
      (m) =>
        `<button type="button" class="btn apidocs-method-filter" data-method="${escapeHtml(m)}" aria-pressed="false">${escapeHtml(m)}</button>`
    ),
  ].join('\n            ');

  const bodyHtml = `
    <div class="apidocs-layout">
      <aside class="panel apidocs-sidebar" aria-label="API Documentation Filters">
        <div class="section-head">
          <h2>Dashboard API</h2>
          <span class="pill mono">v${escapeHtml(API_DOCS_VERSION)}</span>
        </div>
        <p class="muted apidocs-intro">
          Loopback control &amp; telemetry endpoints served by the Local MCP dashboard. All <code>POST</code> routes enforce <code>Host</code>, <code>Origin</code>, and <code>Content-Type: application/json</code> checks.
        </p>
        <div class="apidocs-filters">
          <input
            type="search"
            id="apidocs-search"
            placeholder="Search path, summary, param..."
            aria-label="Search API endpoints"
          />
          <div class="apidocs-method-group" role="group" aria-label="Filter by HTTP method">
            ${methodFilterButtonsHtml}
          </div>
        </div>
        <nav id="apidocs-categories" class="apidocs-cat-list" aria-label="Endpoint categories"></nav>
      </aside>

      <section class="panel apidocs-main" aria-label="Endpoint Reference">
        <div class="apidocs-toolbar">
          <div class="apidocs-toolbar-left">
            <h2 id="apidocs-heading">All Endpoints</h2>
            <span id="apidocs-count" class="pill mono" aria-live="polite">${API_ENDPOINTS.length} endpoints</span>
          </div>
          <div class="apidocs-toolbar-actions">
            <button type="button" id="apidocs-expand-all" class="btn">Expand All</button>
            <button type="button" id="apidocs-collapse-all" class="btn">Collapse All</button>
            <a href="/api/docs?download=1" class="btn primary" download="local-mcp-api-docs.json">Download JSON</a>
          </div>
        </div>
        <div id="apidocs-list" class="apidocs-list"></div>
      </section>
    </div>
  `;

  const scriptHtml = `<script>
(() => {
  const categories = ${categoriesJson};
  const endpoints = ${endpointsJson};
  const searchEl = document.getElementById('apidocs-search');
  const catNavEl = document.getElementById('apidocs-categories');
  const listEl = document.getElementById('apidocs-list');
  const headingEl = document.getElementById('apidocs-heading');
  const countEl = document.getElementById('apidocs-count');
  const expandAllBtn = document.getElementById('apidocs-expand-all');
  const collapseAllBtn = document.getElementById('apidocs-collapse-all');
  const methodBtns = Array.from(document.querySelectorAll('.apidocs-method-filter'));

  let activeCategory = 'all';
  let activeMethod = 'ALL';

  function esc(str) {
    return typeof window.escapeHtml === 'function'
      ? window.escapeHtml(str)
      : String(str ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
  }

  const escAttr = esc;
  const renderTableWrapHtml = ${renderTableWrapHtml.toString()};

  function formatPayload(val) {
    if (val === null || val === undefined) return '';
    if (typeof val === 'string') return val;
    return JSON.stringify(val, null, 2);
  }

  function matchesSearchAndMethod(ep) {
    if (activeMethod !== 'ALL' && ep.method !== activeMethod) return false;
    const q = (searchEl.value || '').trim().toLowerCase();
    if (!q) return true;
    if (ep.path.toLowerCase().includes(q)) return true;
    if ((ep.summary || '').toLowerCase().includes(q)) return true;
    if ((ep.description || '').toLowerCase().includes(q)) return true;
    if ((ep.method || '').toLowerCase().includes(q)) return true;
    if (Array.isArray(ep.params)) {
      for (const p of ep.params) {
        if (String(p.name || '').toLowerCase().includes(q) || String(p.description || '').toLowerCase().includes(q)) {
          return true;
        }
      }
    }
    return false;
  }

  function buildCurl(ep) {
    const origin = window.location.origin;
    const samplePath = ep.path.replace(/:([A-Za-z0-9_]+)/g, '<$1>');
    const url = origin + samplePath;
    if (ep.method === 'GET') {
      return 'curl -sS "' + url + '"';
    }
    const method = ep.method || 'POST';
    if (method === 'DELETE' && !ep.requestExample) {
      return 'curl -sS -X DELETE -H "Content-Type: application/json" -H "Origin: ' + origin + '" "' + url + '"';
    }
    const body = JSON.stringify(ep.requestExample && typeof ep.requestExample === 'object' ? ep.requestExample : {});
    const safeBody = body.replace(/'/g, "'\\\\''");
    return (
      'curl -sS -X ' +
      method +
      ' -H "Content-Type: application/json" -H "Origin: ' +
      origin +
      '" -d \\'' +
      safeBody +
      '\\' "' +
      url +
      '"'
    );
  }

  async function copyToClipboard(text, label) {
    if (typeof window.lmcpCopyWithToast === 'function') {
      await window.lmcpCopyWithToast(text, {
        successMessage: label + ' copied',
        errorMessage: 'Failed to copy to clipboard',
      });
    }
  }

  function renderCategories(baseMatches) {
    const counts = new Map();
    for (const ep of baseMatches) {
      counts.set(ep.category, (counts.get(ep.category) || 0) + 1);
    }

    catNavEl.innerHTML = '';

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'apidocs-cat-btn' + (activeCategory === 'all' ? ' active' : '');
    allBtn.setAttribute('aria-pressed', String(activeCategory === 'all'));
    allBtn.innerHTML = '<span>All Categories</span><span class="pill mono">' + baseMatches.length + '</span>';
    allBtn.addEventListener('click', () => {
      activeCategory = 'all';
      render();
    });
    catNavEl.appendChild(allBtn);

    for (const cat of categories) {
      const count = counts.get(cat.id) || 0;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'apidocs-cat-btn' + (activeCategory === cat.id ? ' active' : '');
      btn.setAttribute('aria-pressed', String(activeCategory === cat.id));
      btn.innerHTML = '<span>' + esc(cat.title) + '</span><span class="pill mono">' + count + '</span>';
      btn.addEventListener('click', () => {
        activeCategory = cat.id;
        render();
      });
      catNavEl.appendChild(btn);
    }
  }

  function statusPillClass(code) {
    if (code >= 200 && code < 300) return 'ok';
    if (code >= 300 && code < 400) return 'info';
    if (code >= 400 && code < 500) return 'warn';
    return 'err';
  }

  function renderEndpointRow(ep, subHeadingTag) {
    const details = document.createElement('details');
    details.className = 'apidocs-item';
    details.dataset.endpointId = ep.id;

    const methodClass =
      ep.method === 'POST'
        ? 'method-post'
        : ep.method === 'DELETE'
          ? 'method-delete'
          : ep.method === 'PUT'
            ? 'method-put'
            : ep.method === 'PATCH'
              ? 'method-patch'
              : 'method-get';
    const summary = document.createElement('summary');
    summary.className = 'apidocs-summary';
    summary.innerHTML =
      '<span class="apidocs-method ' + methodClass + '">' + esc(ep.method) + '</span>' +
      '<code class="apidocs-path mono">' + esc(ep.path) + '</code>' +
      '<span class="apidocs-summary-text muted">' + esc(ep.summary) + '</span>';
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'apidocs-body';

    const descRow = document.createElement('div');
    descRow.className = 'apidocs-desc-row';
    const descP = document.createElement('p');
    descP.className = 'apidocs-desc';
    descP.textContent = ep.description || '';
    const curlBtn = document.createElement('button');
    curlBtn.type = 'button';
    curlBtn.className = 'btn apidocs-copy-btn';
    curlBtn.textContent = 'Copy curl';
    curlBtn.addEventListener('click', () => void copyToClipboard(buildCurl(ep), 'curl command'));
    descRow.appendChild(descP);
    descRow.appendChild(curlBtn);
    body.appendChild(descRow);

    if (Array.isArray(ep.statusCodes) && ep.statusCodes.length > 0) {
      const statusWrap = document.createElement('div');
      statusWrap.className = 'apidocs-statuses';
      for (const st of ep.statusCodes) {
        const span = document.createElement('span');
        span.className = 'pill ' + statusPillClass(st.code);
        span.innerHTML = '<strong class="mono">' + esc(String(st.code)) + '</strong> ' + esc(st.description);
        statusWrap.appendChild(span);
      }
      body.appendChild(statusWrap);
    }

    if (Array.isArray(ep.params) && ep.params.length > 0) {
      const paramsSection = document.createElement('div');
      paramsSection.className = 'apidocs-params';
      const paramTableHtml =
        '<table class="apidocs-param-table" aria-label="API parameters">' +
        '<thead><tr><th scope="col">Name</th><th scope="col">In</th><th scope="col">Type</th><th scope="col">Required</th><th scope="col">Description</th></tr></thead>' +
        '<tbody>' +
        ep.params
          .map(
            (p) =>
              '<tr>' +
              '<td class="mono">' + esc(p.name) + '</td>' +
              '<td><span class="pill">' + esc(p.in) + '</span></td>' +
              '<td class="mono">' + esc(p.type) + '</td>' +
              '<td>' + (p.required ? '<span class="pill warn">Required</span>' : '<span class="muted">Optional</span>') + '</td>' +
              '<td>' + esc(p.description) + '</td>' +
              '</tr>'
          )
          .join('') +
        '</tbody></table>';
      paramsSection.innerHTML =
        '<' + subHeadingTag + '>Parameters</' + subHeadingTag + '>' +
        renderTableWrapHtml({ label: 'Parameters', tableHtml: paramTableHtml });
      body.appendChild(paramsSection);
    }

    const payloadGrid = document.createElement('div');
    payloadGrid.className = 'apidocs-payload-grid';

    if (ep.requestExample !== null && ep.requestExample !== undefined) {
      const reqCard = document.createElement('div');
      reqCard.className = 'apidocs-payload-card';
      const reqText = formatPayload(ep.requestExample);
      const reqHead = document.createElement('div');
      reqHead.className = 'apidocs-payload-head';
      const reqTitle = document.createElement(subHeadingTag);
      reqTitle.textContent = 'Request Payload';
      const reqCopy = document.createElement('button');
      reqCopy.type = 'button';
      reqCopy.className = 'btn apidocs-copy-btn';
      reqCopy.textContent = 'Copy JSON';
      reqCopy.addEventListener('click', () => void copyToClipboard(reqText, 'Request JSON'));
      reqHead.appendChild(reqTitle);
      reqHead.appendChild(reqCopy);
      const reqPre = document.createElement('pre');
      reqPre.className = 'snippet apidocs-pre';
      reqPre.textContent = reqText;
      reqCard.appendChild(reqHead);
      reqCard.appendChild(reqPre);
      payloadGrid.appendChild(reqCard);
    }

    const resCard = document.createElement('div');
    resCard.className = 'apidocs-payload-card';
    const resText = formatPayload(ep.responseExample);
    const resHead = document.createElement('div');
    resHead.className = 'apidocs-payload-head';
    const resTitle = document.createElement(subHeadingTag);
    resTitle.textContent = 'Response Example';
    const resCopy = document.createElement('button');
    resCopy.type = 'button';
    resCopy.className = 'btn apidocs-copy-btn';
    resCopy.textContent = typeof ep.responseExample === 'string' ? 'Copy Example' : 'Copy JSON';
    resCopy.addEventListener('click', () => void copyToClipboard(resText, 'Response example'));
    resHead.appendChild(resTitle);
    resHead.appendChild(resCopy);
    const resPre = document.createElement('pre');
    resPre.className = 'snippet apidocs-pre';
    resPre.textContent = resText;
    resCard.appendChild(resHead);
    resCard.appendChild(resPre);
    payloadGrid.appendChild(resCard);

    body.appendChild(payloadGrid);
    details.appendChild(body);
    return details;
  }

  function render() {
    const baseMatches = endpoints.filter(matchesSearchAndMethod);
    renderCategories(baseMatches);

    const visible = activeCategory === 'all'
      ? baseMatches
      : baseMatches.filter((ep) => ep.category === activeCategory);

    const activeCatObj = categories.find((c) => c.id === activeCategory);
    headingEl.textContent = activeCatObj ? activeCatObj.title : 'All Endpoints';
    countEl.textContent = visible.length + (visible.length === 1 ? ' endpoint' : ' endpoints');

    listEl.innerHTML = '';
    if (visible.length === 0) {
      listEl.innerHTML = '<p class="muted apidocs-empty" role="status" aria-live="polite">No endpoints match the current filter.</p>';
      return;
    }

    const byCat = new Map();
    for (const ep of visible) {
      if (!byCat.has(ep.category)) byCat.set(ep.category, []);
      byCat.get(ep.category).push(ep);
    }

    const subHeadingTag = activeCategory === 'all' ? 'h4' : 'h3';
    for (const cat of categories) {
      const group = byCat.get(cat.id);
      if (!group || group.length === 0) continue;
      const section = document.createElement('div');
      section.className = 'apidocs-group';
      if (activeCategory === 'all') {
        const groupHead = document.createElement('div');
        groupHead.className = 'apidocs-group-head';
        groupHead.innerHTML =
          '<h3>' + esc(cat.title) + '</h3>' +
          '<p class="muted">' + esc(cat.description) + '</p>';
        section.appendChild(groupHead);
      } else if (cat.description) {
        const desc = document.createElement('p');
        desc.className = 'muted apidocs-cat-desc';
        desc.textContent = cat.description;
        section.appendChild(desc);
      }
      for (const ep of group) {
        section.appendChild(renderEndpointRow(ep, subHeadingTag));
      }
      listEl.appendChild(section);
    }
  }

  for (const btn of methodBtns) {
    btn.addEventListener('click', () => {
      activeMethod = btn.dataset.method || 'ALL';
      for (const b of methodBtns) {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-pressed', String(b === btn));
      }
      render();
    });
  }

  let searchDebounceTimer = null;
  searchEl.addEventListener('input', () => {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(render, 120);
  });

  expandAllBtn.addEventListener('click', () => {
    listEl.querySelectorAll('details.apidocs-item').forEach((d) => {
      d.open = true;
    });
  });

  collapseAllBtn.addEventListener('click', () => {
    listEl.querySelectorAll('details.apidocs-item').forEach((d) => {
      d.open = false;
    });
  });

  render();
})();
</script>`;

  return { bodyHtml, scriptHtml };
}

/**
 * Renders the standalone Dashboard API Documentation page (backward-compatible wrapper).
 *
 * @param {{
 *   services: import('./service-plugin.js').ServiceHealthStatus[],
 *   proxy?: { paused?: boolean },
 *   advancedMode?: boolean,
 *   settings?: { dashboardAdvancedMode?: boolean },
 * }} state
 * @returns {string}
 */
export function renderApiDocsView(state) {
  const { bodyHtml, scriptHtml } = renderApiDocsParts();
  return renderDashboardShell({
    title: 'API Docs',
    activeId: 'hub',
    navItems: buildServiceNavItems(state.services, Boolean(state.proxy?.paused)),
    bodyHtml,
    scriptHtml,
    paused: state.proxy?.paused,
    advancedMode: Boolean(state.advancedMode ?? state.settings?.dashboardAdvancedMode),
  });
}
