// @ts-check
import { escapeHtml } from './audit-formatter.js';
import { ICONS } from './dashboard-icons.js';
import { COPY_ICON_SVG, renderDashboardShell } from './dashboard-shell.js';
import {
  renderAuditSection,
  renderReopenSetupButton,
  renderScreenshotGalleryClientScript,
  renderScreenshotGallerySectionHtml,
  renderSecurityPostureCardHtml,
  renderServiceStatusCardHtml,
  renderSetupSection,
  renderTaskAgentSectionHtml,
  renderToolTogglesHtml,
  sectionOpenAttr,
  TASK_AGENT_FALLBACK_CLIENT_JS,
} from './service-dashboard-helpers.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from './tool-descriptions.js';

/**
 * Renders the self-contained loopback-only operator dashboard HTML (zero build step).
 *
 * @param {import('./dashboard-shell.js').DashboardNavItem[]} [navItems]
 * @param {{
 *   paused?: boolean,
 *   hasIssue?: boolean,
 *   setupDismissed?: boolean,
 *   collapsedSections?: Record<string, boolean>,
 *   readOnly?: boolean,
 *   globalReadOnly?: boolean,
 *   approvalEnabled?: boolean,
 *   blockInternalUrls?: boolean,
 *   serviceStatus?: string,
 *   serviceEnabled?: boolean,
 *   settings?: {
 *     readOnlyMode?: boolean,
 *     approvalEnabled?: boolean,
 *     blockInternalUrls?: boolean,
 *     dashboardSetupDismissed?: boolean,
 *     dashboardSetupDismissedPages?: Record<string, boolean>,
 *     dashboardCollapsedSections?: Record<string, boolean>,
 *     services?: { browser?: { readOnly?: boolean } },
 *   },
 * }} [opts]
 * @returns {string}
 */
