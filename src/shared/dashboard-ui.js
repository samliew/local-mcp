// @ts-check
import { getVersionedAssetUrl } from './static-assets.js';
import { ICONS } from './dashboard-icons.js';
import { COPY_ICON_SVG, escapeHtml, renderDashboardShell } from './dashboard-shell.js';
import {
  renderAuditSection,
  renderReopenSetupButton,
  renderScreenshotGalleryClientScript,
  renderScreenshotGallerySectionHtml,
  renderSecurityPostureCardHtml,
  renderServiceStatusCardHtml,
  renderSetupSection,
  renderTelemetrySection,
  renderTelemetrySparklineHtml,
  renderTaskAgentSectionHtml,
  renderToolsetProfileControlHtml,
  sectionOpenAttr,
} from './service-dashboard-helpers.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from './tool-descriptions.js';

/**
 * Renders the self-contained loopback-only operator dashboard HTML (zero build step).
 *
 * @param {import('./dashboard-shell.js').DashboardNavItem[]} [navItems]
 * @param {{
 *   paused?: boolean,
 *   advancedMode?: boolean,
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
 *     dashboardAdvancedMode?: boolean,
 *     dashboardSetupDismissedPages?: Record<string, boolean>,
 *     dashboardCollapsedSections?: Record<string, boolean>,
 *     services?: { browser?: { readOnly?: boolean, toolsetProfile?: string } },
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

  const _browserToolDescriptions = Object.fromEntries(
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
  const browserToolsetProfile = s.services?.browser?.toolsetProfile === 'compact' ? 'compact' : 'full';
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

    ${renderTelemetrySection({
      sectionId: 'sec-telemetry',
      collapsedMap: collapsedSections,
      totalRequests: 0,
      totalRequestsId: 'tel-total-requests',
      totalRequestsSub: { id: 'tel-outcomes', text: 'Allowed: 0 • Err: 0 • Blk: 0 • 429: 0' },
      sampleCount: 0,
      p50Ms: 0,
      p95Ms: 0,
      latencyId: 'tel-latency',
      latencySub: { id: 'tel-stability', text: 'Cancelled: 0 • Restarts: 0' },
      topToolsId: 'tel-tools',
      metrics: [
        {
          label: 'MCP Sessions',
          value: '0 active',
          id: 'tel-mcp-sessions',
          sub: { id: 'tel-mcp-sessions-detail', text: 'Auto-recovered: 0' },
        },
        {
          label: 'Total Bandwidth Saved',
          value: '0 KB',
          id: 'tel-saved',
          sub: { id: 'tel-saved-detail', text: 'HTTP: 0 KB (0%) • Shots: 0 (0 KB)' },
        },
        {
          label: 'Task Agent Runs',
          value: '0 runs',
          id: 'tel-agent',
          sub: { id: 'tel-agent-detail', text: 'Fast: 0 • Recipe: 0 • LLM: 0 • Vis: 0 • H/O: 0' },
        },
      ],
    })}
    ${renderTelemetrySparklineHtml({
      id: 'browser-request-latency',
      title: 'Request Latency',
      unit: ' ms',
      values: (Array.isArray(/** @type {any} */ (opts)?.audit) ? /** @type {any} */ (opts).audit : [])
        .map((/** @type {any} */ a) => Number(a?.durationMs))
        .filter((/** @type {number} */ n) => Number.isFinite(n) && n >= 0)
        .slice(-30),
    })}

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
          <div class="browser-profile-bar" data-browser-dedicated-view="true" aria-label="${escapeHtml('Local Browser Toolset Profile')}">${renderToolsetProfileControlHtml(
            {
              serviceId: 'browser',
              currentProfile: browserToolsetProfile,
              disabled: effectiveReadOnly,
            }
          )}</div>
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
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-block-ads">
                      <span class="toggle-title">Block Ads &amp; Trackers</span>
                      <span class="switch"><input id="set-block-ads" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Filters common ad/analytics hosts in managed browser contexts (Bridge-attached tabs untouched).</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-block-heavy">
                      <span class="toggle-title">Block Heavy Resources in Text Mode</span>
                      <span class="switch"><input id="set-block-heavy" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Drops images, media, and fonts during text-only extraction runs.</div>
                  </div>
                  <div class="toggle-field danger-state">
                    <label class="toggle-row" for="set-cap-eval">
                      <span class="toggle-title">Allow JavaScript Evaluation (<code>eval</code>)</span>
                      <span class="switch"><input id="set-cap-eval" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Enables <code>browser_evaluate</code> and <code>browser_run_code_unsafe</code> (OFF by default).</div>
                  </div>
                  <div class="toggle-field danger-state">
                    <label class="toggle-row" for="set-cap-storage-write">
                      <span class="toggle-title">Allow Storage Writes (<code>storageWrite</code>)</span>
                      <span class="switch"><input id="set-cap-storage-write" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Allows mutating cookies, localStorage, or sessionStorage (OFF by default).</div>
                  </div>
                  <div class="toggle-field danger-state">
                    <label class="toggle-row" for="set-cap-upload">
                      <span class="toggle-title">Allow File Uploads (<code>upload</code>)</span>
                      <span class="switch"><input id="set-cap-upload" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Enables <code>browser_file_upload</code> and <code>browser_drop</code> (OFF by default).</div>
                  </div>
                  <div class="toggle-field danger-state">
                    <label class="toggle-row" for="set-cap-all-tabs">
                      <span class="toggle-title">Allow Pre-Existing User Tabs (<code>allTabs</code>)</span>
                      <span class="switch"><input id="set-cap-all-tabs" type="checkbox" role="switch" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">In Bridge mode, lets agents view/control tabs they did not open (OFF by default).</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <label for="set-blocked">Blocked Domains (comma-separated, supports *.example.com)</label>
                <input id="set-blocked" type="text" placeholder="*.bank.com, 1password.com" />
                <label for="set-allowed" class="mt-6">Allowed Domains Allowlist (blank = allow all non-blocked)</label>
                <input id="set-allowed" type="text" placeholder="example.com, *.github.com" />
                <label for="set-adblock-bypass" class="mt-6">Ad-Block Bypass Domains (comma-separated; never bypasses SSRF)</label>
                <input id="set-adblock-bypass" type="text" placeholder="news.example.com, *.publisher.org" />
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
            <details class="sec-details mt-10" data-section-id="sec-browser-engine-controls" data-advanced-only="true">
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
              </div>
              <div class="mt-10" id="browser-recent-traces-wrap">
                <div class="subpanel-title">Recent Task Traces (Learn Once, Replay Deterministically)</div>
                <div class="field-desc">Export completed <code>browser_run_task</code> traces as parameterized <code>browser_batch_steps</code> recipes or <code>Local Automation</code> YAML DAG workflows.</div>
                <div id="browser-recent-traces" class="mt-8"><span class="meta">No completed task traces captured yet.</span></div>
                <pre id="browser-trace-export-preview" class="mono mt-8" hidden></pre>
              </div>
              <div class="mt-10" id="browser-active-sessions-wrap">
                <div class="subpanel-title">Active Browser Sessions</div>
                <div class="field-desc">Explicit multi-agent session handles created via <code>browser_session_new</code> (plus the implicit <code>default</code> session).</div>
                <div id="browser-active-sessions" class="mt-8"><span class="meta">Loading sessions...</span></div>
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
  <script src="${getVersionedAssetUrl('/assets/browser-dashboard.bundle.js')}" data-idiomorph-ignore="true"></script>`;

  return renderDashboardShell({
    title: 'Local Browser',
    activeId: 'browser',
    navItems: resolvedNavItems,
    paused: Boolean(opts?.paused),
    advancedMode: Boolean(opts?.advancedMode ?? s.dashboardAdvancedMode),
    topbarActionsHtml,
    bodyHtml,
    scriptHtml,
  });
}
