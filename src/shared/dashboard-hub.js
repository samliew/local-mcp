// @ts-check
import { renderApiDocsParts } from './dashboard-api-docs.js';
import { renderLocalTimestampAttrs } from './dashboard-datetime.js';
import { renderPlaygroundParts } from './dashboard-playground.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from './dashboard-shell.js';

export const GITHUB_REPO_URL = 'https://github.com/samliew/local-mcp';
const GITHUB_RELEASES_URL = `${GITHUB_REPO_URL}/releases`;
const MCP_SPEC_URL = 'https://modelcontextprotocol.io';

/**
 * Shifts HTML heading tags down one level (`h1`->`h2`, ..., `h5`->`h6`) outside `<pre>`/`<code>` blocks
 * so the Developer Hub page keeps a single top-level `<h1>` (`Developer Hub`).
 * Precondition: `html` must be trusted, well-formed local documentation HTML (not arbitrary user input).
 *
 * @param {string} html
 * @returns {string}
 */
export function downgradeHeadingsHtml(html) {
  return String(html || '')
    .split(/(<pre\b[\s\S]*?<\/pre>|<code\b[\s\S]*?<\/code>)/gi)
    .map((part, idx) =>
      idx % 2 === 1
        ? part
        : part.replace(
            /<(\/?)h([1-5])(\b[^>]*)>/gi,
            (_, slash, level, attrs) => `<${slash}h${Number(level) + 1}${attrs}>`
          )
    )
    .join('');
}