export function renderDashboardHtml(navItems, opts = {}) {
  const resolvedNavItems =
    Array.isArray(navItems) && navItems.length > 0
      ? navItems
      : [
          { id: 'shared', label: 'Local MCP Dashboard', href: '/' },
          { id: 'browser', label: 'Local Browser', href: '/browser' },
          { id: 'folder', label: 'Local Folder', href: '/folder' },
        ];

  const browserToolDescriptions = Object.fromEntries(
    Object.entries(TOOL_LAYMAN_DESCRIPTIONS).filter(([name]) => name.startsWith('browser_'))
  );

  const s = opts.settings || {};
  const dismissedPages = s.dashboardSetupDismissedPages;
  const setupDismissed =
    opts.setupDismissed !== undefined
      ? Boolean(opts.setupDismissed)
      : dismissedPages &&
          typeof dismissedPages === 'object' &&
          Object.prototype.hasOwnProperty.call(dismissedPages, 'browser')
        ? Boolean(dismissedPages.browser)
        : Boolean(s.dashboardSetupDismissed);
  const collapsedSections = opts.collapsedSections ?? s.dashboardCollapsedSections;
  const globalReadOnly = opts.globalReadOnly !== undefined ? Boolean(opts.globalReadOnly) : Boolean(s.readOnlyMode);
  const serviceReadOnly = opts.readOnly !== undefined ? Boolean(opts.readOnly) : Boolean(s.services?.browser?.readOnly);
  const effectiveReadOnly = serviceReadOnly || globalReadOnly;
  const approvalEnabled =
    opts.approvalEnabled !== undefined ? Boolean(opts.approvalEnabled) : Boolean(s.approvalEnabled);
  const blockInternalUrls =
    opts.blockInternalUrls !== undefined ? Boolean(opts.blockInternalUrls) : s.blockInternalUrls !== false;
  const hasSsrPosture =
    opts.readOnly !== undefined ||
    opts.globalReadOnly !== undefined ||
    opts.approvalEnabled !== undefined ||
    opts.settings !== undefined;
  const postureLabel = !hasSsrPosture
    ? '—'
    : effectiveReadOnly
      ? 'READ-ONLY'
      : approvalEnabled
        ? 'PROTECTED'
        : 'STANDARD';
  const postureClass = !hasSsrPosture
    ? ''
    : effectiveReadOnly
      ? 'status-warn'
      : approvalEnabled
        ? 'status-ok'
        : 'status-info';
  const serviceEnabled = opts.serviceEnabled !== undefined ? Boolean(opts.serviceEnabled) : true;
  const serviceStatus = opts.paused
    ? 'STOPPED'
    : !serviceEnabled
      ? 'DISABLED'
      : opts.serviceStatus
        ? String(opts.serviceStatus).toUpperCase()
        : '—';
  const serviceStatusClass =
    serviceStatus === 'STOPPED' || serviceStatus === 'ERROR'
      ? 'status-err'
      : serviceStatus === 'DISABLED'
        ? ''
        : serviceStatus === 'RUNNING'
          ? 'status-ok'
          : serviceStatus === '—'
            ? ''
            : 'status-warn';

  const topbarActionsHtml = renderReopenSetupButton(setupDismissed, 'browser');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'browser',
      subtitle:
        'Connect your browser, review security settings, and link your AI services via <span class="mono">/mcp</span>.',
      setupDismissed,
      steps: [],
      stepsListId: 'setup-steps-list',
      progressTotal: 3,
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-overview"${sectionOpenAttr(collapsedSections, 'sec-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            ${renderSecurityPostureCardHtml({
              readOnly: effectiveReadOnly,
              serviceReadOnly,
              globalReadOnly,
              statusLabel: postureLabel,
              statusClass: postureClass,
              detailText: `Block Internal URLs: ${blockInternalUrls ? 'ON' : 'OFF'} • Approvals: ${approvalEnabled ? 'ON' : 'OFF'}`,
              metricId: 'browser-sec-posture',
              detailId: 'browser-sec-meta',
              toggleBtnId: 'btn-readonly',
              toggleTooltip:
                'Toggle Read-Only mode for Local Browser (blocks clicks, typing, uploads, and page scripts).',
            })}
            ${renderServiceStatusCardHtml({
              serviceId: 'browser',
              serviceLabel: 'Local Browser',
              statusLabel: serviceStatus,
              statusClass: serviceStatusClass,
              running: serviceStatus === 'RUNNING',
              enabled: serviceEnabled,
              hasIssue: Boolean(opts.hasIssue),
              metricId: 'browser-svc-status',
              toggleBtnId: 'btn-browser-toggle',
              reloadBtnId: 'btn-browser-quick-restart',
              restartBtnId: 'btn-browser-full-restart',
              repairBtnId: 'btn-browser-self-repair',
              reloadTooltip: 'Reload Local Browser handler without restarting the daemon.',
              restartTooltip: 'Fully stop and restart the Local Browser process.',
              repairTooltip: 'Run diagnostics and auto-repair for Local Browser and Playwright.',
            })}
            <div class="card overview-card">
              <h2>Browser Engine</h2>
              <div class="metric" id="pw-status">—</div>
              <div class="meta" id="pw-meta">127.0.0.1:—</div>
              <div class="field-desc mt-6" id="pw-mode-note">Uses the Bridge extension when installed, or opens a managed browser window otherwise.</div>
              <div class="controls">
                <a class="btn" id="btn-install-bridge" href="https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm" target="_blank" rel="noopener noreferrer" aria-label="Install Bridge Extension" data-tooltip="Install the Chrome/Edge Bridge extension to reuse your existing browser logins.">${ICONS.externalLink}<span class="btn-label-hide-sm">Install Bridge Extension</span></a>
                <button type="button" id="btn-restart-pw" class="btn" aria-label="Restart Browser" data-tooltip="Restart the browser engine.">${ICONS.refreshCcw}<span class="btn-label-hide-sm">Restart Browser</span></button>
                <button type="button" id="btn-pw-launch-cdp" class="btn" aria-label="Launch Chrome (CDP)" data-tooltip="Launch local Chrome/Edge detached with --remote-debugging-port=9222 and a dedicated Chrome 136+ profile.">${ICONS.play}<span class="btn-label-hide-sm">Launch Chrome (CDP)</span></button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Extra Tools</h2>
              <div id="synthetic-tools-list" class="synthetic-tools-list"></div>
            </div>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-telemetry" class="card section">
      <details class="sec-details" data-section-id="sec-telemetry"${sectionOpenAttr(collapsedSections, 'sec-telemetry')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Telemetry</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0 stat-grid-compact">
            <div>
              <div class="meta">Total Requests</div>
              <div class="metric" id="tel-total-requests">0</div>
              <div class="meta" id="tel-outcomes">Allowed: 0 • Err: 0 • Blk: 0 • 429: 0</div>
            </div>
            <div>
              <div class="meta">Response Time (Median / p95)</div>
              <div class="metric" id="tel-latency">—</div>
              <div class="meta" id="tel-stability">Cancelled: 0 • Restarts: 0</div>
            </div>
            <div>
              <div class="meta">MCP Sessions</div>
              <div class="metric" id="tel-mcp-sessions">0 active</div>
              <div class="meta" id="tel-mcp-sessions-detail">Auto-recovered: 0</div>
            </div>
            <div>
              <div class="meta">Total Bandwidth Saved</div>
              <div class="metric" id="tel-saved">0 KB</div>
              <div class="meta" id="tel-saved-detail">HTTP: 0 KB (0%) • Shots: 0 (0 KB)</div>
            </div>
            <div>
              <div class="meta">Task Agent Runs</div>
              <div class="metric" id="tel-agent">0 runs</div>
              <div class="meta" id="tel-agent-detail">Fast: 0 • Recipe: 0 • LLM: 0 • Vis: 0 • H/O: 0</div>
            </div>
            <div>
              <div class="meta">Most Used Tools</div>
              <div id="tel-tools" class="tool-chips"><span class="meta">No tool calls yet</span></div>
            </div>
          </div>
        </div>
      </details>
    </div>

    ${renderScreenshotGallerySectionHtml({
      serviceId: 'browser',
      sectionId: 'sec-screenshots',
      emptyText:
        'No screenshots captured yet. When an AI calls browser_take_screenshot, optimized previews appear here.',
      prefixIds: false,
      includeDataScript: false,
      collapsedMap: collapsedSections,
    })}

    <div id="sec-security" class="card section">
      <details class="sec-details" data-section-id="sec-security"${sectionOpenAttr(collapsedSections, 'sec-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="subpanel">
            <div class="subpanel-title">Access &amp; Network Safety</div>
            <div class="settings-grid">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-readonly">
                      <span class="toggle-title">Read-Only Mode</span>
                      <span class="switch"><input id="set-readonly" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Blocks clicks, typing, uploads, and page scripts.</div>
                  </div>
                  <div class="toggle-field danger-state">
                    <label class="toggle-row" for="set-ssrf">
                      <span class="toggle-title">Block Internal Network URLs</span>
                      <span class="switch"><input id="set-ssrf" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Blocks opening localhost, private network addresses, Tailscale links, and local files.</div>
                  </div>
                  <div class="toggle-field danger-state">
                    <label class="toggle-row" for="set-approval">
                      <span class="toggle-title">Require Approval for High-Risk Actions</span>
                      <span class="switch"><input id="set-approval" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Pauses high-risk actions until you approve or deny them in this dashboard.</div>
                  </div>
                  <div class="toggle-field danger-state">
                    <label class="toggle-row" for="set-browser-openapi">
                      <span class="toggle-title">Enable OpenAPI / REST Actions</span>
                      <span class="switch"><input id="set-browser-openapi" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Lets approved apps call tools over standard HTTP endpoints.</div>
                    <div id="browser-openapi-url-row" class="mt-6 row-inline" hidden>
                      <span class="muted">Schema URL:</span>
                      <code id="browser-openapi-url-masked" class="mono"></code>
                      <button type="button" id="btn-copy-browser-openapi" class="btn btn-icon" data-copy-text="" title="Copy OpenAPI Schema URL" aria-label="Copy OpenAPI Schema URL">${COPY_ICON_SVG}</button>
                    </div>
                  </div>
                </div>
              </div>
              <div class="field">
                <label for="set-blocked">Blocked Domains (comma-separated, supports *.example.com)</label>
                <input id="set-blocked" type="text" placeholder="*.bank.com, 1password.com" />
                <label for="set-allowed" class="mt-6">Allowed Domains Allowlist (blank = allow all non-blocked)</label>
                <input id="set-allowed" type="text" placeholder="example.com, *.github.com" />
                <label for="set-approval-tools" class="mt-6">High-Risk Tools Requiring Approval (comma-separated)</label>
                <input id="set-approval-tools" type="text" placeholder="browser_evaluate, browser_file_upload" />
              </div>
            </div>
          </div>

          <div class="subpanel">
            <div class="subpanel-title">Screenshots &amp; Sessions</div>
            <div class="settings-grid">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-shot-opt">
                      <span class="toggle-title">Compress Screenshots</span>
                      <span class="switch"><input id="set-shot-opt" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Resizes and compresses screenshots to reduce bandwidth and speed up responses.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-session-rec">
                      <span class="toggle-title">Auto-Recover Expired Sessions</span>
                      <span class="switch"><input id="set-session-rec" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Automatically reconnects and retries if a session with an AI service expires.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-autorestart">
                      <span class="toggle-title">Auto-Restart Browser Engine</span>
                      <span class="switch"><input id="set-autorestart" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Automatically restarts the browser engine if it crashes.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="grid-3col">
                  <div>
                    <label for="set-shot-fmt">Img Format</label>
                    <select id="set-shot-fmt"><option value="jpeg">JPEG</option><option value="webp">WebP</option><option value="png">PNG</option></select>
                  </div>
                  <div>
                    <label for="set-shot-width">Max Width</label>
                    <input id="set-shot-width" type="number" min="320" max="4096" />
                  </div>
                  <div>
                    <label for="set-shot-qual">Quality</label>
                    <input id="set-shot-qual" type="number" min="20" max="100" />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="subpanel">
            <div class="subpanel-title">Playwright Browser Options (auto-restarts Playwright MCP when changed)</div>
            <div class="settings-grid">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-pw-ignore-roots">
                      <span class="toggle-title">Ignore Client Roots (--ignore-roots)</span>
                      <span class="switch"><input id="set-pw-ignore-roots" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Prevents @playwright/mcp from stalling 60s waiting on unanswered roots/list requests from cloud clients.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-pw-block-sw">
                      <span class="toggle-title">Block Service Workers</span>
                      <span class="switch"><input id="set-pw-block-sw" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Passes <code>--block-service-workers</code> to prevent page service workers from caching or intercepting network requests.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-pw-background">
                      <span class="toggle-title">Background Tabs (--background)</span>
                      <span class="switch"><input id="set-pw-background" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">In extension mode, keeps controlled tabs from activating or stealing window focus.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-pw-no-tab-group">
                      <span class="toggle-title">Disable Tab Grouping (--no-tab-group)</span>
                      <span class="switch"><input id="set-pw-no-tab-group" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">In extension mode, prevents Chrome from grouping controlled tabs into a named tab group.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="grid-3col">
                  <div>
                    <label for="set-pw-nav-ms">Nav Timeout (ms)</label>
                    <input id="set-pw-nav-ms" type="number" min="3000" max="180000" data-save-on-change-only="true" />
                  </div>
                  <div>
                    <label for="set-pw-act-ms">Action (ms)</label>
                    <input id="set-pw-act-ms" type="number" min="1000" max="60000" data-save-on-change-only="true" />
                  </div>
                  <div>
                    <label for="set-pw-settle-ms">Settle (ms)</label>
                    <input id="set-pw-settle-ms" type="number" min="0" max="10000" data-save-on-change-only="true" />
                  </div>
                </div>
                <div class="grid-2col-sm">
                  <div>
                    <label for="set-pw-viewport">Viewport Size (WxH)</label>
                    <input id="set-pw-viewport" type="text" data-save-on-change-only="true" placeholder="1280x800" />
                  </div>
                  <div>
                    <label for="set-pw-console">Console Level</label>
                    <select id="set-pw-console">
                      <option value="error">error</option>
                      <option value="warning">warning</option>
                      <option value="info">info</option>
                      <option value="debug">debug</option>
                    </select>
                  </div>
                </div>
              </div>
              <div class="field">
                <label for="set-pw-caps">Capabilities (comma-separated: vision, pdf, devtools)</label>
                <input id="set-pw-caps" type="text" data-save-on-change-only="true" placeholder="vision,pdf" />
                <label for="set-pw-redact" class="mt-6">Redact URL Params (comma-separated)</label>
                <input id="set-pw-redact" type="text" data-save-on-change-only="true" placeholder="access_token,code,token,key,secret" />
                <label for="set-pw-ext-token" class="label-between mt-6">
                  <span>Extension Token</span>
                  <span id="pw-ext-token-status" class="mono muted nowrap">NOT SET</span>
                </label>
                <div class="row-inline">
                  <input id="set-pw-ext-token" type="password" autocomplete="off" data-no-autosave="true" placeholder="Paste PLAYWRIGHT_MCP_EXTENSION_TOKEN" class="flex-1" />
                  <button type="button" class="btn" id="btn-clear-pw-ext-token" hidden data-tooltip="Clear saved Playwright extension token">Clear</button>
                </div>
                <div class="field-desc">In extension mode, bypasses the browser extension "Allow" approval prompt.</div>
              </div>
            </div>
            <details class="sec-details mt-10" data-section-id="sec-browser-engine-controls">
              <summary class="section-summary">
                <span class="summary-left"><span class="chevron">▾</span>Engine, Profile &amp; Session Controls</span>
              </summary>
              <div class="sec-body">
                <div class="controls mt-8">
                  <select id="pw-engine-select" aria-label="Browser Engine" class="min-w-110">
                    <option value="chrome">Chrome</option>
                    <option value="chromium">Chromium</option>
                    <option value="msedge">Edge</option>
                    <option value="firefox">Firefox</option>
                    <option value="webkit">WebKit</option>
                  </select>
                  <select id="pw-profile-select" aria-label="Browser Profile" class="min-w-110">
                    <option value="default">default</option>
                  </select>
                  <input id="pw-profile-new-name" type="text" placeholder="new-profile" maxlength="48" class="w-120" aria-label="New browser profile name" />
                  <button type="button" id="btn-pw-profile-create" class="btn" aria-label="Create browser profile" data-tooltip="Create a new named browser profile for the selected engine.">+ Profile</button>
                  <button type="button" id="btn-pw-profile-delete" class="btn danger" disabled aria-label="Delete browser profile" data-tooltip="Delete the selected non-default browser profile.">Delete</button>
                  <select id="pw-mode-select" aria-label="Browser Mode">
                    <option value="extension">Extension</option>
                    <option value="profile">Managed Profile</option>
                    <option value="isolated">Isolated</option>
                    <option value="cdp">CDP Attach</option>
                  </select>
                  <select id="pw-stealth-select" aria-label="Stealth Preset">
                    <option value="standard">Standard</option>
                    <option value="reduced-fingerprint">Reduced Fingerprint</option>
                  </select>
                </div>
                <div class="controls mt-6">
                  <select id="pw-storage-state-select" aria-label="Saved Session State" class="min-w-160">
                    <option value="">Session State: None</option>
                  </select>
                  <input id="pw-storage-state-file" type="file" accept=".json,application/json" aria-label="Upload Playwright storageState JSON file" hidden />
                  <button type="button" id="btn-pw-storage-state-import" class="btn" aria-label="Import saved session state" data-tooltip="Import a Playwright storageState JSON file (saved with 0600 permissions, loopback only).">Import State</button>
                  <button type="button" id="btn-pw-storage-state-export" class="btn" disabled aria-label="Export saved session state" data-tooltip="Export the selected storageState JSON file (loopback only).">Export</button>
                  <button type="button" id="btn-pw-storage-state-delete" class="btn danger" disabled aria-label="Delete saved session state" data-tooltip="Delete the selected saved storageState file.">Delete</button>
                </div>
                <div id="pw-cdp-row" class="controls" hidden>
                  <input id="pw-cdp-endpoint" type="text" placeholder="http://127.0.0.1:9222" aria-label="CDP Endpoint URL" data-no-autosave="true" />
                  <button type="button" id="btn-pw-cdp-save" class="btn" aria-label="Save CDP endpoint">Save CDP</button>
                  <label class="toggle-row inline-label-row" for="pw-allow-remote-cdp">
                    <span class="toggle-title">Allow remote CDP</span>
                    <span class="switch"><input id="pw-allow-remote-cdp" type="checkbox" role="switch" data-no-autosave="true" /><span class="slider"></span></span>
                  </label>
                </div>
                <div class="field-desc" id="pw-cdp-hint" hidden></div>
              </div>
            </details>
          </div>

          <div id="browser-tool-toggles" class="mt-10"></div>
        </div>
      </details>
    </div>

    ${renderTaskAgentSectionHtml({
      serviceId: 'browser',
      sectionId: 'sec-agent',
      idPrefix: '',
      localListId: 'local-fallback-order',
      cloudListId: 'cloud-fallback-order',
      enabledLabel: 'Enable Browser Task Agent',
      enabledDesc: 'Allows AI services to run multi-step browser tasks automatically.',
      visionDesc: 'Sends a compressed screenshot to the AI when a page has limited readable text.',
      showVisionToggle: true,
      showStatusRow: false,
      noAutoSave: false,
      extraFieldsHtml: `<div class="mt-8">
                <label for="set-humanize-mode">Behavioral Humanize Mode</label>
                <select id="set-humanize-mode">
                  <option value="careful">Careful (Slower + Typo Simulation + Notch Scroll)</option>
                  <option value="default">Default (Natural Cadence + Notch Scroll)</option>
                  <option value="off">Off (Fastest, No Delays)</option>
                </select>
                <div class="field-desc">Applies human-like typing cadence, click aim delays, and notch-based wheel scrolling to browser_run_task, browser_batch_steps, and browser_scroll_capture.</div>
              </div>`,
    })}

    ${renderAuditSection({
      serviceId: 'browser',
      sectionId: 'sec-audit',
      auditEntries: [],
      searchId: 'search-audit',
      filterId: 'filter-outcome',
      tbodyId: 'audit-tbody',
      clearBtnId: 'btn-clear-audit',
      omitDataScript: true,
    })}
  `;

  const scriptHtml = `${renderScreenshotGalleryClientScript({
    serviceId: 'browser',
    prefixIds: false,
  })}
  <script>
    (() => {
      let state = null;
      let auditEntries = [];
      let lastSetupKey = '';
      let lastSyntheticToolsKey = '';
      let lastBrowserToolsKey = '';
      const autoSaveTimers = {};

      const $ = (id) => document.getElementById(id);
      const BRIDGE_EXT_URL = 'https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm';

      function getSetupSteps() {
        const pw = state?.playwright || {};
        const isExtension = pw.browserMode === 'extension';
        const agentReady = Boolean(state?.agent?.available);

        return [
          {
            id: 'install_extension',
            title: '1. Bridge Extension or Profile',
            descriptionHtml: isExtension
              ? 'Bridge extension is active (<span class="mono">extension</span> mode), reusing your Chrome/Edge logins.'
              : 'Install the <strong>Bridge Extension</strong> and click <strong>Restart Browser</strong> to reuse logins, or keep the managed browser window.',
            actionHtml:
              (isExtension
                ? ''
                : '<a class="btn" href="' + BRIDGE_EXT_URL + '" target="_blank" rel="noopener noreferrer">Open Web Store ↗</a>')
              + '<button type="button" class="btn" data-setup-action="restart-pw" data-tooltip="Restart the browser engine to detect the Bridge extension.">Restart Browser</button>',
            autoDone: isExtension,
          },
          {
            id: 'configure_guardrails',
            title: '2. Review Security Settings',
            descriptionHtml:
              'Check <strong>Read-Only Mode</strong>, <strong>Block Internal Network URLs</strong>, <strong>Blocked / Allowed Domains</strong>, <strong>Require Approval for High-Risk Actions</strong>, and <strong>Extension Token</strong>.',
            actionHtml: '<a class="btn" href="#sec-security" data-tooltip="Jump to Security Settings.">Security Settings</a>',
            autoDone: false,
          },
          {
            id: 'browser_connect_agent',
            title: '3. Task Agent & Connect AI Services',
            descriptionHtml:
              'Set <strong>Task Agent</strong> priority (configure AI providers on Shared) and connect your AI services via <span class="mono">/mcp</span> in <strong>Connection</strong>.',
            actionHtml:
              '<a class="btn" href="#sec-agent" data-tooltip="Jump to Browser Task Agent settings.">Task Agent</a>'
              + '<a class="btn" href="/#sec-shared-providers" data-tooltip="Configure local and cloud AI providers on Shared.">AI Providers</a>'
              + '<a class="btn" href="/#sec-shared-connector" data-tooltip="Open Shared Connection links and setup snippets.">Connection</a>',
            autoDone: agentReady,
          },
        ];
      }

      const showToast = (msg, opts) => {
        if (typeof window.showToast === 'function') {
          window.showToast(msg, opts);
          return;
        }
        const el = $('toast');
        if (el) el.textContent = String(msg ?? '');
      };

      function isPageSetupDismissed(s) {
        const pages = s && s.dashboardSetupDismissedPages;
        if (pages && typeof pages === 'object' && Object.prototype.hasOwnProperty.call(pages, 'browser')) {
          return Boolean(pages.browser);
        }
        return Boolean(s && s.dashboardSetupDismissed);
      }

      function renderSetupGuide() {
        const s = state?.settings || {};
        const dismissed = isPageSetupDismissed(s);
        const setupCard = $('sec-setup');
        setupCard.classList.toggle('hidden', dismissed);
        const reopenBtn = $('btn-reopen-setup');
        if (reopenBtn) reopenBtn.classList.toggle('hidden', !dismissed);
        const stepStates = s.dashboardSetupSteps || {};
        const steps = getSetupSteps();
        const resolved = steps.map((st) => {
          const manual = stepStates[st.id];
          const done = manual === 'done' ? true : manual === 'pending' ? false : Boolean(st.autoDone);
          return { ...st, done };
        });
        const doneCount = resolved.filter((st) => st.done).length;
        $('setup-progress').textContent = doneCount + ' / ' + resolved.length;

        const pw = state?.playwright || {};
        const host = $('setup-steps-list');
        const sig = JSON.stringify({
          dismissed,
          stepStates,
          pwMode: pw.browserMode || '',
          agentAvail: Boolean(state?.agent?.available),
        });
        if (sig === lastSetupKey && host.children.length > 0) return;
        lastSetupKey = sig;

        host.innerHTML = resolved.map((st) => {
          return '<div class="setup-step' + (st.done ? ' done' : '') + '" data-step-card="' + escapeHtml(st.id) + '">'
            + '<div>'
            + '<div class="setup-step-title"><span>' + escapeHtml(st.title) + '</span>' + (st.done ? '<span class="pill ok">Done</span>' : '') + '</div>'
            + '<p class="field-desc">' + st.descriptionHtml + '</p>'
            + '</div>'
            + '<div class="setup-step-actions">'
            + st.actionHtml
            + '<button type="button" class="btn ' + (st.done ? '' : 'success') + '" data-setup-step="' + escapeHtml(st.id) + '" data-setup-val="' + (st.done ? 'pending' : 'done') + '" data-tooltip="' + (st.done ? 'Mark this setup step as pending.' : 'Mark this setup step as done.') + '">' + (st.done ? 'Undo' : 'Done') + '</button>'
            + '</div>'
            + '</div>';
        }).join('');

        host.querySelectorAll('button[data-setup-step]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-setup-step');
            const val = btn.getAttribute('data-setup-val');
            if (!id || !val) return;
            void saveSettingPatch({ dashboardSetupSteps: { [id]: val } }, null);
          });
        });

        host.querySelectorAll('button[data-setup-action]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const action = btn.getAttribute('data-setup-action');
            if (action === 'restart-pw') {
              btn.disabled = true;
              try {
                showToast('Restarting Playwright MCP...');
                await apiPost('/api/playwright/restart');
                showToast('Playwright MCP restarted', { type: 'success' });
              } catch (err) {
                showToast('Restart failed: ' + err.message, { type: 'error' });
              } finally {
                btn.disabled = false;
              }
            }
          });
        });
      }

      $('btn-dismiss-setup').addEventListener('click', () => {
        void saveSettingPatch({ dashboardSetupDismissedPages: { browser: true } }, 'Setup Guide hidden (re-open anytime from header)');
      });

      $('btn-reopen-setup')?.addEventListener('click', () => {
        void saveSettingPatch({ dashboardSetupDismissedPages: { browser: false } }, 'Setup Guide reopened');
      });

      function syncCollapsedSections() {
        const collapsedMap = state?.settings?.dashboardCollapsedSections || {};
        if (typeof window.lmcpInitCollapsibleSections === 'function') {
          window.lmcpInitCollapsibleSections(collapsedMap);
        }
      }

      const _escapeHtmlFallback = ${escapeHtml.toString()};
      function escapeHtml(str) {
        if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
        return _escapeHtmlFallback(str);
      }

      const browserToolDescriptions = ${JSON.stringify(browserToolDescriptions).replace(/</g, '\\u003c')};

      ${renderToolTogglesHtml.toString()}

      const fmtBytes = (b) => (typeof window.lmcpFmtBytes === 'function' ? window.lmcpFmtBytes(b) : Math.round(Number(b || 0) / 1024) + ' KB');

      function populateSettingsForm() {
        const s = state?.settings;
        if (!s) return;
        const setVal = (id, val) => {
          const el = $(id);
          if (el && document.activeElement !== el) el.value = val;
        };
        const globalRo = Boolean(s.readOnlyMode);
        const browserRo = Boolean(s.services?.browser?.readOnly);
        const roEl = $('set-readonly');
        roEl.checked = browserRo || globalRo;
        roEl.disabled = globalRo;
        if (globalRo) {
          roEl.title = 'Locked ON by Global Read-Only.';
          roEl.setAttribute('data-tooltip', 'Locked ON by Global Read-Only.');
        } else {
          roEl.removeAttribute('title');
          roEl.removeAttribute('data-tooltip');
        }
        const ssrfEl = $('set-ssrf');
        ssrfEl.checked = Boolean(s.blockInternalUrls);
        const approvalEl = $('set-approval');
        approvalEl.checked = Boolean(s.approvalEnabled);
        const browserOpenApi = Boolean(s.services?.browser?.enableOpenApi);
        const openApiCb = $('set-browser-openapi');
        if (openApiCb) openApiCb.checked = browserOpenApi;
        const openApiUrl = state?.urls?.browserOpenApiUrl || '';
        const openApiRow = $('browser-openapi-url-row');
        const maskedEl = $('browser-openapi-url-masked');
        const copyBtn = $('btn-copy-browser-openapi');
        if (openApiRow) {
          openApiRow.hidden = !(browserOpenApi && openApiUrl);
          if (browserOpenApi && openApiUrl) {
            const masked = openApiUrl.replace(new RegExp('(/(?:mcp|sse|messages|openapi\\\\.json)/)([A-Za-z0-9_-]+)'), '$1••••••••••••••••');
            if (maskedEl) maskedEl.textContent = masked;
            if (copyBtn) copyBtn.setAttribute('data-copy-text', openApiUrl);
          } else {
            if (maskedEl) maskedEl.textContent = '';
            if (copyBtn) copyBtn.setAttribute('data-copy-text', '');
          }
        }
        $('set-autorestart').checked = Boolean(s.autoRestartPlaywright);
        $('set-session-rec').checked = Boolean(s.sessionRecovery);
        $('set-shot-opt').checked = Boolean(s.screenshotOptimize);
        setVal('set-blocked', (s.blockedDomains || []).join(', '));
        setVal('set-allowed', (s.allowedDomains || []).join(', '));
        setVal('set-shot-fmt', s.screenshotFormat || 'jpeg');
        setVal('set-shot-width', String(s.screenshotMaxWidth || 1280));
        setVal('set-shot-qual', String(s.screenshotQuality || 80));
        setVal('set-approval-tools', (s.approvalTools || []).join(', '));
        $('set-pw-ignore-roots').checked = s.playwrightIgnoreRoots !== false;
        $('set-pw-block-sw').checked = Boolean(s.playwrightBlockServiceWorkers);
        $('set-pw-background').checked = s.playwrightBackground !== false;
        $('set-pw-no-tab-group').checked = s.playwrightNoTabGroup !== false;
        setVal('set-pw-nav-ms', String(s.playwrightNavigationTimeoutMs || 30000));
        setVal('set-pw-act-ms', String(s.playwrightActionTimeoutMs || 5000));
        setVal('set-pw-settle-ms', String(s.playwrightSettleTimeoutMs ?? 250));
        setVal('set-pw-viewport', s.playwrightViewportSize ?? '1280x800');
        setVal('set-pw-console', s.playwrightConsoleLevel || 'warning');
        setVal('set-pw-caps', s.playwrightCaps ?? 'vision,pdf');
        setVal('set-pw-redact', s.playwrightRedactUrlParams ?? '');
        const extTokConfigured = Boolean(s.playwrightExtensionTokenConfigured);
        const extTokStatus = $('pw-ext-token-status');
        if (extTokStatus) {
          extTokStatus.textContent = extTokConfigured ? 'SET' : 'NOT SET';
          extTokStatus.classList.toggle('status-set', extTokConfigured);
          extTokStatus.classList.toggle('text-muted', !extTokConfigured);
        }
        const extTokClearBtn = $('btn-clear-pw-ext-token');
        if (extTokClearBtn) {
          extTokClearBtn.hidden = !extTokConfigured;
        }

        const ta = (s.services && s.services.browser && s.services.browser.taskAgent) || {};
        $('set-agent-enabled').checked = (ta.enabled !== undefined ? ta.enabled : s.agentEnabled) !== false;
        $('set-agent-fallback').checked = (ta.fallbackEnabled !== undefined ? ta.fallbackEnabled : s.agentFallbackEnabled) !== false;
        $('set-agent-vision').checked = (ta.visionFallback !== undefined ? ta.visionFallback : s.agentVisionFallback) !== false;
        setVal('set-humanize-mode', s.humanizeMode || 'careful');
        setVal('set-agent-steps', String(ta.maxSteps || s.agentMaxSteps || 15));
        setVal('set-agent-timeout', String(Math.round(((ta.timeoutMs || s.agentTimeoutMs || 120000)) / 1000)));
        setVal('set-agent-llm-timeout', String(Math.round(((ta.llmTimeoutMs || s.agentLlmTimeoutMs || 30000)) / 1000)));
      }

      function collectSecuritySettingsPatch() {
        const splitCsv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
        const patch = {
          blockInternalUrls: $('set-ssrf').checked,
          approvalEnabled: $('set-approval').checked,
          autoRestartPlaywright: $('set-autorestart').checked,
          sessionRecovery: $('set-session-rec').checked,
          screenshotOptimize: $('set-shot-opt').checked,
          screenshotFormat: $('set-shot-fmt').value,
          screenshotMaxWidth: Number($('set-shot-width').value || 1280),
          screenshotQuality: Number($('set-shot-qual').value || 80),
          blockedDomains: splitCsv($('set-blocked').value),
          allowedDomains: splitCsv($('set-allowed').value),
          approvalTools: splitCsv($('set-approval-tools').value),
          playwrightIgnoreRoots: $('set-pw-ignore-roots').checked,
          playwrightBlockServiceWorkers: $('set-pw-block-sw').checked,
          playwrightBackground: $('set-pw-background').checked,
          playwrightNoTabGroup: $('set-pw-no-tab-group').checked,
          playwrightNavigationTimeoutMs: Number($('set-pw-nav-ms').value || 30000),
          playwrightActionTimeoutMs: Number($('set-pw-act-ms').value || 5000),
          playwrightSettleTimeoutMs: Number($('set-pw-settle-ms').value || 250),
          playwrightViewportSize: $('set-pw-viewport').value.trim(),
          playwrightConsoleLevel: $('set-pw-console').value,
          playwrightCaps: $('set-pw-caps').value.trim(),
          playwrightRedactUrlParams: $('set-pw-redact').value.trim(),
        };
        patch.services = {
          browser: {
            enableOpenApi: Boolean($('set-browser-openapi')?.checked),
            ...(!state?.settings?.readOnlyMode ? { readOnly: $('set-readonly').checked } : {}),
          },
        };
        return patch;
      }

      function collectAgentSettingsPatch() {
        return {
          agentProvider: 'auto',
          humanizeMode: $('set-humanize-mode').value,
          services: {
            browser: {
              taskAgent: {
                enabled: $('set-agent-enabled').checked,
                fallbackEnabled: $('set-agent-fallback').checked,
                visionFallback: $('set-agent-vision').checked,
                maxSteps: Number($('set-agent-steps').value || 15),
                timeoutMs: Number($('set-agent-timeout').value || 120) * 1000,
                llmTimeoutMs: Number($('set-agent-llm-timeout').value || 30) * 1000,
              },
            },
          },
        };
      }

      async function saveSettingPatch(patch, successMsg) {
        try {
          const data = await apiPost('/api/settings', patch);
          if (!data || !data.status) {
            await loadInitial().catch(() => { renderState(); });
          }
          if (successMsg) showToast(successMsg, { type: 'success' });
          return true;
        } catch (err) {
          showToast('Save failed: ' + err.message, { type: 'error' });
          renderState();
          return false;
        }
      }

      function scheduleAutoSave(containerId, patchFn) {
        clearTimeout(autoSaveTimers[containerId]);
        autoSaveTimers[containerId] = setTimeout(() => {
          delete autoSaveTimers[containerId];
          void saveSettingPatch(patchFn(), null);
        }, 700);
      }

      function wireAutoSave(containerId, patchFn) {
        const root = $(containerId);
        if (!root) return;
        root.querySelectorAll('input[type="checkbox"], select').forEach((el) => {
          if (el.getAttribute('data-no-autosave')) return;
          el.addEventListener('change', () => {
            clearTimeout(autoSaveTimers[containerId]);
            delete autoSaveTimers[containerId];
            if (el.id === 'set-readonly' && el instanceof HTMLInputElement) {
              if (state?.settings?.readOnlyMode) {
                el.checked = true;
                return;
              }
              const rollback = applyBrowserReadOnlyCard(Boolean(el.checked));
              el.disabled = true;
              void saveSettingPatch(patchFn(), null).then((ok) => {
                el.disabled = Boolean(state?.settings?.readOnlyMode);
                if (!ok) rollback();
              });
              return;
            }
            void saveSettingPatch(patchFn(), null);
          });
        });
        root.querySelectorAll('input[type="text"], input[type="number"]').forEach((el) => {
          if (el.getAttribute('data-no-autosave')) return;
          if (el.getAttribute('data-save-on-change-only') !== 'true') {
            el.addEventListener('input', () => scheduleAutoSave(containerId, patchFn));
          }
          el.addEventListener('change', () => {
            clearTimeout(autoSaveTimers[containerId]);
            delete autoSaveTimers[containerId];
            void saveSettingPatch(patchFn(), null);
          });
        });
      }

