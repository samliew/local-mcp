// @ts-check
import { renderApiDocsParts } from './dashboard-api-docs.js';
import { renderPlaygroundParts } from './dashboard-playground.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from './dashboard-shell.js';

export const GITHUB_REPO_URL = 'https://github.com/samliew/local-mcp';
const GITHUB_RELEASES_URL = `${GITHUB_REPO_URL}/releases`;
const MCP_SPEC_URL = 'https://modelcontextprotocol.io';

/**
 * @typedef {'docs' | 'api' | 'playground'} DeveloperHubTab
 */

/**
 * @typedef {Object} DeveloperHubRuntimeInfo
 * @property {string} version
 * @property {string} nodeVersion
 * @property {string} osPlatform
 * @property {string} osArch
 * @property {string} [osRelease]
 * @property {number} dashboardPort
 * @property {number | null} gatewayPort
 * @property {string[]} enabledServices
 * @property {number} totalServices
 */

/**
 * Normalizes a `?tab=` query parameter to a valid Developer Hub tab ID.
 *
 * @param {string | null | undefined} raw
 * @returns {DeveloperHubTab}
 */
export function normalizeHubTab(raw) {
  const val = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (val === 'api' || val === 'playground' || val === 'docs') return val;
  return 'docs';
}

/**
 * Builds a redacted plain-text system info block for bug reports and clipboard copy.
 *
 * @param {DeveloperHubRuntimeInfo} runtime
 * @returns {string}
 */
function formatSystemInfoText(runtime) {
  const enabledList = runtime.enabledServices.length > 0 ? runtime.enabledServices.join(', ') : 'none';
  const lines = [
    `Local MCP: v${runtime.version}`,
    `Node.js: ${runtime.nodeVersion}`,
    `OS: ${runtime.osPlatform} ${runtime.osArch}${runtime.osRelease ? ` (${runtime.osRelease})` : ''}`,
    `Dashboard Port: ${runtime.dashboardPort}`,
    `Gateway Port: ${runtime.gatewayPort ?? 'n/a'}`,
    `Enabled Services (${runtime.enabledServices.length}/${runtime.totalServices}): ${enabledList}`,
  ];
  return lines.join('\n');
}

/**
 * Builds a pre-filled GitHub New Issue URL with redacted environment details.
 *
 * @param {DeveloperHubRuntimeInfo} runtime
 * @returns {string}
 */
function buildReportBugUrl(runtime) {
  const title = '[Bug] ';
  const body = [
    '### Description',
    'Describe what happened and what you expected.',
    '',
    '### Steps to Reproduce',
    '1. ',
    '2. ',
    '',
    '### Environment (auto-filled, redacted)',
    '```text',
    formatSystemInfoText(runtime),
    '```',
  ].join('\n');
  const params = new URLSearchParams({ title, body });
  return `${GITHUB_REPO_URL}/issues/new?${params.toString()}`;
}

/**
 * Renders the unified Developer Hub page (`/hub`) combining:
 * - Documentation (`README.md` + Quick Links + Runtime & Environment + TOC)
 * - API Reference (`renderApiDocsParts()`)
 * - Tool Playground (`renderPlaygroundParts()`)
 *
 * @param {{
 *   services: import('./service-plugin.js').ServiceHealthStatus[],
 *   tools: Array<{ service: string, name: string, description: string, inputSchema: Record<string, unknown> }>,
 *   activeTab?: DeveloperHubTab,
 *   readme: import('./markdown-renderer.js').RenderedMarkdown,
 *   runtime: DeveloperHubRuntimeInfo,
 *   proxy?: { paused?: boolean },
 * }} state
 * @returns {string}
 */