/**
 * @typedef {'docs' | 'api' | 'playground' | 'system'} DeveloperHubTab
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
 * @property {boolean} [portableMode]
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
  if (val === 'api' || val === 'playground' || val === 'docs' || val === 'system') return val;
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
 * - Documentation (`README.md` + Quick Links + TOC)
 * - API Reference (`renderApiDocsParts()`)
 * - Tool Playground (`renderPlaygroundParts()`)
 * - System (`Runtime & Environment`, `Software Updates`, `Release Notes Preview`, `Update Log`)
 *
 * @param {{
 *   services: import('./service-plugin.js').ServiceHealthStatus[],
 *   tools: Array<{ service: string, name: string, description: string, inputSchema: Record<string, unknown> }>,
 *   activeTab?: DeveloperHubTab,
 *   readme: import('./markdown-renderer.js').RenderedMarkdown,
 *   runtime: DeveloperHubRuntimeInfo,
 *   proxy?: { paused?: boolean },
 *   advancedMode?: boolean,
 *   settings?: { dashboardAdvancedMode?: boolean },
 *   update?: Record<string, unknown> | null,
 *   releaseNotesHtml?: string,
 *   updateLog?: { exists: boolean, lines: string[], text: string, logPath: string } | null,
 *   maintenance?: import('./maintenance-manager.js').MaintenanceStatusSnapshot | null,
 *   isSameMachine?: boolean,
 *   canRunMaintenance?: boolean,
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
      : '<p class="muted hub-toc-empty" role="status" aria-live="polite">No headings found.</p>';

  const enabledCount = state.runtime.enabledServices.length;
  const totalCount = state.runtime.totalServices;

  const upd = state.update ?? {};
  const currentVersion = typeof upd.currentVersion === 'string' ? upd.currentVersion : state.runtime.version;
  const latestVersion = typeof upd.latestVersion === 'string' ? upd.latestVersion : null;
  const updateAvailable = Boolean(upd.updateAvailable && latestVersion);
  const installMethod = typeof upd.installMethod === 'string' ? upd.installMethod : 'manual';
  const updateCheckEnabled = upd.updateCheckEnabled !== false;
  const autoUpdateEnabled = Boolean(upd.autoUpdateEnabled);
  const checkedAt = typeof upd.checkedAt === 'string' ? upd.checkedAt : null;
  const release =
    /** @type {{ releaseUrl?: string, publishedAt?: string, releaseNotesTruncated?: boolean, source?: string } | null} */ (
      upd.release && typeof upd.release === 'object' ? upd.release : null
    );
  const lastError = /** @type {{ timestamp?: string, targetVersion?: string | null, message?: string } | null} */ (
    upd.lastError && typeof upd.lastError === 'object' ? upd.lastError : null
  );
  const releaseUrl =
    typeof release?.releaseUrl === 'string' && /^https:\/\//i.test(release.releaseUrl)
      ? release.releaseUrl
      : GITHUB_RELEASES_URL;
  const releaseNotesHtml = typeof state.releaseNotesHtml === 'string' ? state.releaseNotesHtml : '';
  const updateLogText = state.updateLog?.exists && state.updateLog.text ? state.updateLog.text : '';
  const isSameMachine = state.isSameMachine !== false;
  const canRunMaintenance = state.canRunMaintenance !== undefined ? Boolean(state.canRunMaintenance) : isSameMachine;
  const maintenanceTargets = Array.isArray(state.maintenance?.targets) ? state.maintenance.targets : [];
  const maintenanceRowsHtml =
    maintenanceTargets.length > 0
      ? maintenanceTargets
          .map((t) => {
            const pillCls = t.installed ? 'pill ok' : 'pill warn';
            const pillTxt = t.installed ? 'Installed' : 'Not Installed';
            const btnDisabled = !canRunMaintenance || !t.supported;
            const tooltip = !canRunMaintenance
              ? 'Requires loopback or enabled LAN access.'
              : !t.supported
                ? 'Target unavailable in current environment.'
                : `${t.actionLabel} (${t.label})`;
            return `<div class="hub-meta-row hub-maintenance-row" data-maintenance-row="${escapeHtml(t.id)}">
              <dt>
                <div>${escapeHtml(t.label)}</div>
                <div class="muted" data-maintenance-detail="${escapeHtml(t.id)}">${escapeHtml(t.detail)}</div>
              </dt>
              <dd class="hub-maintenance-actions">
                <span class="${pillCls}" data-maintenance-pill="${escapeHtml(t.id)}">${escapeHtml(pillTxt)}</span>
                <button
                  type="button"
                  class="btn btn-sm"
                  data-maintenance-install="${escapeHtml(t.id)}"
                  data-maintenance-force="${t.installed && t.id === 'cloudflared' ? 'true' : 'false'}"
                  data-tooltip="${escapeHtml(tooltip)}"${btnDisabled ? ' disabled' : ''}
                >${escapeHtml(t.actionLabel)}</button>
              </dd>
            </div>`;
          })
          .join('\n            ')
      : '<p class="muted">Click <strong>Refresh Status</strong> to inspect sidecars and runtime dependencies.</p>';
  const checkedTs = renderLocalTimestampAttrs(checkedAt, { mode: 'datetime', emptyText: 'Never' });

  const statusPillClass = updateAvailable ? 'pill warn' : latestVersion ? 'pill ok' : 'pill';
  const statusPillLabel = updateAvailable
    ? `Update Available (v${latestVersion})`
    : latestVersion
      ? 'Up to Date'
      : 'Not Checked';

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
        data-advanced-only="true"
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
        data-advanced-only="true"
        aria-selected="${activeTab === 'playground' ? 'true' : 'false'}"
        aria-controls="hub-panel-playground"
        tabindex="${activeTab === 'playground' ? '0' : '-1'}"
      >Tool Playground</button>
      <button
        type="button"
        role="tab"
        id="hub-tab-system"
        class="hub-tab${activeTab === 'system' ? ' active' : ''}"
        data-hub-tab="system"
        aria-selected="${activeTab === 'system' ? 'true' : 'false'}"
        aria-controls="hub-panel-system"
        tabindex="${activeTab === 'system' ? '0' : '-1'}"
      >System <span id="hub-tab-system-dot" class="hub-tab-dot${updateAvailable ? '' : ' hidden'}" role="img" aria-label="Update available"></span></button>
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
            ${downgradeHeadingsHtml(state.readme?.html || '')}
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
      <div class="hub-advanced-notice" role="status">
        <span>API Reference is an Advanced Mode tab. Enable Advanced Mode to keep it visible in the tab bar.</span>
        <button type="button" class="btn btn-sm primary" data-action="enable-advanced-mode">Enable Advanced Mode</button>
      </div>
      ${apiParts.bodyHtml}
    </div>

    <div
      id="hub-panel-playground"
      class="hub-panel${activeTab === 'playground' ? '' : ' hidden'}"
      role="tabpanel"
      aria-labelledby="hub-tab-playground"
    >
      <div class="hub-advanced-notice" role="status">
        <span>Tool Playground is an Advanced Mode tab. Enable Advanced Mode to keep it visible in the tab bar.</span>
        <button type="button" class="btn btn-sm primary" data-action="enable-advanced-mode">Enable Advanced Mode</button>
      </div>
      ${playgroundParts.bodyHtml}
    </div>

    <div
      id="hub-panel-system"
      class="hub-panel${activeTab === 'system' ? '' : ' hidden'}"
      role="tabpanel"
      aria-labelledby="hub-tab-system"
    >
      <div class="hub-system-grid">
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
              <dd class="mono">v${escapeHtml(state.runtime.version)}${state.runtime.portableMode ? ' <span class="pill ok">Portable Mode</span>' : ''}</dd>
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

        <section class="panel hub-card" id="hub-updates-card">
          <div class="section-head">
            <h2>Software Updates</h2>
            <span id="hub-update-status-pill" class="${statusPillClass}">${escapeHtml(statusPillLabel)}</span>
          </div>
          <dl class="hub-meta-list">
            <div class="hub-meta-row">
              <dt>Installed</dt>
              <dd class="mono" id="hub-update-current">v${escapeHtml(currentVersion)}</dd>
            </div>
            <div class="hub-meta-row">
              <dt>Latest</dt>
              <dd class="mono" id="hub-update-latest">${latestVersion ? `v${escapeHtml(latestVersion)}` : 'Not checked'}</dd>
            </div>
            <div class="hub-meta-row">
              <dt>Install Method</dt>
              <dd class="mono" id="hub-update-method">${escapeHtml(installMethod)}</dd>
            </div>
            <div class="hub-meta-row">
              <dt>Last Checked</dt>
              <dd class="mono" id="hub-update-checked"${checkedTs.attrs ? ` ${checkedTs.attrs}` : ''}>${escapeHtml(checkedTs.text)}</dd>
            </div>
          </dl>

          <div id="hub-update-error-box" class="hub-update-error${lastError ? '' : ' hidden'}" role="alert">
            ${lastError ? `Last update failed${lastError.targetVersion ? ` (v${escapeHtml(lastError.targetVersion)})` : ''}: ${escapeHtml(lastError.message || '')}` : ''}
          </div>

          <div class="row hub-update-actions">
            <button type="button" id="btn-hub-check-updates" class="btn">Check for Updates</button>
            <button
              type="button"
              id="btn-hub-nightly-update"
              class="btn${installMethod === 'git' ? '' : ' hidden'}"${canRunMaintenance ? '' : ' data-loopback-locked="true" data-tooltip="Applying updates requires loopback or enabled LAN access."'}
            >Pull &amp; Rebuild Latest</button>
            <button
              type="button"
              id="btn-hub-apply-update"
              class="btn primary${updateAvailable ? '' : ' hidden'}"${canRunMaintenance ? '' : ' data-loopback-locked="true" data-tooltip="Applying updates requires loopback or enabled LAN access."'}
            >Update Now</button>${canRunMaintenance ? '' : `\n            <span id="hub-apply-update-lock-hint" class="lock-hint${updateAvailable ? '' : ' hidden'}" data-tooltip="Applying updates requires loopback or enabled LAN access.">Loopback only</span>`}
          </div>

          <div class="hub-update-toggles">
            <label class="toggle-row" for="toggle-update-check-enabled">
              <span>Check for updates on startup</span>
              <span class="switch">
                <input type="checkbox" role="switch" id="toggle-update-check-enabled" data-no-autosave="true"${updateCheckEnabled ? ' checked' : ''}${canRunMaintenance ? '' : ' disabled data-loopback-locked="true"'} />
                <span class="slider"></span>
              </span>
            </label>
            <label class="toggle-row" for="toggle-auto-update-enabled">
              <span>Auto-install updates (checks every 6 hours while idle and restarts automatically)</span>
              <span class="switch">
                <input type="checkbox" role="switch" id="toggle-auto-update-enabled" data-no-autosave="true"${autoUpdateEnabled ? ' checked' : ''}${canRunMaintenance ? '' : ' disabled data-loopback-locked="true"'} />
                <span class="slider"></span>
              </span>
            </label>
          </div>
        </section>
      </div>

      <section class="panel hub-card" id="hub-maintenance-card">
        <div class="section-head">
          <h2>Sidecars &amp; Dependencies</h2>
          <button type="button" id="btn-hub-refresh-maintenance" class="btn">Refresh Status</button>
        </div>
        <p class="muted mt-0">
          Install, update, or repair Local MCP sidecars (MDM, yt-dlp/ffmpeg helpers, MeshAgent, cloudflared) and runtime dependencies (npm packages, Playwright Chromium). Available on loopback and allowlisted LAN devices when LAN access is enabled.
        </p>
        <dl class="hub-meta-list" id="hub-maintenance-list">
          ${maintenanceRowsHtml}
        </dl>
        <pre id="hub-maintenance-output" class="hub-update-log mono hidden" tabindex="0" role="region" aria-label="Maintenance output"></pre>
      </section>

      <section class="panel hub-card" id="hub-release-notes-card">
        <div class="section-head">
          <h2>Release Notes Preview</h2>
          <a id="link-hub-full-notes" class="btn" href="${escapeHtml(releaseUrl)}" target="_blank" rel="noopener noreferrer">Read Full Release Notes</a>
        </div>
        <div id="hub-release-notes-body" class="markdown-body hub-release-notes-body">
          ${releaseNotesHtml ? downgradeHeadingsHtml(releaseNotesHtml) : '<p class="muted">No release notes loaded yet. Click <strong>Check for Updates</strong> to fetch the latest release details.</p>'}
        </div>
        <p id="hub-release-notes-truncated" class="muted${release?.releaseNotesTruncated ? '' : ' hidden'}">
          Release notes truncated for preview. Open GitHub for the full changelog.
        </p>
      </section>

      <section class="panel hub-card" id="hub-update-log-card">
        <div class="section-head">
          <h2>Update Log</h2>
          <button type="button" id="btn-hub-refresh-update-log" class="btn">Refresh Log</button>
        </div>
        <pre id="hub-update-log-pre" class="hub-update-log mono" tabindex="0" role="region" aria-label="Update log">${escapeHtml(updateLogText || 'No update log entries yet (~/.local-mcp/logs/update.log).')}</pre>
      </section>
    </div>
  `;

  const hubScriptHtml = `<script>