${TASK_AGENT_FALLBACK_CLIENT_JS}

      function renderAgentSection() {
        const agent = state?.agent;
        if (!agent) return;

        const settings = state?.settings || {};
        const ta = settings.services?.browser?.taskAgent || {};
        const localOrder = Array.isArray(ta.localFallbackOrder) ? ta.localFallbackOrder : settings.agentLocalFallbackOrder;
        const cloudOrder = Array.isArray(ta.cloudFallbackOrder) ? ta.cloudFallbackOrder : settings.agentCloudFallbackOrder;

        if (typeof window.lmcpRenderFallbackOrderList === 'function') {
          window.lmcpRenderFallbackOrderList({
            containerId: 'local-fallback-order',
            items: agent.localRunners,
            configuredOrder: localOrder,
            onOrderChange: (merged) => saveSettingPatch({ services: { browser: { taskAgent: { localFallbackOrder: merged } } } }, 'Updated local fallback order'),
          });
          window.lmcpRenderFallbackOrderList({
            containerId: 'cloud-fallback-order',
            items: agent.cloudProviders,
            configuredOrder: cloudOrder,
            onOrderChange: (merged) => saveSettingPatch({ services: { browser: { taskAgent: { cloudFallbackOrder: merged } } } }, 'Updated cloud fallback order'),
          });
        }
      }

      function renderState() {
        if (!state) return;

        renderSetupGuide();
        syncCollapsedSections();
        populateSettingsForm();

        const paused = Boolean(state.proxy?.paused);
        document.getElementById('global-paused-banner')?.classList.toggle('show', paused);

        const s = state.settings || {};
        const globalRo = Boolean(s.readOnlyMode);
        const browserRo = Boolean(s.services?.browser?.readOnly);
        const ro = browserRo || globalRo;
        const roBtn = $('btn-readonly');
        if (roBtn) {
          roBtn.textContent = ro ? 'Read-Only: ON' : 'Read-Only: OFF';
          roBtn.className = ro ? 'btn warn' : 'btn';
          roBtn.disabled = globalRo;
          roBtn.setAttribute('aria-pressed', ro ? 'true' : 'false');
          if (globalRo) {
            roBtn.title = 'Global Read-Only is ON on the Shared Dashboard.';
            roBtn.setAttribute('data-tooltip', 'Global Read-Only is ON on the Shared Dashboard.');
          } else {
            roBtn.removeAttribute('title');
            roBtn.setAttribute('data-tooltip', 'Toggle Read-Only mode for Local Browser (blocks clicks, typing, uploads, and page scripts).');
          }
          const controlsEl = roBtn.parentElement;
          if (controlsEl) {
            let lockHint = controlsEl.querySelector('.lock-hint');
            if (globalRo) {
              if (!lockHint) {
                lockHint = document.createElement('span');
                lockHint.className = 'lock-hint';
                lockHint.textContent = 'RO';
                roBtn.insertAdjacentElement('afterend', lockHint);
              }
              lockHint.hidden = false;
              lockHint.setAttribute('data-tooltip', 'Global Read-Only is ON on the Shared Dashboard.');
            } else if (lockHint) {
              lockHint.hidden = true;
            }
          }
        }
        const postureEl = $('browser-sec-posture');
        if (postureEl) {
          const postureLabel = ro ? 'READ-ONLY' : (s.approvalEnabled ? 'PROTECTED' : 'STANDARD');
          const postureClass = ro ? 'status-warn' : (s.approvalEnabled ? 'status-ok' : 'status-info');
          postureEl.textContent = postureLabel;
          const postureCard = typeof postureEl.closest === 'function' ? postureEl.closest('.overview-card') : null;
          if (postureCard) {
            postureCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
            postureCard.classList.add(postureClass);
          }
        }
        const postureMetaEl = $('browser-sec-meta');
        if (postureMetaEl) {
          postureMetaEl.textContent = 'Block Internal URLs: ' + (s.blockInternalUrls !== false ? 'ON' : 'OFF') + ' • Approvals: ' + (s.approvalEnabled ? 'ON' : 'OFF');
        }

        const pw = state.playwright || {};
        const browserSvc = (state.services || []).find((sv) => sv.id === 'browser');
        const browserEnabled = browserSvc ? browserSvc.enabled !== false : true;
        const svcStatusEl = $('browser-svc-status');
        if (svcStatusEl) {
          const nextStatusText = state.proxy?.paused
            ? 'STOPPED'
            : !browserEnabled
              ? 'DISABLED'
              : (pw.status === 'running' ? 'RUNNING' : (pw.status || 'running').toUpperCase());
          svcStatusEl.textContent = nextStatusText;
          const svcCard = typeof svcStatusEl.closest === 'function' ? svcStatusEl.closest('.overview-card') : null;
          if (svcCard) {
            svcCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
            svcCard.classList.add(
              state.proxy?.paused || pw.status === 'error'
                ? 'status-err'
                : !browserEnabled || (pw.status && pw.status !== 'running')
                  ? 'status-warn'
                  : 'status-ok'
            );
          }
        }
        const browserRepairBtn = $('btn-browser-self-repair');
        if (browserRepairBtn) {
          const browserUnhealthy = Boolean(
            browserEnabled &&
              ((browserSvc && browserSvc.state !== 'running') ||
                (pw.status && pw.status !== 'running') ||
                browserSvc?.lastError ||
                pw.lastError ||
                pw.error)
          );
          browserRepairBtn.classList.toggle('warn', browserUnhealthy);
        }
        const browserToggleBtn = $('btn-browser-toggle');
        if (browserToggleBtn) {
          const verb = browserEnabled ? 'Disable' : 'Enable';
          const labelSpan = browserToggleBtn.querySelector('.btn-label-hide-sm');
          if (labelSpan) labelSpan.textContent = verb;
          else browserToggleBtn.textContent = verb;
          browserToggleBtn.setAttribute('aria-label', verb + ' Local Browser');
          browserToggleBtn.setAttribute('data-tooltip', verb + ' Local Browser');
          browserToggleBtn.classList.toggle('btn-danger-hover', browserEnabled);
          browserToggleBtn.classList.remove('danger');
          browserToggleBtn.setAttribute('data-enabled', browserEnabled ? 'false' : 'true');
          browserToggleBtn.setAttribute('aria-pressed', browserEnabled ? 'true' : 'false');
        }
        $('pw-status').textContent = (pw.status || 'unknown').toUpperCase();
        $('pw-meta').textContent = '127.0.0.1:' + (pw.port || '—') + ' • engine: ' + (pw.browserEngine || 'chrome') + ' • mode: ' + (pw.browserMode || '—') + (pw.pid ? ' • PID ' + pw.pid : '') + (pw.restartCount ? ' • restarts: ' + pw.restartCount : '');
        const pwNote = $('pw-mode-note');
        if (pwNote) {
          if (pw.browserMode === 'extension') {
            pwNote.textContent = 'Bridge extension detected — attaching to your active Chrome/Edge session.';
          } else if (pw.browserMode === 'cdp') {
            pwNote.textContent = 'Attached via CDP (' + (pw.cdpEndpoint || 'external') + '). Stopping local-mcp will not close your browser. Chrome 136+ requires a non-default --user-data-dir (e.g. ~/.local-mcp/chrome-cdp-profile).';
          } else if (pw.browserMode === 'profile') {
            pwNote.textContent = 'Managed ' + (pw.browserEngine || 'chrome') + ' window (engine-namespaced profile). Install Bridge extension on Chrome/Edge to reuse existing logins.';
          } else {
            pwNote.textContent = 'Auto-detects the Playwright MCP Bridge extension; falls back to a managed browser window if not installed.';
          }
        }
        const engSel = $('pw-engine-select');
        const activeEngine = (state.settings && state.settings.browserEngine) || pw.browserEngine || 'chrome';
        if (engSel && document.activeElement !== engSel) engSel.value = activeEngine;
        const stealthSel = $('pw-stealth-select');
        if (stealthSel && document.activeElement !== stealthSel && state.settings) {
          stealthSel.value = state.settings.stealthPreset || 'standard';
        }
        const profSel = $('pw-profile-select');
        const activeProfile = (state.settings && state.settings.browserProfileName) || 'default';
        const delProfBtn = $('btn-pw-profile-delete');
        if (delProfBtn) delProfBtn.disabled = activeProfile === 'default';
        const modeSel = $('pw-mode-select');
        const activeMode = (state.settings && state.settings.browserMode) || pw.browserMode || 'extension';
        if (modeSel && document.activeElement !== modeSel) modeSel.value = activeMode;
        const cdpRow = $('pw-cdp-row');
        if (cdpRow) cdpRow.hidden = activeMode !== 'cdp';
        const cdpInput = $('pw-cdp-endpoint');
        if (cdpInput instanceof HTMLInputElement && document.activeElement !== cdpInput) {
          cdpInput.value = (state.settings && state.settings.cdpEndpoint) || pw.cdpEndpoint || '';
        }
        const remoteCdpChk = $('pw-allow-remote-cdp');
        if (remoteCdpChk instanceof HTMLInputElement && document.activeElement !== remoteCdpChk && state.settings) {
          remoteCdpChk.checked = Boolean(state.settings.allowRemoteCdp);
        }
        if (profSel && (profSel.getAttribute('data-engine') !== activeEngine || profSel.children.length === 0)) {
          void refreshProfiles(activeEngine);
        } else if (profSel && document.activeElement !== profSel) {
          profSel.value = activeProfile;
        }
        const stSel = $('pw-storage-state-select');
        if (stSel && (stSel.getAttribute('data-engine') !== activeEngine || stSel.getAttribute('data-loaded') !== '1')) {
          void refreshStorageStates(activeEngine);
        } else if (stSel && document.activeElement !== stSel) {
          const activeStorage = (state.settings && state.settings.storageStateName) || '';
          stSel.value = activeStorage;
          const expBtn = $('btn-pw-storage-state-export');
          const delStBtn = $('btn-pw-storage-state-delete');
          if (expBtn) expBtn.disabled = !activeStorage;
          if (delStBtn) delStBtn.disabled = !activeStorage;
        }
        const installBridgeBtn = $('btn-install-bridge');
        if (installBridgeBtn) {
          const isInstalled = pw.browserMode === 'extension';
          installBridgeBtn.hidden = isInstalled;
          installBridgeBtn.style.display = isInstalled ? 'none' : '';
        }

        const tel = state.telemetry || {};
        const totalReqs = tel.totalRequests != null ? tel.totalRequests : (tel.sampleCount || 0);
        $('tel-total-requests').textContent = String(totalReqs);
        $('tel-outcomes').textContent =
          'Allowed: ' + (tel.allowedCount || 0) +
          ' • Err: ' + (tel.errorCount || 0) +
          ' • Blk: ' + (tel.blockedCount || 0) +
          ' • 429: ' + (tel.rateLimitedCount || 0);
        $('tel-latency').textContent = tel.sampleCount ? (tel.p50Ms + 'ms / ' + tel.p95Ms + 'ms') : '—';
        $('tel-stability').textContent =
          'Cancelled: ' + (tel.cancelledRequests || 0) +
          ' • Restarts: ' + ((state.playwright && state.playwright.restartCount) || 0);
        $('tel-mcp-sessions').textContent = ((state.proxy && state.proxy.activeSessions) || 0) + ' active';
        $('tel-mcp-sessions-detail').textContent = 'Auto-recovered: ' + (tel.sessionsRecovered || 0);
        $('tel-saved').textContent = fmtBytes(tel.totalBytesSaved);
        $('tel-saved-detail').textContent =
          'HTTP: ' + fmtBytes(tel.httpBytesSaved) + ' (' + (tel.httpCompressionPct || 0) + '%)' +
          ' • Shots: ' + (tel.screenshotCount || 0) + ' (' + fmtBytes(tel.screenshotBytesSaved) +
          (tel.screenshotCompressionPct ? ', ' + tel.screenshotCompressionPct + '%' : '') + ')';
        $('tel-agent').textContent = (tel.agentRuns || 0) + ' runs';
        $('tel-agent-detail').textContent =
          'Fast: ' + (tel.agentFastPathHits || 0) +
          ' • Recipe: ' + (tel.agentRecipeHits || 0) +
          ' • LLM: ' + (tel.agentLlmCalls || 0) +
          ' • Vis: ' + (tel.agentVisionFallbacks || 0) +
          ' • H/O: ' + ((tel.agentHandoffs || 0) + (tel.agentTimeouts || 0));
        const tools = (tel.topTools || []).slice(0, 3);
        const telToolsEl = $('tel-tools');
        if (telToolsEl) {
          if (tools.length) {
            telToolsEl.textContent = tools.map((t) => t.tool).join(', ');
          } else {
            const emptyMeta = document.createElement('span');
            emptyMeta.className = 'meta';
            emptyMeta.textContent = 'No tool calls yet';
            telToolsEl.replaceChildren(emptyMeta);
          }
        }

        if (Array.isArray(state.screenshots) && typeof window.dispatchEvent === 'function') {
          const detail = { serviceId: 'browser', screenshots: state.screenshots };
          window.dispatchEvent(
            typeof CustomEvent === 'function'
              ? new CustomEvent('lmcp:screenshots-sync', { detail })
              : { type: 'lmcp:screenshots-sync', detail }
          );
        }

        renderAgentSection();
        renderSyntheticTools();
        renderBrowserToolToggles();
      }

      function renderBrowserToolToggles() {
        const host = $('browser-tool-toggles');
        if (!host) return;
        const tools = Array.isArray(state?.browserTools) ? state.browserTools : [];
        const disabledList = Array.isArray(state?.settings?.services?.browser?.disabledTools)
          ? state.settings.services.browser.disabledTools
          : [];
        const globalReadOnly = Boolean(state?.settings?.readOnlyMode);
        const readOnly = Boolean(globalReadOnly || state?.settings?.services?.browser?.readOnly);
        const sig = JSON.stringify({ tools, disabledList, readOnly, globalReadOnly });
        if (sig === lastBrowserToolsKey && (tools.length === 0 || host.children.length > 0)) return;
        lastBrowserToolsKey = sig;
        if (!tools.length) {
          host.replaceChildren();
          return;
        }
        host.innerHTML = renderToolTogglesHtml(
          tools,
          disabledList,
          readOnly,
          [],
          [
            { key: 'read', label: 'Read' },
            { key: 'write', label: 'Write' },
            { key: 'combo', label: 'Combo' },
            { key: 'agent', label: 'Task Agent' },
            { key: 'app', label: 'Interactive UI' },
          ],
          {
            globalReadOnly,
            descriptions: browserToolDescriptions,
          }
        );
        host.querySelectorAll('input[data-action="toggle-tool-group"]').forEach((cb) => {
          if (cb instanceof HTMLInputElement) {
            cb.indeterminate = cb.getAttribute('data-indeterminate') === 'true';
          }
        });
      }

      let toolToggleChain = Promise.resolve();
      function syncGroupCheckboxFromDom(panel) {
        if (!panel) return;
        const groupCb = panel.querySelector('input[data-action="toggle-tool-group"]');
        if (!(groupCb instanceof HTMLInputElement)) return;
        const childCbs = Array.from(panel.querySelectorAll('input[data-action="toggle-tool"][data-tool]')).filter(
          (cb) => cb instanceof HTMLInputElement && !cb.disabled
        );
        if (childCbs.length === 0) return;
        const checkedCount = childCbs.filter((cb) => cb.checked).length;
        groupCb.checked = checkedCount === childCbs.length;
        groupCb.indeterminate = checkedCount > 0 && checkedCount < childCbs.length;
      }

      $('browser-tool-toggles')?.addEventListener('change', (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLInputElement)) return;
        const action = target.getAttribute('data-action');
        if (action === 'toggle-tool') {
          const tool = target.getAttribute('data-tool');
          if (!tool) return;
          const nextChecked = target.checked;
          const itemLabel = target.closest('.tool-toggle-item');
          if (itemLabel) itemLabel.classList.toggle('disabled', !nextChecked);
          syncGroupCheckboxFromDom(target.closest('.subpanel[data-tool-group]'));
          toolToggleChain = toolToggleChain.then(async () => {
            const baseDisabled = Array.isArray(state?.settings?.services?.browser?.disabledTools)
              ? [...state.settings.services.browser.disabledTools]
              : [];
            const nextSet = new Set(baseDisabled);
            if (nextChecked) nextSet.delete(tool);
            else nextSet.add(tool);
            const nextDisabled = Array.from(nextSet);
            const ok = await saveSettingPatch(
              { services: { browser: { disabledTools: nextDisabled } } },
              (nextChecked ? 'Enabled ' : 'Disabled ') + tool
            );
            if (ok) {
              if (state?.settings?.services?.browser) {
                state.settings.services.browser.disabledTools = nextDisabled;
              }
            } else {
              lastBrowserToolsKey = '';
              renderBrowserToolToggles();
            }
          });
          return;
        }
        if (action === 'toggle-tool-group') {
          const panel = target.closest('.subpanel[data-tool-group]');
          if (!panel) return;
          const nextChecked = target.checked;
          target.indeterminate = false;
          const childCbs = Array.from(panel.querySelectorAll('input[data-action="toggle-tool"][data-tool]')).filter(
            (cb) => cb instanceof HTMLInputElement && !cb.disabled
          );
          if (childCbs.length === 0) return;
          const toolNames = [];
          for (const cb of childCbs) {
            cb.checked = nextChecked;
            const itemLabel = cb.closest('.tool-toggle-item');
            if (itemLabel) itemLabel.classList.toggle('disabled', !nextChecked);
            const tn = cb.getAttribute('data-tool');
            if (tn) toolNames.push(tn);
          }
          const grpLabel = target.getAttribute('data-group') || 'group';
          toolToggleChain = toolToggleChain.then(async () => {
            const baseDisabled = Array.isArray(state?.settings?.services?.browser?.disabledTools)
              ? [...state.settings.services.browser.disabledTools]
              : [];
            const nextSet = new Set(baseDisabled);
            for (const tn of toolNames) {
              if (nextChecked) nextSet.delete(tn);
              else nextSet.add(tn);
            }
            const nextDisabled = Array.from(nextSet);
            const ok = await saveSettingPatch(
              { services: { browser: { disabledTools: nextDisabled } } },
              (nextChecked ? 'Enabled all ' : 'Disabled all ') + grpLabel + ' tools'
            );
            if (ok) {
              if (state?.settings?.services?.browser) {
                state.settings.services.browser.disabledTools = nextDisabled;
              }
            } else {
              lastBrowserToolsKey = '';
              renderBrowserToolToggles();
            }
          });
        }
      });

      function renderSyntheticTools() {
        const listEl = $('synthetic-tools-list');
        if (!listEl) return;
        const items = (Array.isArray(state?.syntheticTools) ? state.syntheticTools : []).filter((t) => {
          const cat = String(t?.category || '');
          return cat !== 'app' && cat !== 'operator';
        });
        if (!items.length) {
          if (lastSyntheticToolsKey !== 'empty') {
            lastSyntheticToolsKey = 'empty';
            const waitDiv = document.createElement('div');
            waitDiv.className = 'meta';
            waitDiv.textContent = 'Waiting for status...';
            listEl.replaceChildren(waitDiv);
          }
          return;
        }
        const sortedItems = [...items].sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));
        const sig = JSON.stringify(sortedItems.map((t) => [t.name, t.injected, t.category, t.reason]));
        if (sig === lastSyntheticToolsKey && listEl.children.length > 0) return;
        lastSyntheticToolsKey = sig;
        const typeLabels = { combo: 'Helper', agent: 'Task Agent' };
        const wrap = document.createElement('div');
        wrap.className = 'table-wrap synthetic-tools-table-wrap';
        wrap.tabIndex = 0;
        wrap.setAttribute('role', 'region');
        wrap.setAttribute('aria-label', 'Extra tools');
        const table = document.createElement('table');
        table.className = 'synthetic-tools-table';
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        const thTool = document.createElement('th');
        thTool.scope = 'col';
        thTool.textContent = 'Tool';
        const thType = document.createElement('th');
        thType.scope = 'col';
        thType.className = 'nowrap text-right';
        thType.textContent = 'Type';
        headRow.append(thTool, thType);
        thead.appendChild(headRow);
        const tbody = document.createElement('tbody');
        sortedItems.forEach((t) => {
          const isActive = Boolean(t.injected);
          const typeLabel = typeLabels[String(t.category || '')] || 'Tool';
          const titleText = (t.title ? t.title + ' — ' : '') + (t.reason || (isActive ? 'Active' : 'Inactive'));
          const tr = document.createElement('tr');
          tr.className = 'synthetic-tool-row' + (isActive ? '' : ' excluded');
          tr.tabIndex = 0;
          tr.title = titleText;
          tr.setAttribute('data-tooltip', titleText);
          const tdName = document.createElement('td');
          const nameWrap = document.createElement('span');
          nameWrap.className = 'synthetic-tool-name';
          const dot = document.createElement('span');
          dot.className = isActive ? 'dot ok' : 'dot';
          const labelSpan = document.createElement('span');
          labelSpan.textContent = String(t.name || '');
          nameWrap.append(dot, labelSpan);
          tdName.appendChild(nameWrap);
          const tdType = document.createElement('td');
          tdType.className = 'nowrap text-right';
          const typeSpan = document.createElement('span');
          typeSpan.className = 'muted';
          typeSpan.textContent = typeLabel;
          tdType.appendChild(typeSpan);
          tr.append(tdName, tdType);
          tbody.appendChild(tr);
        });
        table.append(thead, tbody);
        wrap.appendChild(table);
        listEl.replaceChildren(wrap);
      }

      function renderAudit() {
        const filter = $('filter-outcome').value;
        const q = ($('search-audit').value || '').trim().toLowerCase();
        const rows = auditEntries.filter((e) => {
          if (filter !== 'all' && e.outcome !== filter) return false;
          if (!q) return true;
          const hay = [e.toolName, e.rpcMethod, e.argsSummary, e.argsPayload, e.note, e.clientIp, e.path].join(' ').toLowerCase();
          return hay.includes(q);
        });
        const tbody = $('audit-tbody');
        if (typeof window.lmcpRenderAuditRows === 'function') {
          window.lmcpRenderAuditRows(tbody, rows, 'No matching audit entries.');
        }
      }

      async function apiPost(path, body) {
        let data;
        if (typeof window.lmcpPostJson === 'function') {
          data = await window.lmcpPostJson(path, body || {});
        } else {
          const res = await fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body || {}),
          });
          data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        }
        if (data && data.status) {
          state = data.status;
          renderState();
        }
        return data;
      }

      let loadInitialSeq = 0;
      async function loadInitial() {
        const seq = ++loadInitialSeq;
        const fetchOpts = { cache: 'no-store' };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          fetchOpts.signal = AbortSignal.timeout(15000);
        }
        const res = await fetch('/api/status', fetchOpts);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const nextState = await res.json();
        if (seq !== loadInitialSeq) return;
        state = nextState;
        auditEntries = state.audit || [];
        renderState();
        renderAudit();
      }

      function safeParseEvent(raw) {
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      }

      let auditRafId = 0;
      function scheduleRenderAudit() {
        if (auditRafId) return;
        auditRafId = requestAnimationFrame(() => {
          auditRafId = 0;
          renderAudit();
        });
      }

      function connectEvents() {
        window.addEventListener('lmcp:reconnected', () => {
          void loadInitial().catch(() => {});
        });
        window.addEventListener('lmcp:entry', (ev) => {
          const entry = ev.detail;
          if (!entry || typeof entry !== 'object') return;
          if (String(entry.transport || '') !== 'browser') return;
          auditEntries.unshift(entry);
          if (auditEntries.length > 500) auditEntries.length = 500;
          scheduleRenderAudit();
        });
        window.addEventListener('lmcp:state', (ev) => {
          const nextState = ev.detail;
          if (!nextState || typeof nextState !== 'object') return;
          state = nextState;
          renderState();
        });
        window.addEventListener('lmcp:cleared', () => { auditEntries = []; renderAudit(); });
      }

      function applyBrowserReadOnlyCard(next) {
        const roBtn = $('btn-readonly');
        const roCb = $('set-readonly');
        const postureEl = $('browser-sec-posture');
        const postureCard = postureEl ? postureEl.closest('.overview-card') : null;
        const prevBtnText = roBtn ? roBtn.textContent : null;
        const prevBtnClass = roBtn ? roBtn.className : null;
        const prevBtnPressed = roBtn ? roBtn.getAttribute('aria-pressed') : null;
        const prevCbChecked = roCb instanceof HTMLInputElement ? roCb.checked : null;
        const prevMetricText = postureEl ? postureEl.textContent : null;
        const prevCardClass = postureCard ? postureCard.className : null;
        const writePanel = document.querySelector('#browser-tool-toggles .subpanel[data-tool-group="write"]');
        const prevWriteStates = [];
        if (writePanel) {
          writePanel.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
            if (cb instanceof HTMLInputElement) {
              const item = cb.closest('.tool-toggle-item, .tool-group-toggle');
              prevWriteStates.push({ cb, disabled: cb.disabled, checked: cb.checked, indeterminate: cb.indeterminate, item, itemDisabled: item ? item.classList.contains('disabled') : false });
              cb.disabled = Boolean(next);
              if (next) cb.checked = false;
              if (item && next) item.classList.add('disabled');
            }
          });
        }
        const approvalOn = Boolean(state?.settings?.approvalEnabled);
        if (roBtn) {
          roBtn.textContent = next ? 'Read-Only: ON' : 'Read-Only: OFF';
          roBtn.className = next ? 'btn warn' : 'btn';
          roBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
        }
        if (roCb instanceof HTMLInputElement) roCb.checked = Boolean(next);
        if (postureEl) postureEl.textContent = next ? 'READ-ONLY' : (approvalOn ? 'PROTECTED' : 'STANDARD');
        if (postureCard) {
          postureCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
          postureCard.classList.add(next ? 'status-warn' : (approvalOn ? 'status-ok' : 'status-info'));
        }
        return () => {
          if (roBtn && prevBtnText !== null) roBtn.textContent = prevBtnText;
          if (roBtn && prevBtnClass !== null) roBtn.className = prevBtnClass;
          if (roBtn && prevBtnPressed !== null) roBtn.setAttribute('aria-pressed', prevBtnPressed);
          if (roCb instanceof HTMLInputElement && prevCbChecked !== null) roCb.checked = prevCbChecked;
          if (postureEl && prevMetricText !== null) postureEl.textContent = prevMetricText;
          if (postureCard && prevCardClass !== null) postureCard.className = prevCardClass;
          prevWriteStates.forEach(({ cb, disabled, checked, indeterminate, item, itemDisabled }) => {
            cb.disabled = disabled;
            cb.checked = checked;
            cb.indeterminate = Boolean(indeterminate);
            if (item) item.classList.toggle('disabled', itemDisabled);
          });
        };
      }

      $('btn-readonly').addEventListener('click', async () => {
        if (state?.settings?.readOnlyMode) return;
        const btn = $('btn-readonly');
        const next = !Boolean(state?.settings?.services?.browser?.readOnly);
        const rollback = applyBrowserReadOnlyCard(next);
        if (btn) btn.disabled = true;
        try {
          const ok = await saveSettingPatch({ services: { browser: { readOnly: next } } }, next ? 'Read-Only Mode ON' : 'Read-Only Mode OFF');
          if (!ok) rollback();
        } finally {
          if (btn) btn.disabled = Boolean(state?.settings?.readOnlyMode);
        }
      });
      $('btn-restart-pw').addEventListener('click', async () => {
        const btn = $('btn-restart-pw');
        if (btn) btn.disabled = true;
        try { showToast('Restarting browser engine...'); await apiPost('/api/playwright/restart'); showToast('Browser engine restarted', { type: 'success' }); }
        catch (err) { showToast('Restart failed: ' + err.message, { type: 'error' }); }
        finally { if (btn) btn.disabled = false; }
      });
      $('btn-browser-toggle').addEventListener('click', async () => {
        const btn = $('btn-browser-toggle');
        const enabled = btn.getAttribute('data-enabled') === 'true';
        const svcStatusEl = $('browser-svc-status');
        const prevStatusText = svcStatusEl ? svcStatusEl.textContent : null;
        const labelSpan = btn.querySelector('.btn-label-hide-sm');
        const prevBtnText = labelSpan ? labelSpan.textContent : btn.textContent;
        const prevAria = btn.getAttribute('aria-label') || '';
        const prevTip = btn.getAttribute('data-tooltip') || '';
        const prevPressed = btn.getAttribute('aria-pressed') || '';
        const statusCard = svcStatusEl ? svcStatusEl.closest('.overview-card') : btn.closest('.overview-card');
        const prevCardClass = statusCard ? statusCard.className : null;
        const prevDanger = btn.classList.contains('danger');
        const prevDangerHover = btn.classList.contains('btn-danger-hover');
        const prevDataEnabled = btn.getAttribute('data-enabled') || '';
        const nextVerb = enabled ? 'Disable' : 'Enable';
        btn.disabled = true;
        if (labelSpan) labelSpan.textContent = nextVerb;
        else btn.textContent = nextVerb;
        btn.setAttribute('aria-label', nextVerb + ' Local Browser');
        btn.setAttribute('data-tooltip', nextVerb + ' Local Browser');
        btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
        btn.classList.toggle('btn-danger-hover', enabled);
        btn.classList.remove('danger');
        btn.setAttribute('data-enabled', enabled ? 'false' : 'true');
        if (svcStatusEl && prevStatusText !== 'STOPPED') {
          svcStatusEl.textContent = enabled ? 'RUNNING' : 'DISABLED';
        }
        if (statusCard && prevStatusText !== 'STOPPED') {
          statusCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
          if (enabled) statusCard.classList.add('status-ok');
        }
        try {
          const data = await apiPost('/api/services/browser/enable', { enabled });
          if (data && data.status) {
            state = data.status;
            render(state);
          } else {
            await loadInitial();
          }
          showToast((enabled ? 'Enabled' : 'Disabled') + ' Local Browser', { type: 'success' });
        } catch (err) {
          if (statusCard && prevCardClass !== null) statusCard.className = prevCardClass;
          btn.classList.toggle('danger', prevDanger);
          if (labelSpan) labelSpan.textContent = prevBtnText;
          else btn.textContent = prevBtnText;
          if (prevAria) btn.setAttribute('aria-label', prevAria);
          if (prevTip) btn.setAttribute('data-tooltip', prevTip);
          if (prevPressed) btn.setAttribute('aria-pressed', prevPressed);
          btn.classList.toggle('btn-danger-hover', prevDangerHover);
          btn.setAttribute('data-enabled', prevDataEnabled);
          if (svcStatusEl && prevStatusText !== null) svcStatusEl.textContent = prevStatusText;
          showToast('Error: ' + err.message, { type: 'error' });
        } finally {
          btn.disabled = false;
        }
      });
      $('btn-browser-quick-restart').addEventListener('click', async () => {
        const btn = $('btn-browser-quick-restart');
        if (btn) btn.disabled = true;
        try {
          await apiPost('/api/services/browser/restart', { mode: 'quick' });
          showToast('Quick restarted Local Browser', { type: 'success' });
        } catch (err) {
          showToast('Restart failed: ' + err.message, { type: 'error' });
        } finally {
          if (btn) btn.disabled = false;
        }
      });
      $('btn-browser-full-restart').addEventListener('click', async () => {
        const btn = $('btn-browser-full-restart');
        if (btn) btn.disabled = true;
        try {
          await apiPost('/api/services/browser/restart', { mode: 'full' });
          showToast('Full restarted Local Browser', { type: 'success' });
        } catch (err) {
          showToast('Restart failed: ' + err.message, { type: 'error' });
        } finally {
          if (btn) btn.disabled = false;
        }
      });
      const browserRepairBtnInit = $('btn-browser-self-repair');
      if (browserRepairBtnInit && !browserRepairBtnInit.dataset.lmcpBound) {
        browserRepairBtnInit.dataset.lmcpBound = '1';
        browserRepairBtnInit.addEventListener('click', async () => {
          if (typeof window.lmcpRunSelfRepair === 'function') {
            await window.lmcpRunSelfRepair({
              serviceId: 'browser',
              title: 'Local Browser Self-Repair',
              triggerBtn: browserRepairBtnInit,
              onComplete: () => loadInitial(),
            });
          }
        });
      }
      window.addEventListener('lmcp:request-refresh', () => {
        void loadInitial();
      });
      $('btn-clear-audit').addEventListener('click', async () => {
        const confirmed = await window.lmcpConfirm({
          title: 'Clear Audit Log',
          message: 'Clear all entries from the audit log view?',
          confirmLabel: 'Clear Log',
          cancelLabel: 'Cancel',
          danger: true,
        });
        if (!confirmed) return;
        const btn = $('btn-clear-audit');
        if (btn) btn.disabled = true;
        try { await apiPost('/api/audit/clear'); showToast('Audit view cleared'); }
        catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
        finally { if (btn) btn.disabled = false; }
      });

      wireAutoSave('sec-security', collectSecuritySettingsPatch);
      wireAutoSave('sec-agent', collectAgentSettingsPatch);

      $('set-pw-ext-token')?.addEventListener('change', async (ev) => {
        const input = ev.target;
        if (!(input instanceof HTMLInputElement)) return;
        const val = input.value.trim();
        if (!val) return;
        const ok = await saveSettingPatch({ playwrightExtensionToken: val }, 'Playwright extension token saved');
        if (ok) input.value = '';
      });
      $('btn-clear-pw-ext-token')?.addEventListener('click', async () => {
        const confirmed = await window.lmcpConfirm({
          title: 'Clear Extension Token',
          message: 'Clear the saved Playwright extension token?',
          confirmLabel: 'Clear Token',
          cancelLabel: 'Cancel',
          danger: true,
        });
        if (!confirmed) return;
        const btn = $('btn-clear-pw-ext-token');
        if (btn) btn.disabled = true;
        try {
          const input = $('set-pw-ext-token');
          if (input instanceof HTMLInputElement) input.value = '';
          await saveSettingPatch({ playwrightExtensionToken: '' }, 'Playwright extension token cleared');
        } finally {
          if (btn) btn.disabled = false;
        }
      });

      $('filter-outcome').addEventListener('change', renderAudit);
      $('search-audit').addEventListener('input', renderAudit);

      let profilesSeq = 0;
      let profilesInFlightEngine = null;
      let profilesInFlightPromise = null;
      function refreshProfiles(engineOverride) {
        const engSel = $('pw-engine-select');
        const profSel = $('pw-profile-select');
        const delBtn = $('btn-pw-profile-delete');
        if (!profSel) return Promise.resolve();
        const engine = engineOverride || (engSel ? engSel.value : 'chrome');
        if (profilesInFlightPromise && profilesInFlightEngine === engine) {
          return profilesInFlightPromise;
        }
        const seq = ++profilesSeq;
        profilesInFlightEngine = engine;
        const p = (async () => {
          try {
            const fetchOpts = { credentials: 'same-origin', cache: 'no-store' };
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
              fetchOpts.signal = AbortSignal.timeout(10000);
            }
            const r = await fetch('/api/browser/profiles?engine=' + encodeURIComponent(engine), fetchOpts);
            if (!r.ok) return;
            const data = await r.json();
            if (seq !== profilesSeq) return;
            if (!Array.isArray(data.profiles)) return;
            profSel.setAttribute('data-engine', engine);
            profSel.replaceChildren();
            data.profiles.forEach((pItem) => {
              const opt = document.createElement('option');
              opt.value = pItem.name;
              opt.textContent = pItem.name;
              profSel.appendChild(opt);
            });
            profSel.value = data.activeProfile || 'default';
            if (delBtn) delBtn.disabled = profSel.value === 'default';
          } catch (err) {
            console.warn('[local-mcp] Failed to load browser profiles:', err);
          } finally {
            if (profilesInFlightPromise === p) {
              profilesInFlightPromise = null;
              profilesInFlightEngine = null;
            }
          }
        })();
        profilesInFlightPromise = p;
        return p;
      }

      let storageStatesSeq = 0;
      let storageStatesInFlightEngine = null;
      let storageStatesInFlightPromise = null;
      function refreshStorageStates(engineOverride) {
        const engSel = $('pw-engine-select');
        const stSel = $('pw-storage-state-select');
        const expBtn = $('btn-pw-storage-state-export');
        const delBtn = $('btn-pw-storage-state-delete');
        if (!stSel) return Promise.resolve();
        const engine = engineOverride || (engSel ? engSel.value : 'chrome');
        if (storageStatesInFlightPromise && storageStatesInFlightEngine === engine) {
          return storageStatesInFlightPromise;
        }
        const seq = ++storageStatesSeq;
        storageStatesInFlightEngine = engine;
        const p = (async () => {
          try {
            const fetchOpts = { credentials: 'same-origin', cache: 'no-store' };
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
              fetchOpts.signal = AbortSignal.timeout(10000);
            }
            const r = await fetch('/api/browser/storage-states?engine=' + encodeURIComponent(engine), fetchOpts);
            if (!r.ok) return;
            const data = await r.json();
            if (seq !== storageStatesSeq) return;
            if (!Array.isArray(data.states)) return;
            stSel.setAttribute('data-engine', engine);
            stSel.setAttribute('data-loaded', '1');
            stSel.replaceChildren();
            const noneOpt = document.createElement('option');
            noneOpt.value = '';
            noneOpt.textContent = 'Session State: None';
            stSel.appendChild(noneOpt);
            data.states.forEach((st) => {
              const opt = document.createElement('option');
              opt.value = st.name;
              opt.textContent = st.name;
              stSel.appendChild(opt);
            });
            stSel.value = data.activeStorageState || '';
            const hasSelection = Boolean(stSel.value);
            if (expBtn) expBtn.disabled = !hasSelection;
            if (delBtn) delBtn.disabled = !hasSelection;
          } catch (err) {
            console.warn('[local-mcp] Failed to load browser storage states:', err);
          } finally {
            if (storageStatesInFlightPromise === p) {
              storageStatesInFlightPromise = null;
              storageStatesInFlightEngine = null;
            }
          }
        })();
        storageStatesInFlightPromise = p;
        return p;
      }

      $('pw-engine-select')?.addEventListener('change', async (ev) => {
        const sel = ev.target;
        if (!(sel instanceof HTMLSelectElement)) return;
        const prev = (state && state.settings && state.settings.browserEngine) || 'chrome';
        if (sel.value === prev) return;
        const pwRunning = state && state.playwright && state.playwright.status === 'running';
        if (pwRunning) {
          const okConfirm = await window.lmcpConfirm({
            title: 'Switch Browser Engine',
            message: 'Switching to "' + sel.value + '" will restart the active browser engine and reset the profile selector to "default". Continue?',
            confirmLabel: 'Switch & Restart',
            cancelLabel: 'Cancel',
          });
          if (!okConfirm) { sel.value = prev; return; }
        }
        sel.disabled = true;
        try {
          const ok = await saveSettingPatch({ browserEngine: sel.value, browserProfileName: 'default' }, 'Switched browser engine to ' + sel.value);
          if (ok) { await refreshProfiles(sel.value); await refreshStorageStates(sel.value); }
          else sel.value = prev;
        } finally {
          sel.disabled = false;
        }
      });
      $('pw-mode-select')?.addEventListener('change', async (ev) => {
        const sel = ev.target;
        if (!(sel instanceof HTMLSelectElement)) return;
        const prev = (state && state.settings && state.settings.browserMode) || (state && state.playwright && state.playwright.browserMode) || 'extension';
        sel.disabled = true;
        try {
          const ok = await saveSettingPatch({ browserMode: sel.value }, 'Switched browser mode to ' + sel.value);
          if (!ok) {
            sel.value = prev;
            return;
          }
          const cdpRow = $('pw-cdp-row');
          if (cdpRow) cdpRow.hidden = sel.value !== 'cdp';
        } finally {
          sel.disabled = false;
        }
      });
      $('btn-pw-cdp-save')?.addEventListener('click', async () => {
        const btn = $('btn-pw-cdp-save');
        const input = $('pw-cdp-endpoint');
        const val = input instanceof HTMLInputElement ? input.value.trim() : '';
        if (btn) btn.disabled = true;
        try {
          await saveSettingPatch({ cdpEndpoint: val || null }, val ? 'Saved CDP endpoint' : 'Cleared CDP endpoint');
        } finally {
          if (btn) btn.disabled = false;
        }
      });
      $('pw-allow-remote-cdp')?.addEventListener('change', async (ev) => {
        const chk = ev.target;
        if (!(chk instanceof HTMLInputElement)) return;
        if (chk.checked) {
          const confirmed = await window.lmcpConfirm({
            title: 'Allow Remote CDP?',
            message: 'Connecting to a non-loopback CDP endpoint grants remote browser control over the network. Only enable this for trusted hosts.',
            confirmLabel: 'Enable Remote CDP',
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (!confirmed) { chk.checked = false; return; }
        }
        chk.disabled = true;
        try {
          const ok = await saveSettingPatch({ allowRemoteCdp: chk.checked }, chk.checked ? 'Remote CDP enabled' : 'Remote CDP disabled');
          if (!ok) chk.checked = !chk.checked;
        } finally {
          chk.disabled = false;
        }
      });
      $('pw-stealth-select')?.addEventListener('change', async (ev) => {
        const sel = ev.target;
        if (!(sel instanceof HTMLSelectElement)) return;
        const prev = (state && state.settings && state.settings.stealthPreset) || 'standard';
        sel.disabled = true;
        try {
          const ok = await saveSettingPatch({ stealthPreset: sel.value }, 'Updated stealth preset to ' + sel.value);
          if (!ok) sel.value = prev;
        } finally {
          sel.disabled = false;
        }
      });
      $('pw-profile-select')?.addEventListener('change', async (ev) => {
        const sel = ev.target;
        if (!(sel instanceof HTMLSelectElement)) return;
        const prev = (state && state.settings && state.settings.browserProfileName) || 'default';
        const name = sel.value || 'default';
        if (name === prev) return;
        const pwRunning = state && state.playwright && state.playwright.status === 'running';
        if (pwRunning) {
          const okConfirm = await window.lmcpConfirm({
            title: 'Switch Browser Profile',
            message: 'Switching to profile "' + name + '" will restart the active browser process. Continue?',
            confirmLabel: 'Switch & Restart',
            cancelLabel: 'Cancel',
          });
          if (!okConfirm) { sel.value = prev; return; }
        }
        const delBtn = $('btn-pw-profile-delete');
        if (delBtn) delBtn.disabled = name === 'default';
        sel.disabled = true;
        try {
          const ok = await saveSettingPatch({ browserProfileName: name }, 'Switched browser profile to ' + name);
          if (!ok) {
            sel.value = prev;
            if (delBtn) delBtn.disabled = prev === 'default';
          }
        } finally {
          sel.disabled = false;
        }
      });
      $('btn-pw-profile-create')?.addEventListener('click', async () => {
        const btn = $('btn-pw-profile-create');
        const input = $('pw-profile-new-name');
        const engSel = $('pw-engine-select');
        const name = input instanceof HTMLInputElement ? input.value.trim().toLowerCase() : '';
        if (!name) {
          showToast('Enter a profile name (lowercase letters, digits, hyphens, underscores).', { type: 'error' });
          return;
        }
        if (btn) btn.disabled = true;
        try {
          const res = await apiPost('/api/browser/profiles', { engine: engSel ? engSel.value : 'chrome', name });
          if (input instanceof HTMLInputElement) input.value = '';
          showToast('Created profile "' + (res.name || name) + '"', { type: 'success' });
          await refreshProfiles(engSel ? engSel.value : 'chrome');
        } catch (err) {
          showToast('Create profile failed: ' + err.message, { type: 'error' });
        } finally {
          if (btn) btn.disabled = false;
        }
      });
      $('btn-pw-profile-delete')?.addEventListener('click', async () => {
        const btn = $('btn-pw-profile-delete');
        const profSel = $('pw-profile-select');
        const engSel = $('pw-engine-select');
        const name = profSel instanceof HTMLSelectElement ? profSel.value : 'default';
        if (!name || name === 'default') return;
        const confirmed = await window.lmcpConfirm({
          title: 'Delete Browser Profile',
          message: 'Delete named profile "' + name + '" and its saved browser data?',
          confirmLabel: 'Delete Profile',
          cancelLabel: 'Cancel',
          danger: true,
        });
        if (!confirmed) return;
        if (btn) btn.disabled = true;
        try {
          const engine = engSel ? engSel.value : 'chrome';
          await apiPost('/api/browser/profiles/delete', { engine, name });
          showToast('Deleted profile "' + name + '"', { type: 'success' });
          await refreshProfiles(engine);
        } catch (err) {
          showToast('Delete profile failed: ' + err.message, { type: 'error' });
        } finally {
          if (btn) btn.disabled = !(profSel instanceof HTMLSelectElement && profSel.value && profSel.value !== 'default');
        }
      });
      $('btn-pw-launch-cdp')?.addEventListener('click', async () => {
        const btn = $('btn-pw-launch-cdp');
        const hint = $('pw-cdp-hint');
        if (btn) btn.disabled = true;
        try {
          const data = await apiPost('/api/browser/launch-cdp', { port: 9222 });
          if (hint) {
            hint.hidden = false;
            hint.textContent = data.launched
              ? 'Launched CDP browser at ' + data.endpoint + ' (PID ' + (data.pid || '—') + ').'
              : (data.warning || '') + ' ' + (data.command || '');
          }
          if (data.launched) {
            showToast('Launched local Chrome for CDP at ' + data.endpoint, { type: 'success' });
            const switchNow = await window.lmcpConfirm({
              title: 'Attach via CDP?',
              message: 'Local Chrome launched at ' + data.endpoint + '. Switch browserMode to CDP and attach now?',
              confirmLabel: 'Attach CDP',
              cancelLabel: 'Not Now',
            });
            if (switchNow) {
              await saveSettingPatch({ browserMode: 'cdp', cdpEndpoint: data.endpoint }, 'Attached to CDP ' + data.endpoint);
            }
          } else {
            showToast(data.warning || 'No local Chrome binary found.', { type: 'error' });
          }
        } catch (err) {
          showToast('Launch CDP failed: ' + err.message, { type: 'error' });
        } finally {
          if (btn) btn.disabled = false;
        }
      });

      $('pw-storage-state-select')?.addEventListener('change', async (ev) => {
        const sel = ev.target;
        if (!(sel instanceof HTMLSelectElement)) return;
        const prev = (state && state.settings && state.settings.storageStateName) || '';
        const name = sel.value || null;
        const expBtn = $('btn-pw-storage-state-export');
        const delBtn = $('btn-pw-storage-state-delete');
        if (expBtn) expBtn.disabled = !name;
        if (delBtn) delBtn.disabled = !name;
        sel.disabled = true;
        try {
          const ok = await saveSettingPatch({ storageStateName: name }, name ? 'Selected session state ' + name : 'Cleared active session state');
          if (!ok) {
            sel.value = prev;
            if (expBtn) expBtn.disabled = !prev;
            if (delBtn) delBtn.disabled = !prev;
          }
        } finally {
          sel.disabled = false;
        }
      });
      $('btn-pw-storage-state-import')?.addEventListener('click', () => {
        const fileEl = $('pw-storage-state-file');
        if (fileEl instanceof HTMLInputElement) {
          fileEl.value = '';
          fileEl.click();
        }
      });
      $('pw-storage-state-file')?.addEventListener('change', async (ev) => {
        const input = ev.target;
        if (!(input instanceof HTMLInputElement) || !input.files || !input.files[0]) return;
        const file = input.files[0];
        const importBtn = $('btn-pw-storage-state-import');
        try {
          if (file.size > 5 * 1024 * 1024) {
            showToast('Session state file exceeds 5 MB limit.', { type: 'error' });
            return;
          }
          const defaultName = String(file.name || 'session')
            .replace(/\\.json$/i, '')
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 48) || 'session';
          const stateName = await window.lmcpPrompt({
            title: 'Import Session State',
            message: 'Enter a name for this saved Playwright storageState (lowercase letters, digits, hyphens, underscores):',
            defaultValue: defaultName,
            confirmLabel: 'Import',
            cancelLabel: 'Cancel',
          });
          if (!stateName || !stateName.trim()) return;
          if (importBtn) importBtn.disabled = true;
          const text = await file.text();
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('File must contain a JSON object.');
          }
          const engSel = $('pw-engine-select');
          const engine = engSel ? engSel.value : 'chrome';
          await apiPost('/api/browser/storage-states/import', { engine, name: stateName.trim().toLowerCase(), state: parsed });
          showToast('Imported session state "' + stateName.trim().toLowerCase() + '"', { type: 'success' });
          await refreshStorageStates(engine);
        } catch (err) {
          showToast('Import session state failed: ' + err.message, { type: 'error' });
        } finally {
          if (importBtn) importBtn.disabled = false;
          input.value = '';
        }
      });
      $('btn-pw-storage-state-export')?.addEventListener('click', async () => {
        const btn = $('btn-pw-storage-state-export');
        const stSel = $('pw-storage-state-select');
        const engSel = $('pw-engine-select');
        const name = stSel instanceof HTMLSelectElement ? stSel.value : '';
        if (!name) return;
        const engine = engSel ? engSel.value : 'chrome';
        if (btn) btn.disabled = true;
        try {
          const r = await fetch('/api/browser/storage-states/export?engine=' + encodeURIComponent(engine) + '&name=' + encodeURIComponent(name), { credentials: 'same-origin' });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.state) throw new Error(data.error || ('HTTP ' + r.status));
          const blob = new Blob([JSON.stringify(data.state, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = engine + '-' + name + '-storage-state.json';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          showToast('Exported session state "' + name + '"', { type: 'success' });
        } catch (err) {
          showToast('Export session state failed: ' + err.message, { type: 'error' });
        } finally {
          if (btn) btn.disabled = !(stSel instanceof HTMLSelectElement && stSel.value);
        }
      });
      $('btn-pw-storage-state-delete')?.addEventListener('click', async () => {
        const btn = $('btn-pw-storage-state-delete');
        const stSel = $('pw-storage-state-select');
        const engSel = $('pw-engine-select');
        const name = stSel instanceof HTMLSelectElement ? stSel.value : '';
        if (!name) return;
        const confirmed = await window.lmcpConfirm({
          title: 'Delete Session State',
          message: 'Delete saved session state "' + name + '"?',
          confirmLabel: 'Delete',
          cancelLabel: 'Cancel',
          danger: true,
        });
        if (!confirmed) return;
        if (btn) btn.disabled = true;
        try {
          const engine = engSel ? engSel.value : 'chrome';
          await apiPost('/api/browser/storage-states/delete', { engine, name });
          showToast('Deleted session state "' + name + '"', { type: 'success' });
          await refreshStorageStates(engine);
        } catch (err) {
          showToast('Delete session state failed: ' + err.message, { type: 'error' });
        } finally {
          if (btn) btn.disabled = !(stSel instanceof HTMLSelectElement && stSel.value);
        }
      });

      window.addEventListener('lmcp:view-refreshed', () => {
        if (state) renderState();
      });

      connectEvents();
      loadInitial().catch((err) => showToast('Init error: ' + err.message, { type: 'error' }));
    })();
  </script>`;

  return renderDashboardShell({
    title: 'Local Browser',
    activeId: 'browser',
    navItems: resolvedNavItems,
    paused: Boolean(opts?.paused),
    topbarActionsHtml,
    bodyHtml,
    scriptHtml,
  });
}