export function renderDeveloperHubView(state) {
  const activeTab = normalizeHubTab(state.activeTab);
  const navItems = buildServiceNavItems(state.services, Boolean(state.proxy?.paused));
  const apiParts = renderApiDocsParts();
  const playgroundParts = renderPlaygroundParts(state.tools || []);

  const reportBugUrl = buildReportBugUrl(state.runtime);
  const systemInfoText = formatSystemInfoText(state.runtime);
  const tocHeadings = (state.readme?.headings || []).filter((h) => h.level === 2 || h.level === 3);

  const tocItemsHtml =
    tocHeadings.length > 0
      ? tocHeadings
          .map(
            (h) =>
              `<a class="hub-toc-link${h.level === 3 ? ' hub-toc-h3' : ''}" href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a>`
          )
          .join('\n              ')
      : '<p class="muted hub-toc-empty">No headings found.</p>';

  const enabledCount = state.runtime.enabledServices.length;
  const totalCount = state.runtime.totalServices;

  const bodyHtml = `
    <div class="hub-tabs" role="tablist" aria-label="Developer Hub Sections">
      <button
        type="button"
        role="tab"
        id="hub-tab-docs"
        class="hub-tab${activeTab === 'docs' ? ' active' : ''}"
        data-hub-tab="docs"
        aria-selected="${activeTab === 'docs' ? 'true' : 'false'}"
        aria-controls="hub-panel-docs"
        tabindex="${activeTab === 'docs' ? '0' : '-1'}"
      >Documentation</button>
      <button
        type="button"
        role="tab"
        id="hub-tab-api"
        class="hub-tab${activeTab === 'api' ? ' active' : ''}"
        data-hub-tab="api"
        aria-selected="${activeTab === 'api' ? 'true' : 'false'}"
        aria-controls="hub-panel-api"
        tabindex="${activeTab === 'api' ? '0' : '-1'}"
      >API Reference</button>
      <button
        type="button"
        role="tab"
        id="hub-tab-playground"
        class="hub-tab${activeTab === 'playground' ? ' active' : ''}"
        data-hub-tab="playground"
        aria-selected="${activeTab === 'playground' ? 'true' : 'false'}"
        aria-controls="hub-panel-playground"
        tabindex="${activeTab === 'playground' ? '0' : '-1'}"
      >Tool Playground</button>
    </div>

    <div
      id="hub-panel-docs"
      class="hub-panel${activeTab === 'docs' ? '' : ' hidden'}"
      role="tabpanel"
      aria-labelledby="hub-tab-docs"
    >
      <div class="hub-layout">
        <aside class="hub-sidebar" aria-label="Documentation Navigation and Info">
          <section class="panel hub-card">
            <div class="section-head">
              <h2>Quick Links</h2>
            </div>
            <div class="hub-quick-links">
              <a class="btn" href="${escapeHtml(GITHUB_REPO_URL)}" target="_blank" rel="noopener noreferrer">GitHub Repo</a>
              <a class="btn primary" href="${escapeHtml(reportBugUrl)}" target="_blank" rel="noopener noreferrer">Report Bug</a>
              <a class="btn" href="${escapeHtml(GITHUB_RELEASES_URL)}" target="_blank" rel="noopener noreferrer">Releases</a>
              <a class="btn" href="${escapeHtml(MCP_SPEC_URL)}" target="_blank" rel="noopener noreferrer">MCP Spec</a>
            </div>
          </section>

          <section class="panel hub-card hub-meta-card">
            <div class="section-head">
              <h2>Runtime &amp; Environment</h2>
              <button
                type="button"
                id="hub-copy-sysinfo"
                class="btn apidocs-copy-btn"
                data-copy-text="${escapeHtml(systemInfoText)}"
                data-tooltip="Copy redacted version, Node.js, OS, ports, and enabled services."
              >Copy System Info</button>
            </div>
            <dl class="hub-meta-list">
              <div class="hub-meta-row">
                <dt>Version</dt>
                <dd class="mono">v${escapeHtml(state.runtime.version)}</dd>
              </div>
              <div class="hub-meta-row">
                <dt>Node.js</dt>
                <dd class="mono">${escapeHtml(state.runtime.nodeVersion)}</dd>
              </div>
              <div class="hub-meta-row">
                <dt>OS / Arch</dt>
                <dd class="mono">${escapeHtml(state.runtime.osPlatform)} / ${escapeHtml(state.runtime.osArch)}</dd>
              </div>
              <div class="hub-meta-row">
                <dt>Dashboard</dt>
                <dd class="mono">:${escapeHtml(String(state.runtime.dashboardPort))}</dd>
              </div>
              <div class="hub-meta-row">
                <dt>Gateway</dt>
                <dd class="mono">${state.runtime.gatewayPort ? `:${escapeHtml(String(state.runtime.gatewayPort))}` : 'n/a'}</dd>
              </div>
              <div class="hub-meta-row">
                <dt>Services</dt>
                <dd class="mono">${enabledCount} / ${totalCount} enabled</dd>
              </div>
            </dl>
          </section>

          <section class="panel hub-card hub-toc-card">
            <div class="section-head">
              <h2>On This Page</h2>
            </div>
            <nav class="hub-toc" aria-label="On This Page">
              ${tocItemsHtml}
            </nav>
          </section>
        </aside>

        <section class="panel hub-main" aria-label="Documentation">
          <article class="markdown-body">
            ${state.readme?.html || ''}
          </article>
        </section>
      </div>
    </div>

    <div
      id="hub-panel-api"
      class="hub-panel${activeTab === 'api' ? '' : ' hidden'}"
      role="tabpanel"
      aria-labelledby="hub-tab-api"
    >
      ${apiParts.bodyHtml}
    </div>

    <div
      id="hub-panel-playground"
      class="hub-panel${activeTab === 'playground' ? '' : ' hidden'}"
      role="tabpanel"
      aria-labelledby="hub-tab-playground"
    >
      ${playgroundParts.bodyHtml}
    </div>
  `;

  const hubScriptHtml = `<script>
(() => {
  const tabs = Array.from(document.querySelectorAll('[data-hub-tab]'));
  const panels = {
    docs: document.getElementById('hub-panel-docs'),
    api: document.getElementById('hub-panel-api'),
    playground: document.getElementById('hub-panel-playground'),
  };

  function activateTab(tabId, updateHistory) {
    const next = Object.prototype.hasOwnProperty.call(panels, tabId) ? tabId : 'docs';
    for (const btn of tabs) {
      const isSelected = btn.getAttribute('data-hub-tab') === next;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      btn.setAttribute('tabindex', isSelected ? '0' : '-1');
    }
    for (const key of Object.keys(panels)) {
      const panel = panels[key];
      if (panel) panel.classList.toggle('hidden', key !== next);
    }
    if (updateHistory && window.history && typeof window.history.replaceState === 'function') {
      const hash = next === 'docs' && window.location.hash ? window.location.hash : '';
      window.history.replaceState(null, '', '/hub?tab=' + encodeURIComponent(next) + hash);
    }
  }

  for (const btn of tabs) {
    btn.addEventListener('click', () => {
      activateTab(btn.getAttribute('data-hub-tab') || 'docs', true);
    });
    btn.addEventListener('keydown', (ev) => {
      const idx = tabs.indexOf(btn);
      if (idx < 0) return;
      let nextIdx = -1;
      if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
      else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = tabs.length - 1;
      if (nextIdx >= 0) {
        ev.preventDefault();
        const nextBtn = tabs[nextIdx];
        if (nextBtn instanceof HTMLElement) {
          nextBtn.focus();
          activateTab(nextBtn.getAttribute('data-hub-tab') || 'docs', true);
        }
      }
    });
  }

  // Copy button handler for fenced code blocks inside .markdown-body
  document.addEventListener('click', async (ev) => {
    const copyBtn = ev.target instanceof Element ? ev.target.closest('[data-md-copy]') : null;
    if (!copyBtn) return;
    const block = copyBtn.closest('.md-code-block');
    const codeEl = block ? block.querySelector('pre code') : null;
    const text = codeEl ? codeEl.textContent || '' : '';
    if (!text) return;
    const copied = typeof window.lmcpCopyText === 'function' ? await window.lmcpCopyText(text) : false;
    if (copied) {
      if (typeof window.showToast === 'function') window.showToast('Code copied to clipboard', { type: 'success' });
      const origLabel = copyBtn.textContent || 'Copy';
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        if (copyBtn.textContent === 'Copied') copyBtn.textContent = origLabel;
      }, 1500);
    } else {
      if (typeof window.showToast === 'function') window.showToast('Failed to copy code', { type: 'error' });
    }
  });
})();
</script>`;

  const scriptHtml = `${hubScriptHtml}\n${apiParts.scriptHtml}\n${playgroundParts.scriptHtml}`;

  return renderDashboardShell({
    title: 'Developer Hub',
    activeId: 'hub',
    navItems,
    bodyHtml,
    scriptHtml,
    paused: state.proxy?.paused,
  });
}