(() => {
  const canRunMaintenance = ${canRunMaintenance ? 'true' : 'false'};
  const downgradeHeadingsHtml = ${downgradeHeadingsHtml.toString()};
  const tabs = Array.from(document.querySelectorAll('[data-hub-tab]'));
  const panels = {
    docs: document.getElementById('hub-panel-docs'),
    api: document.getElementById('hub-panel-api'),
    playground: document.getElementById('hub-panel-playground'),
    system: document.getElementById('hub-panel-system'),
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
    if (next === 'system') {
      const pre = document.getElementById('hub-update-log-pre');
      if (pre) pre.scrollTop = pre.scrollHeight;
    } else if (next === 'playground' && typeof window.lmcpRefreshPlaygroundTools === 'function') {
      window.lmcpRefreshPlaygroundTools();
    }
    if (updateHistory && window.history && typeof window.history.replaceState === 'function') {
      const hash = next === 'docs' && window.location.hash ? window.location.hash : '';
      window.history.replaceState(null, '', '/hub?tab=' + encodeURIComponent(next) + hash);
    }
  }
  if (panels.system && !panels.system.classList.contains('hidden')) {
    const pre = document.getElementById('hub-update-log-pre');
    if (pre) pre.scrollTop = pre.scrollHeight;
  }

  for (const btn of tabs) {
    btn.addEventListener('click', () => {
      activateTab(btn.getAttribute('data-hub-tab') || 'docs', true);
    });
    btn.addEventListener('keydown', (ev) => {
      const isAdv = document.documentElement.dataset.advanced === 'true';
      const visibleTabs = tabs.filter((t) => isAdv || t.getAttribute('data-advanced-only') !== 'true');
      const idx = visibleTabs.indexOf(btn);
      if (idx < 0 || visibleTabs.length === 0) return;
      let nextIdx = -1;
      if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % visibleTabs.length;
      else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + visibleTabs.length) % visibleTabs.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = visibleTabs.length - 1;
      if (nextIdx >= 0) {
        ev.preventDefault();
        const nextBtn = visibleTabs[nextIdx];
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
    if (!(copyBtn instanceof HTMLElement)) return;
    if (copyBtn.dataset.mdCopying === '1') return;
    const block = copyBtn.closest('.md-code-block');
    const codeEl = block ? block.querySelector('pre code') : null;
    const text = codeEl ? codeEl.textContent || '' : '';
    if (!text) return;
    const origLabel = copyBtn.dataset.mdCopyOrigLabel || copyBtn.textContent || 'Copy';
    copyBtn.dataset.mdCopyOrigLabel = origLabel;
    copyBtn.dataset.mdCopying = '1';
    try {
      const copied =
        typeof window.lmcpCopyWithToast === 'function'
          ? await window.lmcpCopyWithToast(text, {
              successMessage: 'Code copied to clipboard',
              errorMessage: 'Failed to copy code',
            })
          : false;
      if (copied) {
        copyBtn.textContent = 'Copied';
        const prevTimer = Number(copyBtn.dataset.mdCopyTimer || 0);
        if (prevTimer) clearTimeout(prevTimer);
        const timerId = setTimeout(() => {
          copyBtn.textContent = origLabel;
          delete copyBtn.dataset.mdCopyTimer;
        }, 1500);
        copyBtn.dataset.mdCopyTimer = String(timerId);
      }
    } finally {
      delete copyBtn.dataset.mdCopying;
    }
  });

  function renderSystemUpdateUi(data) {
    if (!data || typeof data !== 'object') return;
    const pill = document.getElementById('hub-update-status-pill');
    const latestEl = document.getElementById('hub-update-latest');
    const methodEl = document.getElementById('hub-update-method');
    const checkedEl = document.getElementById('hub-update-checked');
    const applyBtn = document.getElementById('btn-hub-apply-update');
    const errBox = document.getElementById('hub-update-error-box');
    const notesBody = document.getElementById('hub-release-notes-body');
    const notesTrunc = document.getElementById('hub-release-notes-truncated');
    const fullNotesLink = document.getElementById('link-hub-full-notes');
    const tabDot = document.getElementById('hub-tab-system-dot');
    const checkCb = document.getElementById('toggle-update-check-enabled');
    const autoCb = document.getElementById('toggle-auto-update-enabled');

    const avail = Boolean(data.updateAvailable && data.latestVersion);
    if (tabDot) tabDot.classList.toggle('hidden', !avail);
    if (pill) {
      pill.className = avail ? 'pill warn' : data.latestVersion ? 'pill ok' : 'pill';
      pill.textContent = avail
        ? 'Update Available (v' + data.latestVersion + ')'
        : data.latestVersion
          ? 'Up to Date'
          : 'Not Checked';
    }
    if (latestEl) latestEl.textContent = data.latestVersion ? 'v' + data.latestVersion : 'Not checked';
    if (methodEl && data.installMethod) methodEl.textContent = String(data.installMethod);
    const nightlyEl = document.getElementById('btn-hub-nightly-update');
    if (nightlyEl && data.installMethod) nightlyEl.classList.toggle('hidden', data.installMethod !== 'git');
    if (checkedEl) {
      if (data.checkedAt) {
        checkedEl.setAttribute('data-local-ts', String(data.checkedAt));
        checkedEl.setAttribute('data-local-ts-mode', 'datetime');
        checkedEl.textContent = String(data.checkedAt);
        if (typeof window.lmcpLocalizeTimestamps === 'function') {
          window.lmcpLocalizeTimestamps(checkedEl.parentElement || document);
        }
      } else {
        checkedEl.removeAttribute('data-local-ts');
        checkedEl.removeAttribute('data-tooltip');
        checkedEl.removeAttribute('title');
        checkedEl.textContent = 'Never';
      }
    }
    if (applyBtn) applyBtn.classList.toggle('hidden', !avail);
    const applyLockHint = document.getElementById('hub-apply-update-lock-hint');
    if (applyLockHint) applyLockHint.classList.toggle('hidden', !avail);
    if (errBox) {
      if (data.lastError && data.lastError.message) {
        const ver = data.lastError.targetVersion ? ' (v' + data.lastError.targetVersion + ')' : '';
        errBox.textContent = 'Last update failed' + ver + ': ' + data.lastError.message;
        errBox.classList.remove('hidden');
      } else {
        errBox.textContent = '';
        errBox.classList.add('hidden');
      }
    }
    const rawRelUrl = data.release && typeof data.release.releaseUrl === 'string' ? data.release.releaseUrl : '';
    const relUrl = rawRelUrl.toLowerCase().startsWith('https://') ? rawRelUrl : '${escapeHtml(GITHUB_RELEASES_URL)}';
    if (fullNotesLink instanceof HTMLAnchorElement) fullNotesLink.href = relUrl;
    if (notesBody && typeof data.releaseNotesHtml === 'string') {
      if (data.releaseNotesHtml.trim()) {
        notesBody.innerHTML = downgradeHeadingsHtml(data.releaseNotesHtml);
      } else {
        notesBody.innerHTML =
          '<p class="muted">No release notes loaded yet. Click <strong>Check for Updates</strong> to fetch the latest release details.</p>';
      }
    }
    if (notesTrunc) {
      notesTrunc.classList.toggle('hidden', !(data.release && data.release.releaseNotesTruncated));
    }
    if (checkCb instanceof HTMLInputElement && typeof data.updateCheckEnabled === 'boolean') {
      checkCb.checked = data.updateCheckEnabled;
    }
    if (autoCb instanceof HTMLInputElement && typeof data.autoUpdateEnabled === 'boolean') {
      autoCb.checked = data.autoUpdateEnabled;
    }
  }

  const checkBtn = document.getElementById('btn-hub-check-updates');
  if (checkBtn) {
    checkBtn.addEventListener('click', async () => {
      const prevDisabled = checkBtn instanceof HTMLButtonElement ? checkBtn.disabled : false;
      if (checkBtn instanceof HTMLButtonElement) checkBtn.disabled = true;
      try {
        const data = await window.lmcpPostJson('/api/update/check', {});
        renderSystemUpdateUi(data);
        if (data && data.error) {
          window.showToast('Update check warning: ' + data.error, { type: 'error' });
        } else if (data && data.updateAvailable) {
          window.showToast('Update available: v' + data.latestVersion);
        } else {
          window.showToast('Local MCP is up to date');
        }
      } catch (err) {
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      } finally {
        if (checkBtn instanceof HTMLButtonElement) checkBtn.disabled = prevDisabled;
      }
    });
  }

  const nightlyBtn = document.getElementById('btn-hub-nightly-update');
  if (nightlyBtn) {
    nightlyBtn.addEventListener('click', async () => {
      if (nightlyBtn instanceof HTMLButtonElement && nightlyBtn.disabled) return;
      if (!canRunMaintenance || nightlyBtn.getAttribute('data-loopback-locked') === 'true') {
        window.showToast('Applying updates requires loopback or enabled LAN access.', { type: 'warn' });
        return;
      }
      const confirmed = typeof window.lmcpConfirm === 'function'
        ? await window.lmcpConfirm({
            title: 'Pull & Rebuild Latest Commit (Nightly)',
            message: 'Pull the latest commit from origin on the current branch, rebuild assets, and restart Local MCP? Requires a clean working tree.',
            confirmLabel: 'Pull & Rebuild',
            cancelLabel: 'Cancel',
          })
        : true;
      if (!confirmed) return;
      if (nightlyBtn instanceof HTMLButtonElement) nightlyBtn.disabled = true;
      try {
        let prevStartedAt = null;
        try {
          const stOpts = { cache: 'no-store' };
          if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            stOpts.signal = AbortSignal.timeout(4000);
          }
          const stRes = await fetch('/api/status', stOpts);
          if (stRes.ok) {
            const st = await stRes.json().catch(() => null);
            prevStartedAt = st && st.startedAt ? st.startedAt : null;
          }
        } catch {}
        const data = await window.lmcpPostJson('/api/update/nightly', {});
        window.showToast(
          (data && data.message) || 'Pulling latest commit and restarting Local MCP...',
          { type: 'success', durationMs: 8000 }
        );
        const reenable = () => {
          if (nightlyBtn instanceof HTMLButtonElement) nightlyBtn.disabled = !canRunMaintenance;
        };
        if (typeof window.lmcpPollUntilRestarted === 'function') {
          window.lmcpPollUntilRestarted({
            prevStartedAt: prevStartedAt || (data && data.startedAt ? data.startedAt : null),
            onTimeout: reenable,
          });
        } else {
          setTimeout(reenable, 15000);
        }
      } catch (err) {
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
        if (nightlyBtn instanceof HTMLButtonElement) nightlyBtn.disabled = !canRunMaintenance;
      }
    });
  }

  const applyBtn = document.getElementById('btn-hub-apply-update');
  if (applyBtn) {
    applyBtn.addEventListener('click', async () => {
      if (applyBtn instanceof HTMLButtonElement && applyBtn.disabled) return;
      if (!canRunMaintenance || applyBtn.getAttribute('data-loopback-locked') === 'true') {
        window.showToast('Applying updates requires loopback or enabled LAN access.', { type: 'warn' });
        return;
      }
      if (typeof window.lmcpApplyUpdate === 'function') {
        await window.lmcpApplyUpdate(applyBtn);
      }
    });
  }

  const refreshLogBtn = document.getElementById('btn-hub-refresh-update-log');
  if (refreshLogBtn) {
    refreshLogBtn.addEventListener('click', async () => {
      const prevDisabled = refreshLogBtn instanceof HTMLButtonElement ? refreshLogBtn.disabled : false;
      if (refreshLogBtn instanceof HTMLButtonElement) refreshLogBtn.disabled = true;
      try {
        const fetchOpts = { cache: 'no-store' };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          fetchOpts.signal = AbortSignal.timeout(8000);
        }
        const res = await fetch('/api/update/log?lines=150', fetchOpts);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const pre = document.getElementById('hub-update-log-pre');
        if (pre) {
          pre.textContent = data && data.exists && data.text ? data.text : 'No update log entries yet (~/.local-mcp/logs/update.log).';
          pre.scrollTop = pre.scrollHeight;
        }
      } catch (err) {
        window.showToast('Failed to refresh update log: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      } finally {
        if (refreshLogBtn instanceof HTMLButtonElement) refreshLogBtn.disabled = prevDisabled;
      }
    });
  }

  const toggleCheck = document.getElementById('toggle-update-check-enabled');
  if (toggleCheck instanceof HTMLInputElement) {
    toggleCheck.addEventListener('change', async () => {
      const nextVal = toggleCheck.checked;
      if (!canRunMaintenance || toggleCheck.getAttribute('data-loopback-locked') === 'true') {
        toggleCheck.checked = !nextVal;
        window.showToast('Changing update settings requires loopback or enabled LAN access.', { type: 'warn' });
        return;
      }
      toggleCheck.disabled = true;
      try {
        await window.lmcpPostJson('/api/shared/settings', { updateCheckEnabled: nextVal });
        window.showToast(nextVal ? 'Startup update checks enabled' : 'Startup update checks disabled');
      } catch (err) {
        toggleCheck.checked = !nextVal;
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      } finally {
        toggleCheck.disabled = !canRunMaintenance;
      }
    });
  }

  const toggleAuto = document.getElementById('toggle-auto-update-enabled');
  if (toggleAuto instanceof HTMLInputElement) {
    toggleAuto.addEventListener('change', async () => {
      const nextVal = toggleAuto.checked;
      if (!canRunMaintenance || toggleAuto.getAttribute('data-loopback-locked') === 'true') {
        toggleAuto.checked = !nextVal;
        window.showToast('Changing update settings requires loopback or enabled LAN access.', { type: 'warn' });
        return;
      }
      if (nextVal && typeof window.lmcpConfirm === 'function') {
        const ok = await window.lmcpConfirm({
          title: 'Enable Automatic Updates?',
          message:
            'Local MCP will check for updates every 6 hours while idle and automatically install new releases and restart the daemon.',
          confirmLabel: 'Enable Auto-Update',
        });
        if (!ok) {
          toggleAuto.checked = false;
          return;
        }
      }
      toggleAuto.disabled = true;
      try {
        await window.lmcpPostJson('/api/shared/settings', { autoUpdateEnabled: nextVal });
        window.showToast(nextVal ? 'Automatic updates enabled (every 6h while idle)' : 'Automatic updates disabled');
      } catch (err) {
        toggleAuto.checked = !nextVal;
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      } finally {
        toggleAuto.disabled = !canRunMaintenance;
      }
    });
  }

  function renderMaintenanceStatus(data) {
    if (!data || !Array.isArray(data.targets)) return;
    for (const t of data.targets) {
      const escId = CSS.escape(String(t.id));
      const pill = document.querySelector('[data-maintenance-pill="' + escId + '"]');
      if (pill) {
        pill.className = t.installed ? 'pill ok' : 'pill warn';
        pill.textContent = t.installed ? 'Installed' : 'Not Installed';
      }
      const detail = document.querySelector('[data-maintenance-detail="' + escId + '"]');
      if (detail && typeof t.detail === 'string') {
        detail.textContent = t.detail;
      }
      const btn = document.querySelector('[data-maintenance-install="' + escId + '"]');
      if (btn instanceof HTMLButtonElement) {
        btn.textContent = t.actionLabel || btn.textContent;
        btn.setAttribute('data-maintenance-force', t.installed && t.id === 'cloudflared' ? 'true' : 'false');
        btn.disabled = !canRunMaintenance || !t.supported || Boolean(data.inFlight);
      }
    }
  }

  async function refreshMaintenanceStatus() {
    const fetchOpts = { headers: { accept: 'application/json' }, cache: 'no-store' };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(8000);
    }
    const res = await fetch('/api/maintenance/status', fetchOpts);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    renderMaintenanceStatus(data);
    return data;
  }

  const refreshMaintBtn = document.getElementById('btn-hub-refresh-maintenance');
  if (refreshMaintBtn) {
    refreshMaintBtn.addEventListener('click', async () => {
      const prevDisabled = refreshMaintBtn instanceof HTMLButtonElement ? refreshMaintBtn.disabled : false;
      if (refreshMaintBtn instanceof HTMLButtonElement) refreshMaintBtn.disabled = true;
      try {
        await refreshMaintenanceStatus();
        window.showToast('Sidecar & dependency status refreshed');
      } catch (err) {
        window.showToast('Failed to refresh status: ' + (err && err.message ? err.message : String(err)), {
          type: 'error',
        });
      } finally {
        if (refreshMaintBtn instanceof HTMLButtonElement) refreshMaintBtn.disabled = prevDisabled;
      }
    });
  }

  const maintList = document.getElementById('hub-maintenance-list');
  const maintOutput = document.getElementById('hub-maintenance-output');
  if (maintList) {
    maintList.addEventListener('click', async (ev) => {
      const btn = ev.target instanceof Element ? ev.target.closest('[data-maintenance-install]') : null;
      if (!(btn instanceof HTMLButtonElement) || btn.disabled) return;
      if (!canRunMaintenance || btn.getAttribute('data-loopback-locked') === 'true') {
        window.showToast('Maintenance requires loopback or enabled LAN access.', { type: 'warn' });
        return;
      }
      const target = btn.getAttribute('data-maintenance-install') || '';
      const force = btn.getAttribute('data-maintenance-force') === 'true';
      if (!target) return;
      const origLabel = btn.textContent || 'Install';
      btn.disabled = true;
      btn.textContent = 'Running...';
      if (maintOutput) {
        maintOutput.textContent = 'Running maintenance for ' + target + '...';
        maintOutput.classList.remove('hidden');
      }
      let refreshed = false;
      try {
        const res = await window.lmcpPostJson('/api/maintenance/install', { target, force });
        if (maintOutput) {
          const text =
            (res && typeof res.output === 'string' && res.output.trim()) ||
            (res && typeof res.message === 'string' && res.message) ||
            'Completed successfully.';
          maintOutput.textContent = text;
          maintOutput.classList.remove('hidden');
          maintOutput.scrollTop = maintOutput.scrollHeight;
        }
        window.showToast((res && res.message) || 'Maintenance completed for ' + target);
        await refreshMaintenanceStatus()
          .then(() => {
            refreshed = true;
          })
          .catch(() => {});
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        if (maintOutput) {
          maintOutput.textContent = 'Error: ' + msg;
          maintOutput.classList.remove('hidden');
        }
        window.showToast('Maintenance failed: ' + msg, { type: 'error' });
      } finally {
        if (!refreshed) {
          btn.disabled = !canRunMaintenance;
          btn.textContent = origLabel;
        }
      }
    });
  }

  window.addEventListener('lmcp:update-status', (ev) => {
    if (ev && ev.detail) renderSystemUpdateUi(ev.detail);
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
    advancedMode: Boolean(state.advancedMode ?? state.settings?.dashboardAdvancedMode),
    version: state.runtime.version,
    canRunMaintenance,
  });
}
