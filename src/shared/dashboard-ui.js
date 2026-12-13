// @ts-check
import { COPY_ICON_SVG, renderDashboardShell } from './dashboard-shell.js';
import { renderFallbackOrderListsHtml, TASK_AGENT_FALLBACK_CLIENT_JS } from './service-dashboard-helpers.js';

/**
 * Renders the self-contained loopback-only operator dashboard HTML (zero build step).
 *
 * @param {import('./dashboard-shell.js').DashboardNavItem[]} [navItems]
 * @returns {string}
 */
export function renderDashboardHtml(navItems) {
  const resolvedNavItems =
    Array.isArray(navItems) && navItems.length > 0
      ? navItems
      : [
          { id: 'shared', label: 'Local MCP (Shared)', href: '/' },
          { id: 'browser', label: 'Local Browser', href: '/browser' },
          { id: 'folder', label: 'Local Folder', href: '/folder' },
        ];

  const topbarActionsHtml = `
    <button type="button" id="btn-reopen-setup" class="btn" style="display:none;">Show Setup Guide</button>
  `;

  const bodyHtml = `
    <section id="sec-setup" class="card setup-card">
      <div class="row setup-header">
        <div>
          <span class="summary-left">Getting Started — Setup Guide</span>
          <span id="setup-progress" class="pill" style="margin-left:8px;">0 / 5</span>
          <div class="muted" style="margin-top:2px;">Complete these steps to get the best experience from Local MCP.</div>
        </div>
        <button type="button" id="btn-dismiss-setup" class="btn" data-tooltip="Hide the Setup Guide (re-open anytime from the header).">Close Setup Guide</button>
      </div>
      <div id="setup-steps-list" class="setup-steps"></div>
    </section>

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-overview" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            <div class="card overview-card">
              <h2>Security Posture</h2>
              <div class="metric" id="browser-sec-posture">—</div>
              <div class="meta" id="browser-sec-meta">SSRF Guard: ON • Approvals: OFF</div>
              <div class="controls">
                <button type="button" id="btn-readonly" class="btn" data-tooltip="Toggle Read-Only mode for Local Browser (blocks clicks, typing, uploads, and JS eval).">Read-Only: OFF</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Service Status</h2>
              <div class="metric" id="browser-svc-status">—</div>
              <div class="meta">Endpoint: <span class="mono">/browser/mcp</span></div>
              <div class="controls">
                <button type="button" id="btn-browser-toggle" class="btn danger" data-enabled="false" data-tooltip="Enable or disable the Local Browser MCP service.">Disable</button>
                <button type="button" id="btn-browser-quick-restart" class="btn" data-tooltip="Reload Local Browser handler without restarting the daemon.">Quick Restart</button>
                <button type="button" id="btn-browser-full-restart" class="btn" data-tooltip="Fully stop and restart the Local Browser process.">Full Restart</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Playwright MCP</h2>
              <div class="metric" id="pw-status">—</div>
              <div class="meta" id="pw-meta">127.0.0.1:—</div>
              <div class="field-desc" id="pw-mode-note" style="margin-top:6px;">Auto-detects the Playwright MCP Bridge extension; falls back to a managed browser window (profile) if not installed.</div>
              <div class="controls">
                <a class="btn primary" id="btn-install-bridge" href="https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm" target="_blank" rel="noopener noreferrer" data-tooltip="Install the Chrome/Edge Playwright Bridge extension to reuse existing browser logins.">Install Bridge Extension ↗</a>
                <button type="button" id="btn-restart-pw" class="btn" data-tooltip="Restart the @playwright/mcp browser process.">Restart Playwright</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Task Agent (LLM)</h2>
              <div class="metric" id="agent-status">—</div>
              <div class="meta" id="agent-meta">Scanning local &amp; cloud runners...</div>
              <div class="controls">
                <button type="button" id="btn-agent-probe" class="btn primary" data-tooltip="Re-scan local LLM runners (Ollama, LM Studio, etc.) and cloud providers.">Re-scan Runners</button>
                <button type="button" id="btn-agent-test" class="btn" data-tooltip="Send a quick test prompt to verify the active LLM provider.">Test LLM</button>
              </div>
              <div id="agent-test-result" class="inline-test-result" role="status">
                <span id="agent-test-result-text"></span>
                <button type="button" id="btn-close-test-result" class="inline-test-close" aria-label="Dismiss test result">×</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Synthetic MCP Tools</h2>
              <div class="metric" id="synthetic-tools-count">—</div>
              <div class="meta" id="synthetic-tools-meta">Injected into tools/list</div>
              <div id="synthetic-tools-list" class="synthetic-tools-list"></div>
            </div>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-telemetry" class="card section">
      <details class="sec-details" data-section-id="sec-telemetry" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Telemetry</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0" style="grid-template-columns:repeat(auto-fit, minmax(160px, 1fr));">
            <div>
              <div class="meta">Total Requests</div>
              <div class="metric" id="tel-total-requests">0</div>
              <div class="meta" id="tel-outcomes">Allowed: 0 • Err: 0 • Blk: 0 • 429: 0</div>
            </div>
            <div>
              <div class="meta">Latency (p50 / p95)</div>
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
              <div class="meta">Top MCP Tools</div>
              <div id="tel-tools" class="tool-chips"><span class="meta">No tool calls yet</span></div>
            </div>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-screenshots" class="card section">
      <details class="sec-details" data-section-id="sec-screenshots" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Screenshots</span>
          <div class="controls no-toggle" style="margin:0;">
            <button type="button" id="btn-clear-shots" class="btn" data-tooltip="Clear all captured screenshots from the live gallery.">Clear Gallery</button>
          </div>
        </summary>
        <div class="sec-body">
          <div id="shots-empty" class="meta">No screenshots captured yet. When an AI calls browser_take_screenshot, optimized previews appear here.</div>
          <div id="shots-strip" class="shots-strip"></div>
        </div>
      </details>
    </div>

    <div id="sec-connector" class="card section">
      <details class="sec-details" data-section-id="sec-connector" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Connection</span>
        </summary>
        <div class="sec-body">
          <div class="split">
            <div>
              <div class="url-row">
                <div class="url-label">Public MCP (HTTP)</div>
                <div class="url-val" id="url-public-mcp">—</div>
                <button type="button" class="btn btn-icon" aria-label="Copy Public MCP URL" data-copy="publicMcp" data-tooltip="Copy the full Public MCP (HTTP) URL to clipboard.">${COPY_ICON_SVG}</button>
              </div>
              <div class="url-row">
                <div class="url-label">Public SSE (Legacy)</div>
                <div class="url-val" id="url-public-sse">—</div>
                <button type="button" class="btn btn-icon" aria-label="Copy Public SSE URL" data-copy="publicSse" data-tooltip="Copy the full Public SSE (Legacy) URL to clipboard.">${COPY_ICON_SVG}</button>
              </div>
              <div class="url-row">
                <div class="url-label">Local MCP (Loopback)</div>
                <div class="url-val" id="url-local-mcp">—</div>
                <button type="button" class="btn btn-icon" aria-label="Copy Local MCP URL" data-copy="localMcp" data-tooltip="Copy the full Local MCP loopback URL to clipboard.">${COPY_ICON_SVG}</button>
              </div>
              <div class="meta" id="mounts-meta"></div>

              <div class="tabs" aria-label="Copy client configuration snippets">
                <button type="button" class="btn" data-snippet="web" data-tooltip="Copy setup instructions for Claude Web / ChatGPT.">Claude Web / ChatGPT</button>
                <button type="button" class="btn" data-snippet="desktop" data-tooltip="Copy mcpServers JSON snippet for Claude Desktop.">Claude Desktop</button>
                <button type="button" class="btn" data-snippet="cursor" data-tooltip="Copy MCP configuration snippet for Antigravity, Cursor, or Windsurf.">Antigravity / Cursor / Windsurf</button>
                <button type="button" class="btn" data-snippet="curl" data-tooltip="Copy a cURL command to test this MCP endpoint.">cURL</button>
              </div>
            </div>
            <div class="qr-box">
              <img id="qr-img" alt="Public MCP QR Code" style="display:none;" />
              <div id="qr-placeholder" class="qr-placeholder" role="button" tabindex="0" aria-label="Click to reveal QR code for 30 seconds" data-tooltip="Click to reveal the QR code for 30 seconds.">
                Token hidden<br />Click to show (30s)
              </div>
              <div id="qr-caption" class="qr-caption">Scan for Public MCP URL</div>
            </div>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-security" class="card section">
      <details class="sec-details" data-section-id="sec-security" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="subpanel" style="border-top:0;margin-top:0;padding-top:0;">
            <div class="subpanel-title">Access, Network &amp; Funnel Guardrails</div>
            <div class="settings-grid">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-readonly">
                      <span class="toggle-title">Read-Only Mode</span>
                      <span class="switch"><input id="set-readonly" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Blocks mutating Playwright actions (clicks, typing, uploads, JS eval) and hides them from tools/list.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-ssrf">
                      <span class="toggle-title">Block Internal / SSRF URLs</span>
                      <span class="switch"><input id="set-ssrf" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Prevents navigation to localhost, 127.0.0.1, private RFC1918 networks, *.ts.net, and file:// URLs.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-approval">
                      <span class="toggle-title">Interactive Approval Queue</span>
                      <span class="switch"><input id="set-approval" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Pauses high-risk tool calls until you manually approve or deny them from this dashboard.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <label for="set-blocked">Blocked Domains (comma-separated, supports *.example.com)</label>
                <input id="set-blocked" type="text" placeholder="*.bank.com, 1password.com" />
                <label for="set-allowed" style="margin-top:6px;">Allowed Domains Allowlist (blank = allow all non-blocked)</label>
                <input id="set-allowed" type="text" placeholder="example.com, *.github.com" />
                <label for="set-approval-tools" style="margin-top:6px;">High-Risk Tools Requiring Approval (comma-separated)</label>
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
                      <span class="toggle-title">Optimize Screenshots with sharp</span>
                      <span class="switch"><input id="set-shot-opt" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Resizes and compresses PNG screenshots to JPEG/WebP to reduce bandwidth and token usage.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-session-rec">
                      <span class="toggle-title">Transparent Stale-Session Auto-Recovery</span>
                      <span class="switch"><input id="set-session-rec" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Automatically re-initializes and replays requests if an MCP client session expires.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-autorestart">
                      <span class="toggle-title">Auto-Restart Playwright MCP</span>
                      <span class="switch"><input id="set-autorestart" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Automatically restarts @playwright/mcp with exponential backoff if the browser process crashes.</div>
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
                      <span class="switch"><input id="set-pw-ignore-roots" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Prevents @playwright/mcp from stalling 60s waiting on unanswered roots/list requests from cloud clients.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-pw-block-sw">
                      <span class="toggle-title">Block Service Workers (--block-service-workers)</span>
                      <span class="switch"><input id="set-pw-block-sw" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Blocks page service workers from caching or intercepting network requests across navigations.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-pw-background">
                      <span class="toggle-title">Background Tabs (--background)</span>
                      <span class="switch"><input id="set-pw-background" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">In extension mode, keeps controlled tabs from activating or stealing window focus.</div>
                  </div>
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-pw-no-tab-group">
                      <span class="toggle-title">Disable Tab Grouping (--no-tab-group)</span>
                      <span class="switch"><input id="set-pw-no-tab-group" type="checkbox" /><span class="slider"></span></span>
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
                <label for="set-pw-redact" style="margin-top:6px;">Redact URL Params (comma-separated)</label>
                <input id="set-pw-redact" type="text" data-save-on-change-only="true" placeholder="access_token,code,token,key,secret" />
                <label for="set-pw-ext-token" style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-top:6px;">
                  <span>Extension Token</span>
                  <span id="pw-ext-token-status" class="mono" style="font-size:12px;color:var(--muted);white-space:nowrap;flex-shrink:0;">NOT SET</span>
                </label>
                <div class="row" style="gap:6px;align-items:center;">
                  <input id="set-pw-ext-token" type="password" autocomplete="off" data-no-autosave="true" placeholder="Paste PLAYWRIGHT_MCP_EXTENSION_TOKEN" style="flex:1;min-width:0;" />
                  <button type="button" class="btn" id="btn-clear-pw-ext-token" hidden data-tooltip="Clear saved Playwright extension token">Clear</button>
                </div>
                <div class="field-desc">In extension mode, bypasses the browser extension "Allow" approval prompt.</div>
              </div>
            </div>
          </div>

          <div id="browser-tool-toggles" style="margin-top:12px;"></div>
        </div>
      </details>
    </div>

    <div id="sec-agent" class="card section">
      <details class="sec-details" data-section-id="sec-agent" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Task Agent</span>
        </summary>
        <div class="sec-body">
          <div class="settings-grid">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-agent-enabled">
                    <span class="toggle-title">Enable browser_run_task MCP Tool</span>
                    <span class="switch"><input id="set-agent-enabled" type="checkbox" /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Exposes the autonomous browser task sub-agent tool to connected MCP clients.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-agent-fallback">
                    <span class="toggle-title">Auto-Fallback to Cloud on Local Failure/Offline</span>
                    <span class="switch"><input id="set-agent-fallback" type="checkbox" /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Automatically fails over to enabled cloud providers when local runners are offline or return an error.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-agent-vision">
                    <span class="toggle-title">Vision Screenshot Fallback for Sparse Pages</span>
                    <span class="switch"><input id="set-agent-vision" type="checkbox" /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Captures a compressed screenshot for the LLM when a page's accessibility tree is sparse.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="grid-3col">
                <div>
                  <label for="set-agent-steps">Max Steps</label>
                  <input id="set-agent-steps" type="number" min="1" max="30" />
                </div>
                <div>
                  <label for="set-agent-timeout">Task Timeout (s)</label>
                  <input id="set-agent-timeout" type="number" min="10" max="600" />
                </div>
                <div>
                  <label for="set-agent-llm-timeout">LLM Timeout (s)</label>
                  <input id="set-agent-llm-timeout" type="number" min="3" max="120" />
                </div>
              </div>
              <div style="margin-top:8px;">
                <label for="set-humanize-mode">Behavioral Humanize Mode</label>
                <select id="set-humanize-mode">
                  <option value="careful">Careful (Slower + Typo Simulation + Notch Scroll)</option>
                  <option value="default">Default (Natural Cadence + Notch Scroll)</option>
                  <option value="off">Off (Fastest, No Delays)</option>
                </select>
                <div class="field-desc">Applies human-like typing cadence, click aim delays, and notch-based wheel scrolling to browser_run_task, browser_batch_steps, and browser_scroll_capture.</div>
              </div>
            </div>
          </div>

          ${renderFallbackOrderListsHtml()}
          <div class="field-desc">Manage enabled providers, models, and API keys in <a href="/#sec-shared-providers">Shared → Local &amp; Cloud LLM Providers</a>.</div>
        </div>
      </details>
    </div>

    <div id="sec-audit" class="card section">
      <details class="sec-details" data-section-id="sec-audit" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Audit Log</span>
        </summary>
        <div class="sec-body">
          <div class="controls audit-controls">
            <input id="search-audit" type="text" aria-label="Search audit log" placeholder="Search tool, args, IP..." class="w-auto search-input" />
            <select id="filter-outcome" aria-label="Filter outcome" class="w-auto">
              <option value="all">All outcomes</option>
              <option value="allowed">Allowed</option>
              <option value="denied">Denied (403)</option>
              <option value="policy_blocked">Policy Blocked</option>
              <option value="approval_denied">Approval Denied</option>
              <option value="rate_limited">Rate-limited (429)</option>
              <option value="paused">Paused (503)</option>
              <option value="error">Errors</option>
            </select>
            <a class="btn" href="/api/audit/export?format=jsonl" data-tooltip="Download the audit log as JSON Lines.">Export JSONL</a>
            <a class="btn" href="/api/audit/export?format=csv" data-tooltip="Download the audit log as CSV.">Export CSV</a>
            <button type="button" id="btn-clear-audit" class="btn danger" data-tooltip="Clear all entries from the audit log view.">Clear Log</button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Outcome</th>
                  <th>Status</th>
                  <th>Client IP</th>
                  <th>Transport</th>
                  <th>RPC Method / Tool</th>
                  <th>Args / Note</th>
                  <th>Latency</th>
                </tr>
              </thead>
              <tbody id="audit-tbody">
                <tr><td colspan="8" class="audit-empty-cell">No requests recorded yet.</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>
  <div id="lightbox" class="lightbox" role="dialog" aria-modal="true" aria-label="Screenshot preview">
    <button type="button" id="lightbox-close" class="lightbox-close" aria-label="Close screenshot preview">×</button>
    <img id="lightbox-img" alt="Zoomed screenshot" />
  </div>
  `;

  const scriptHtml = `<script>
    (() => {
      let state = null;
      let auditEntries = [];
      let pendingApprovals = [];
      let screenshots = [];
      let revealToken = false;
      let qrRevealUntil = 0;
      let qrRevealTimer = null;
      let lastQrUrl = '';
      let lastShotsKey = '';
      let lastApprovalsKey = '';
      let lastSetupKey = '';
      let lastSyntheticToolsKey = '';
      let lastBrowserToolsKey = '';
      const autoSaveTimers = {};

      const $ = (id) => document.getElementById(id);
      const ALLOWED_OUTCOMES = new Set(['allowed', 'denied', 'policy_blocked', 'approval_denied', 'rate_limited', 'paused', 'error']);
      const BRIDGE_EXT_URL = 'https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm';

      function getSetupSteps() {
        const ts = state?.tailscale || {};
        const pw = state?.playwright || {};
        const port = ts.httpsPort || state?.settings?.funnelHttpsPort || 8443;
        const mountPath = ts.funnelPath ?? state?.settings?.funnelPath ?? '/browser';
        const proxyPort = state?.proxy?.port || 8932;
        const funnelCmd = 'tailscale funnel --bg --yes --https=' + port + (mountPath ? ' --set-path=' + mountPath : '') + ' http://127.0.0.1:' + proxyPort;

        let funnelActionHtml = '<button type="button" class="btn primary" data-setup-action="enable-funnel">Enable Funnel Now (One-Click)</button>';
        if (ts.active) {
          funnelActionHtml = '<span class="pill allowed">PUBLIC (ON)</span><a class="btn" href="#sec-overview">View Status</a>';
        } else if (ts.conflict) {
          funnelActionHtml = '<span class="pill denied">PORT CONFLICT</span><a class="btn" href="#sec-security">Change Port/Path</a>';
        }

        const pwModePill = pw.browserMode === 'extension'
          ? '<span class="pill allowed">Extension Active</span>'
          : '<span class="pill rate_limited">Profile Fallback</span>';

        return [
          {
            id: 'install_extension',
            title: '1. Install Bridge Extension',
            steps: [
              'Open the Chrome Web Store and install <strong>Playwright MCP Bridge</strong> (' + pwModePill + ').',
              'Pin the extension in Chrome/Edge and keep a browser window open to reuse your active logins.',
              'Click <strong>Restart Playwright</strong> below after installing so it switches to <span class="setup-code">extension</span> mode (or skip to use the managed chrome-profile window).',
            ],
            actionHtml:
              (pw.browserMode === 'extension'
                ? '<span class="pill allowed">Installed</span>'
                : '<a class="btn primary" href="' + BRIDGE_EXT_URL + '" target="_blank" rel="noopener noreferrer">Open Web Store ↗</a>')
              + '<button type="button" class="btn" data-setup-action="restart-pw">Restart Playwright</button>',
          },
          {
            id: 'setup_funnel',
            title: '2. Setup Tailscale Funnel (:' + escapeHtml(port) + ')',
            steps: [
              'Install Tailscale and sign in (<span class="setup-code">tailscale up</span>) on this machine.',
              'In the Tailscale Admin Console, enable <strong>HTTPS Certificates</strong> (DNS tab) and grant <span class="setup-code">funnel</span> in <strong>Access Controls</strong> (<span class="setup-code">nodeAttrs</span>).',
              'Click <strong>Enable Funnel Now</strong> below for one-click setup, or run: <span class="setup-code">' + escapeHtml(funnelCmd) + '</span>',
              'Port <span class="setup-code">' + escapeHtml(port) + '</span> keeps OAuth discovery isolated from other services on <span class="setup-code">:443</span>.'
                + (ts.conflict ? ' <strong>Conflict:</strong> ' + escapeHtml(ts.conflict) : ''),
            ],
            actionHtml: funnelActionHtml,
          },
          {
            id: 'copy_connector',
            title: '3. Copy Public MCP URL',
            steps: [
              'Ensure Tailscale Funnel is <strong>PUBLIC (ON)</strong> (or use the Local MCP URL for local-only clients).',
              'Click <strong>Copy MCP URL</strong> below, or open <strong>Connector URLs</strong> for the QR code and Claude Desktop / Cursor / cURL snippets.',
              'Paste the URL into Claude Web (<em>Settings → Connectors</em>), ChatGPT, Antigravity, or Cursor.',
            ],
            actionHtml:
              '<button type="button" class="btn primary" data-setup-action="copy-mcp-url">Copy MCP URL</button>'
              + '<a class="btn" href="#sec-connector">Connector URLs</a>',
          },
          {
            id: 'configure_guardrails',
            title: '4. Review Security Guardrails',
            steps: [
              'Toggle <strong>Read-Only Mode</strong> ON if AI should only read/inspect without clicking or typing.',
              'Keep <strong>Block Internal / SSRF URLs</strong> ON and configure <strong>Blocked</strong> or <strong>Allowed Domains</strong>.',
              'Optionally enable <strong>Interactive Tool Approval</strong> for high-risk actions and <strong>Launch at Windows Startup</strong>.',
            ],
            actionHtml: '<a class="btn" href="#sec-security">Open Guardrails</a>',
          },
          {
            id: 'configure_agent',
            title: '5. Optional: Task Agent (LLM)',
            steps: [
              'Start a local runner (LM Studio / Ollama on <span class="setup-code">127.0.0.1</span>) or add a cloud key in <strong>API Keys</strong>.',
              'Click <strong>Re-scan Runners</strong> below and use <strong>Test LLM</strong> to confirm connectivity.',
              'Drag-and-drop your preferred fallback order in <strong>Task Agent</strong> for autonomous <span class="setup-code">browser_run_task</span>.',
            ],
            actionHtml:
              '<button type="button" class="btn" data-setup-action="probe-agent">Re-scan Runners</button>'
              + '<a class="btn" href="#sec-agent">Task Agent</a>',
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

      function showTestResult(ok, text) {
        const box = $('agent-test-result');
        $('agent-test-result-text').textContent = text;
        box.className = 'inline-test-result show ' + (ok ? 'ok' : 'err');
      }

      $('btn-close-test-result').addEventListener('click', () => {
        $('agent-test-result').classList.remove('show');
      });

      function renderSetupGuide() {
        const s = state?.settings || {};
        const dismissed = Boolean(s.dashboardSetupDismissed);
        const setupCard = $('sec-setup');
        setupCard.classList.toggle('hidden', dismissed);
        const reopenBtn = $('btn-reopen-setup');
        if (reopenBtn) reopenBtn.style.display = dismissed ? '' : 'none';
        const stepStates = s.dashboardSetupSteps || {};
        const steps = getSetupSteps();
        const doneCount = steps.filter((st) => stepStates[st.id] === 'done').length;
        $('setup-progress').textContent = doneCount + ' / ' + steps.length;

        const ts = state?.tailscale || {};
        const pw = state?.playwright || {};
        const sig = JSON.stringify({
          dismissed,
          stepStates,
          tsActive: Boolean(ts.active),
          tsAvail: Boolean(ts.available),
          tsConflict: ts.conflict || null,
          tsPort: ts.httpsPort || s.funnelHttpsPort || 8443,
          tsPath: ts.funnelPath ?? s.funnelPath ?? '/browser',
          proxyPort: state?.proxy?.port || 8932,
          pwMode: pw.browserMode || '',
        });
        if (sig === lastSetupKey) return;
        lastSetupKey = sig;

        const host = $('setup-steps-list');
        host.innerHTML = steps.map((st) => {
          const status = stepStates[st.id] || 'pending';
          const badge = status === 'done' ? '✓ Done' : 'Pending';
          return '<div class="setup-step ' + escapeHtml(status) + '">'
            + '<div>'
            + '<div class="setup-step-title"><span>' + escapeHtml(st.title) + '</span><span class="meta">' + badge + '</span></div>'
            + '<ol class="setup-step-list">' + st.steps.map((item) => '<li>' + item + '</li>').join('') + '</ol>'
            + '</div>'
            + '<div class="setup-step-actions">'
            + st.actionHtml
            + (status !== 'done'
                ? '<button type="button" class="btn success" data-setup-step="' + escapeHtml(st.id) + '" data-setup-val="done">Done</button>'
                : '<button type="button" class="btn" data-setup-step="' + escapeHtml(st.id) + '" data-setup-val="pending">Undo</button>')
            + '</div>'
            + '</div>';
        }).join('');

        host.querySelectorAll('button[data-setup-step]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-setup-step');
            const val = btn.getAttribute('data-setup-val');
            if (!id || !val) return;
            const nextSteps = { ...(state?.settings?.dashboardSetupSteps || {}), [id]: val };
            void saveSettingPatch({ dashboardSetupSteps: nextSteps }, null);
          });
        });

        host.querySelectorAll('button[data-setup-action]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const action = btn.getAttribute('data-setup-action');
            if (action === 'enable-funnel') {
              btn.disabled = true;
              const prevText = btn.textContent;
              btn.textContent = 'Enabling Funnel…';
              try {
                await apiPost('/api/funnel', { enabled: true });
                showToast('Tailscale Funnel enabled!', { type: 'success' });
              } catch (err) {
                showToast('Funnel setup failed: ' + err.message, { type: 'error', durationMs: 12000 });
              } finally {
                btn.disabled = false;
                if (btn.isConnected) btn.textContent = prevText;
              }
            } else if (action === 'restart-pw') {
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
            } else if (action === 'copy-mcp-url') {
              const url = state?.urls?.publicMcp || state?.urls?.localMcp;
              if (!url) {
                showToast('MCP URL not available yet', { type: 'error' });
                return;
              }
              try {
                await navigator.clipboard.writeText(url);
                showToast('Copied MCP URL to clipboard', { type: 'success' });
              } catch {
                showToast('Clipboard blocked; copy from the Shared Dashboard Master Keyring.', { type: 'error' });
              }
            } else if (action === 'probe-agent') {
              btn.disabled = true;
              try {
                showToast('Scanning local & cloud LLM runners...');
                await apiPost('/api/agent/probe');
                showToast('Runner scan complete', { type: 'success' });
              } catch (err) {
                showToast('Probe error: ' + err.message, { type: 'error' });
              } finally {
                btn.disabled = false;
              }
            }
          });
        });
      }

      $('btn-dismiss-setup').addEventListener('click', () => {
        void saveSettingPatch({ dashboardSetupDismissed: true }, 'Setup Guide hidden (re-open anytime from header)');
      });

      $('btn-reopen-setup')?.addEventListener('click', () => {
        void saveSettingPatch({ dashboardSetupDismissed: false }, 'Setup Guide reopened');
      });

      function syncCollapsedSections() {
        const collapsedMap = state?.settings?.dashboardCollapsedSections || {};
        if (typeof window.lmcpInitCollapsibleSections === 'function') {
          window.lmcpInitCollapsibleSections(collapsedMap);
        }
      }

      function maskUrl(url) {
        if (!url) return '— (Funnel hostname unavailable)';
        if (revealToken) return url;
        return url.replace(/(\\/(?:mcp|sse|messages)\\/)([A-Za-z0-9_-]+)/, '$1••••••••••••••••');
      }

      function fmtDuration(ms) {
        if (ms === null || ms === undefined) return 'Disabled';
        const sec = Math.max(0, Math.ceil(ms / 1000));
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return m > 0 ? m + 'm ' + String(s).padStart(2, '0') + 's' : s + 's';
      }

      function escapeHtml(str) {
        return String(str ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function buildSnippetText(kind, mask) {
        const rawUrl = state?.urls?.publicMcp || state?.urls?.localMcp || 'https://<host>.ts.net:8443/browser/mcp/<TOKEN>';
        const url = mask ? maskUrl(rawUrl) : rawUrl;
        if (kind === 'web') {
          return 'Connector URL (Streamable HTTP):\\n' + url;
        }
        if (kind === 'desktop') {
          return JSON.stringify({
            mcpServers: {
              'local-browser': {
                command: 'npx',
                args: ['-y', 'mcp-remote', url],
              },
            },
          }, null, 2);
        }
        if (kind === 'cursor') {
          return JSON.stringify({
            mcpServers: {
              'local-browser': { type: 'http', url },
            },
          }, null, 2);
        }
        return 'curl -sS -X POST "' + url + '" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d \\'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1.0"}}}\\'';
      }

      function fmtBytes(b) {
        const n = Number(b || 0);
        if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB';
        return Math.round(n / 1024) + ' KB';
      }

      let lastLightboxTrigger = null;
      function openLightbox(shotId, triggerEl) {
        lastLightboxTrigger = triggerEl || document.activeElement;
        $('lightbox-img').src = '/api/screenshots/' + encodeURIComponent(shotId);
        $('lightbox').classList.add('show');
        $('lightbox-close')?.focus();
      }
      function closeLightbox() {
        const lb = $('lightbox');
        if (!lb || !lb.classList.contains('show')) return;
        lb.classList.remove('show');
        if (lastLightboxTrigger instanceof HTMLElement) lastLightboxTrigger.focus();
        lastLightboxTrigger = null;
      }

      function renderScreenshots() {
        const strip = $('shots-strip');
        const emptyEl = $('shots-empty');
        if (!screenshots.length) {
          if (emptyEl) emptyEl.style.display = '';
          if (lastShotsKey === '__empty__' && strip.children.length === 0) return;
          lastShotsKey = '__empty__';
          strip.innerHTML = '';
          return;
        }
        if (emptyEl) emptyEl.style.display = 'none';
        const nextKey = screenshots.map((s) => s.id).join(',');
        if (nextKey === lastShotsKey) return;
        lastShotsKey = nextKey;
        strip.innerHTML = screenshots.map((s) => {
          const pct = s.originalBytes > 0 ? Math.round((s.savedBytes / s.originalBytes) * 100) : 0;
          const badge = pct > 0 ? ' (-' + pct + '%)' : '';
          return '<button type="button" class="shot-card" data-shot-id="' + escapeHtml(s.id) + '" aria-label="Preview screenshot from ' + escapeHtml(s.toolName) + '">'
            + '<img src="/api/screenshots/' + encodeURIComponent(s.id) + '" alt="' + escapeHtml(s.toolName) + '" loading="lazy" />'
            + '<div class="shot-meta"><div><strong>' + escapeHtml(String(s.timestamp || '').slice(11, 19)) + '</strong> • ' + escapeHtml(fmtBytes(s.optimizedBytes)) + escapeHtml(badge) + '</div>'
            + '<div class="mono">' + escapeHtml(s.toolName) + '</div></div></button>';
        }).join('');
        strip.querySelectorAll('.shot-card').forEach((card) => {
          card.addEventListener('click', () => {
            openLightbox(card.getAttribute('data-shot-id'), card);
          });
        });
      }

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
        roEl.title = globalRo ? 'Locked ON by Global Read-Only.' : '';
        $('set-ssrf').checked = Boolean(s.blockInternalUrls);
        $('set-approval').checked = Boolean(s.approvalEnabled);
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
        if (!state?.settings?.readOnlyMode) {
          patch.services = { browser: { readOnly: $('set-readonly').checked } };
        }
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
          await apiPost('/api/settings', patch);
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

        if (!agent.agentEnabled) {
          $('agent-status').textContent = 'DISABLED';
          $('agent-meta').textContent = 'browser_run_task is turned off in settings';
        } else if (agent.available && agent.activeProvider) {
          $('agent-status').textContent = agent.activeProvider.toUpperCase() + (agent.activeKind === 'cloud' ? ' (CLOUD)' : ' (LOCAL)');
          $('agent-meta').textContent = 'Model: ' + (agent.activeModel || 'default') + ' • Online local: ' + (agent.localRunners || []).filter((r) => r.online && r.enabled).length;
        } else {
          $('agent-status').textContent = 'STANDBY';
          $('agent-meta').textContent = 'No enabled runner or cloud key detected (tool hidden)';
        }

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
          if (globalRo) {
            roBtn.title = 'Global Read-Only is ON on the Shared Dashboard.';
          } else {
            roBtn.removeAttribute('title');
          }
        }
        const postureEl = $('browser-sec-posture');
        if (postureEl) {
          postureEl.textContent = ro ? 'READ-ONLY' : (s.approvalEnabled ? 'PROTECTED' : (s.blockInternalUrls !== false ? 'STANDARD' : 'CUSTOM'));
        }
        const postureMetaEl = $('browser-sec-meta');
        if (postureMetaEl) {
          postureMetaEl.textContent = 'SSRF Guard: ' + (s.blockInternalUrls !== false ? 'ON' : 'OFF') + ' • Approvals: ' + (s.approvalEnabled ? 'ON' : 'OFF');
        }

        const pw = state.playwright || {};
        const browserSvc = (state.services || []).find((sv) => sv.id === 'browser');
        const browserEnabled = browserSvc ? browserSvc.enabled !== false : true;
        const svcStatusEl = $('browser-svc-status');
        if (svcStatusEl) {
          svcStatusEl.textContent = state.proxy?.paused
            ? 'STOPPED'
            : !browserEnabled
              ? 'DISABLED'
              : (pw.status === 'running' ? 'RUNNING' : (pw.status || 'running').toUpperCase());
        }
        const browserToggleBtn = $('btn-browser-toggle');
        if (browserToggleBtn) {
          browserToggleBtn.textContent = browserEnabled ? 'Disable' : 'Enable';
          browserToggleBtn.classList.toggle('danger', browserEnabled);
          browserToggleBtn.setAttribute('data-enabled', browserEnabled ? 'false' : 'true');
        }
        $('pw-status').textContent = (pw.status || 'unknown').toUpperCase();
        $('pw-meta').textContent = '127.0.0.1:' + (pw.port || '—') + ' • mode: ' + (pw.browserMode || '—') + (pw.pid ? ' • PID ' + pw.pid : '') + (pw.restartCount ? ' • restarts: ' + pw.restartCount : '');
        const pwNote = $('pw-mode-note');
        if (pwNote) {
          if (pw.browserMode === 'extension') {
            pwNote.textContent = 'Bridge extension detected — attaching to your active Chrome/Edge session.';
          } else if (pw.browserMode === 'profile') {
            pwNote.textContent = 'Managed Chrome window (~/.local-mcp/chrome-profile). Install Bridge extension to reuse existing logins.';
          } else {
            pwNote.textContent = 'Auto-detects the Playwright MCP Bridge extension; falls back to a managed browser window if not installed.';
          }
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
        $('tel-tools').innerHTML = tools.length
          ? escapeHtml(tools.map((t) => t.tool).join(', '))
          : '<span class="meta">No tool calls yet</span>';

        if (Array.isArray(state.screenshots)) {
          screenshots = state.screenshots;
          renderScreenshots();
        }

        const urls = state.urls || {};
        $('url-public-mcp').textContent = maskUrl(urls.publicMcp);
        $('url-public-sse').textContent = maskUrl(urls.publicSse);
        $('url-local-mcp').textContent = maskUrl(urls.localMcp);

        const qrTarget = urls.publicMcp ? 'publicMcp' : 'localMcp';
        const qrKey = (urls.publicMcp || urls.localMcp || '');
        const qrImg = $('qr-img');
        const qrPlaceholder = $('qr-placeholder');
        if ((revealToken || Date.now() < qrRevealUntil) && qrKey) {
          qrPlaceholder.style.display = 'none';
          qrImg.style.display = 'block';
          if (qrKey !== lastQrUrl) {
            lastQrUrl = qrKey;
            qrImg.src = '/api/qr?target=' + qrTarget + '&v=' + Date.now();
          }
        } else {
          qrImg.style.display = 'none';
          qrImg.removeAttribute('src');
          lastQrUrl = '';
          qrPlaceholder.style.display = 'flex';
        }

        const ts = state.tailscale || {};
        const otherMounts = (ts.existingMounts || []).map((m) => m.hostPort + m.mountPath + ' -> ' + m.proxyTarget);
        $('mounts-meta').textContent = otherMounts.length ? 'Active Tailscale mounts: ' + otherMounts.join(' | ') : '';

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
        const readOnly = Boolean(state?.settings?.readOnlyMode || state?.settings?.services?.browser?.readOnly);
        const sig = JSON.stringify({ tools, disabledList, readOnly });
        if (sig === lastBrowserToolsKey) return;
        lastBrowserToolsKey = sig;
        if (!tools.length) {
          host.innerHTML = '';
          return;
        }
        const disabledSet = new Set(disabledList);
        const groups = [
          { key: 'read', label: 'Read' },
          { key: 'write', label: 'Write' },
        ];
        const groupsHtml = groups
          .map((g) => {
            const items = tools.filter((t) => (t.category || 'read') === g.key);
            if (!items.length) return '';
            const chips = items
              .map((t) => {
                const blocked = readOnly && g.key !== 'read';
                const enabled = !disabledSet.has(t.name) && !blocked;
                return '<label class="pill' + (!enabled ? ' disabled' : '') + (blocked ? '' : ' cursor-pointer') + '">'
                  + '<input type="checkbox" class="w-auto" data-action="toggle-browser-tool" data-tool="' + escapeHtml(t.name) + '" '
                  + (enabled ? 'checked ' : '') + (blocked ? 'disabled ' : '') + '/>'
                  + '<span class="mono">' + escapeHtml(t.name) + '</span>'
                  + '</label>';
              })
              .join('');
            return '<div class="subpanel" style="margin-top:10px;">'
              + '<div class="subpanel-title">' + escapeHtml(g.label) + ' (' + items.length + ')</div>'
              + '<div class="row">' + chips + '</div>'
              + '</div>';
          })
          .filter(Boolean)
          .join('');
        host.innerHTML = '<div class="subpanel-title">Per-Tool Access</div>'
          + '<div class="field-desc">Disable individual MCP tools immediately without stopping the service.</div>'
          + groupsHtml;
      }

      $('browser-tool-toggles')?.addEventListener('change', (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLInputElement) || target.getAttribute('data-action') !== 'toggle-browser-tool') return;
        const tool = target.getAttribute('data-tool');
        if (!tool) return;
        const prevDisabled = Array.isArray(state?.settings?.services?.browser?.disabledTools)
          ? [...state.settings.services.browser.disabledTools]
          : [];
        const nextSet = new Set(prevDisabled);
        if (target.checked) nextSet.delete(tool);
        else nextSet.add(tool);
        const nextDisabled = Array.from(nextSet);
        if (state?.settings?.services?.browser) {
          state.settings.services.browser.disabledTools = nextDisabled;
        }
        void saveSettingPatch(
          { services: { browser: { disabledTools: nextDisabled } } },
          (target.checked ? 'Enabled ' : 'Disabled ') + tool
        ).then((ok) => {
          if (!ok && state?.settings?.services?.browser) {
            state.settings.services.browser.disabledTools = prevDisabled;
            renderState();
          }
        });
      });

      function renderSyntheticTools() {
        const listEl = $('synthetic-tools-list');
        const countEl = $('synthetic-tools-count');
        const metaEl = $('synthetic-tools-meta');
        if (!listEl || !countEl || !metaEl) return;
        const items = Array.isArray(state?.syntheticTools) ? state.syntheticTools : [];
        if (!items.length) {
          countEl.textContent = '—';
          metaEl.textContent = 'No synthetic tools reported';
          if (lastSyntheticToolsKey !== 'empty') {
            lastSyntheticToolsKey = 'empty';
            listEl.innerHTML = '<div class="meta">Waiting for proxy status...</div>';
          }
          return;
        }
        const injectedCount = items.filter((t) => t.injected).length;
        const excludedCount = items.length - injectedCount;
        countEl.textContent = injectedCount + ' / ' + items.length + ' Injected';
        metaEl.textContent = excludedCount > 0 ? excludedCount + ' excluded from tools/list' : 'All synthetic tools active in tools/list';
        const sig = JSON.stringify(items.map((t) => [t.name, t.injected, t.reason]));
        if (sig === lastSyntheticToolsKey) return;
        lastSyntheticToolsKey = sig;
        listEl.setAttribute('role', 'list');
        listEl.innerHTML = items.map((t) => {
          const dotClass = t.injected ? 'dot ok' : 'dot';
          const pillClass = t.injected ? 'pill allowed' : 'pill paused';
          const label = t.injected ? 'Injected' : 'Excluded';
          const titleAttr = escapeHtml((t.title ? t.title + ' — ' : '') + (t.reason || label));
          return '<div class="synthetic-tool-row' + (t.injected ? '' : ' excluded') + '" role="listitem" tabindex="0" title="' + titleAttr + '" data-tooltip="' + titleAttr + '">'
            + '<span class="synthetic-tool-name"><span class="' + dotClass + '"></span><span>' + escapeHtml(t.name) + '</span></span>'
            + '<span class="' + pillClass + '">' + label + '</span>'
            + '</div>';
        }).join('');
      }

      function renderAudit() {
        const filter = $('filter-outcome').value;
        const q = ($('search-audit').value || '').trim().toLowerCase();
        const rows = auditEntries.filter((e) => {
          if (filter !== 'all' && e.outcome !== filter) return false;
          if (!q) return true;
          const hay = [e.toolName, e.rpcMethod, e.argsSummary, e.note, e.clientIp, e.path].join(' ').toLowerCase();
          return hay.includes(q);
        });
        const tbody = $('audit-tbody');
        if (!rows.length) {
          tbody.innerHTML = '<tr><td colspan="8" class="audit-empty-cell">No matching audit entries.</td></tr>';
          return;
        }
        tbody.innerHTML = rows.slice(0, 150).map((e) => {
          const methodCell = e.toolName
            ? '<strong>' + escapeHtml(e.toolName) + '</strong> <span class="text-muted">(' + escapeHtml(e.rpcMethod) + ')</span>'
            : escapeHtml(e.rpcMethod || ((e.httpMethod || '') + ' ' + (e.path || '')).trim());
          const detail = e.argsSummary || e.note || '—';
          const outcomeClass = ALLOWED_OUTCOMES.has(e.outcome) ? e.outcome : 'error';
          return '<tr>'
            + '<td class="mono">' + escapeHtml(String(e.timestamp || '').slice(11, 19)) + '</td>'
            + '<td><span class="pill ' + outcomeClass + '">' + escapeHtml(e.outcome) + '</span></td>'
            + '<td class="mono">' + escapeHtml(e.statusCode) + '</td>'
            + '<td class="mono">' + escapeHtml(e.clientIp) + '</td>'
            + '<td class="mono">' + escapeHtml(e.transport) + '</td>'
            + '<td class="mono">' + methodCell + '</td>'
            + '<td class="mono audit-detail-cell">' + escapeHtml(detail) + '</td>'
            + '<td class="mono">' + escapeHtml(e.durationMs) + 'ms</td>'
            + '</tr>';
        }).join('');
      }

      async function apiPost(path, body) {
        const res = await fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        if (data.status) {
          state = data.status;
          renderState();
        }
        return data;
      }

      async function loadInitial() {
        const res = await fetch('/api/status');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        state = await res.json();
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

      function connectEvents() {
        window.addEventListener('lmcp:reconnected', () => {
          void loadInitial().catch(() => {});
        });
        window.addEventListener('lmcp:entry', (ev) => {
          const entry = ev.detail;
          if (!entry || typeof entry !== 'object') return;
          auditEntries.unshift(entry);
          if (auditEntries.length > 500) auditEntries.length = 500;
          renderAudit();
        });
        window.addEventListener('lmcp:state', (ev) => {
          const nextState = ev.detail;
          if (!nextState || typeof nextState !== 'object') return;
          state = nextState;
          renderState();
        });
        window.addEventListener('lmcp:screenshot', (ev) => {
          const meta = ev.detail;
          if (!meta || typeof meta !== 'object') return;
          screenshots = [meta, ...screenshots.filter((s) => s.id !== meta.id)].slice(0, 10);
          renderScreenshots();
        });
        window.addEventListener('lmcp:cleared', () => { auditEntries = []; renderAudit(); });
      }

      $('btn-readonly').addEventListener('click', async () => {
        if (state?.settings?.readOnlyMode) return;
        try {
          const next = !Boolean(state?.settings?.services?.browser?.readOnly);
          await saveSettingPatch({ services: { browser: { readOnly: next } } }, next ? 'Read-Only Mode ON' : 'Read-Only Mode OFF');
        } catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
      });
      $('btn-restart-pw').addEventListener('click', async () => {
        const btn = $('btn-restart-pw');
        if (btn) btn.disabled = true;
        try { showToast('Restarting Playwright MCP...'); await apiPost('/api/playwright/restart'); showToast('Playwright MCP restarted', { type: 'success' }); }
        catch (err) { showToast('Restart failed: ' + err.message, { type: 'error' }); }
        finally { if (btn) btn.disabled = false; }
      });
      $('btn-browser-toggle').addEventListener('click', async () => {
        const btn = $('btn-browser-toggle');
        const enabled = btn.getAttribute('data-enabled') === 'true';
        btn.disabled = true;
        try {
          await apiPost('/api/services/browser/enable', { enabled });
          await loadInitial();
          showToast((enabled ? 'Enabled' : 'Disabled') + ' Local Browser', { type: 'success' });
        } catch (err) {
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
      $('btn-clear-audit').addEventListener('click', async () => {
        const btn = $('btn-clear-audit');
        if (btn) btn.disabled = true;
        try { await apiPost('/api/audit/clear'); showToast('Audit view cleared'); }
        catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
        finally { if (btn) btn.disabled = false; }
      });
      $('btn-agent-probe').addEventListener('click', async () => {
        const btn = $('btn-agent-probe');
        if (btn) btn.disabled = true;
        try { showToast('Scanning local & cloud LLM runners...'); await apiPost('/api/agent/probe'); showToast('Runner scan complete', { type: 'success' }); }
        catch (err) { showToast('Probe error: ' + err.message, { type: 'error' }); }
        finally { if (btn) btn.disabled = false; }
      });
      $('btn-agent-test').addEventListener('click', async () => {
        const btn = $('btn-agent-test');
        btn.disabled = true;
        try {
          showToast('Testing active LLM provider...');
          const res = await apiPost('/api/agent/test', {});
          if (res.ok) {
            const msg = 'LLM OK (' + res.providerId + ' / ' + res.model + ' in ' + res.latencyMs + 'ms): ' + res.reply;
            showToast(msg, { type: 'success', durationMs: 5000 });
            showTestResult(true, msg);
          } else {
            const msg = 'LLM Test Failed: ' + (res.error || 'Unknown error');
            showToast(msg, { type: 'error', durationMs: 10000 });
            showTestResult(false, msg);
          }
        } catch (err) {
          const msg = 'Test error: ' + err.message;
          showToast(msg, { type: 'error', durationMs: 10000 });
          showTestResult(false, msg);
        } finally {
          btn.disabled = false;
        }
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
        const input = $('set-pw-ext-token');
        if (input instanceof HTMLInputElement) input.value = '';
        await saveSettingPatch({ playwrightExtensionToken: '' }, 'Playwright extension token cleared');
      });

      const qrPhEl = $('qr-placeholder');
      if (qrPhEl) {
        const triggerQrReveal = () => {
          clearTimeout(qrRevealTimer);
          qrRevealUntil = Date.now() + 30000;
          renderState();
          const capEl = $('qr-caption');
          if (capEl) capEl.textContent = 'Visible for 30s — Scan for Public MCP URL';
          qrRevealTimer = setTimeout(() => {
            qrRevealUntil = 0;
            renderState();
            if (capEl) capEl.textContent = 'Scan for Public MCP URL';
          }, 30000);
        };
        qrPhEl.addEventListener('click', triggerQrReveal);
        qrPhEl.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            triggerQrReveal();
          }
        });
      }

      $('btn-clear-shots').addEventListener('click', async () => {
        try { await apiPost('/api/screenshots/clear'); screenshots = []; renderScreenshots(); showToast('Screenshot gallery cleared'); }
        catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
      });

      $('lightbox').addEventListener('click', (ev) => {
        if (ev.target === $('lightbox') || ev.target === $('lightbox-close')) closeLightbox();
      });
      document.addEventListener?.('keydown', (ev) => {
        const lb = $('lightbox');
        if (!lb || !lb.classList.contains('show')) return;
        if (ev.key === 'Escape') {
          closeLightbox();
          return;
        }
        if (ev.key === 'Tab') {
          const focusable = Array.from(lb.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
            .filter((el) => el instanceof HTMLElement && !el.hasAttribute('disabled'));
          if (focusable.length === 0) {
            ev.preventDefault();
            return;
          }
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (ev.shiftKey && (document.activeElement === first || !lb.contains(document.activeElement))) {
            ev.preventDefault();
            last.focus();
          } else if (!ev.shiftKey && (document.activeElement === last || !lb.contains(document.activeElement))) {
            ev.preventDefault();
            first.focus();
          }
        }
      });

      $('filter-outcome').addEventListener('change', renderAudit);
      $('search-audit').addEventListener('input', renderAudit);

      document.querySelectorAll('button[data-snippet]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const kind = btn.getAttribute('data-snippet') || 'web';
          const label = (btn.textContent || 'Client').trim();
          const text = buildSnippetText(kind, false);
          try {
            await navigator.clipboard.writeText(text);
            showToast('Copied ' + label + ' snippet to clipboard', { type: 'success' });
          } catch {
            showToast('Clipboard blocked; copy from the Shared Dashboard.', { type: 'error' });
          }
        });
      });

      document.querySelectorAll('button[data-copy]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const key = btn.getAttribute('data-copy');
          const value = state?.urls?.[key];
          if (!value) { showToast('URL not available', { type: 'error' }); return; }
          try { await navigator.clipboard.writeText(value); showToast('Copied URL to clipboard', { type: 'success' }); }
          catch { showToast('Clipboard blocked; copy from the Shared Dashboard.', { type: 'error' }); }
        });
      });

      loadInitial().then(connectEvents).catch((err) => showToast('Init error: ' + err.message, { type: 'error' }));
    })();
  </script>`;

  return renderDashboardShell({
    title: 'Local Browser',
    activeId: 'browser',
    navItems: resolvedNavItems,
    topbarActionsHtml,
    bodyHtml,
    scriptHtml,
  });
}
