// @ts-check
import { COPY_ICON_SVG, renderDashboardShell } from './dashboard-shell.js';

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
      <div class="row" style="justify-content:space-between;align-items:flex-start;gap:12px;">
        <div>
          <span style="font-weight:700;color:var(--accent);text-transform:uppercase;font-size:14px;letter-spacing:.06em;">Getting Started — Setup Guide</span>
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
          <div class="grid" style="margin-bottom:0;">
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
                <button type="button" id="btn-browser-toggle" class="btn" data-enabled="false" data-tooltip="Enable or disable the Local Browser MCP service.">Disable</button>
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
                <button id="btn-agent-probe" class="btn primary" data-tooltip="Re-scan local LLM runners (Ollama, LM Studio, etc.) and cloud providers.">Re-scan Runners</button>
                <button id="btn-agent-test" class="btn" data-tooltip="Send a quick test prompt to verify the active LLM provider.">Test LLM</button>
              </div>
              <div id="agent-test-result" class="inline-test-result" role="status">
                <span id="agent-test-result-text"></span>
                <button id="btn-close-test-result" class="inline-test-close" aria-label="Dismiss test result">×</button>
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
          <div class="grid" style="margin-bottom:0;grid-template-columns:repeat(auto-fit, minmax(160px, 1fr));">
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

              <div class="tabs" role="tablist" aria-label="Client configuration snippets">
                <button type="button" role="tab" aria-selected="true" class="btn tab active" data-snippet="web" data-tooltip="Show setup instructions for Claude Web / ChatGPT.">Claude Web / ChatGPT</button>
                <button type="button" role="tab" aria-selected="false" class="btn tab" data-snippet="desktop" data-tooltip="Show mcpServers JSON snippet for Claude Desktop.">Claude Desktop</button>
                <button type="button" role="tab" aria-selected="false" class="btn tab" data-snippet="cursor" data-tooltip="Show MCP configuration snippet for Antigravity, Cursor, or Windsurf.">Antigravity / Cursor / Windsurf</button>
                <button type="button" role="tab" aria-selected="false" class="btn tab" data-snippet="curl" data-tooltip="Show a cURL command to test this MCP endpoint.">cURL</button>
              </div>
              <pre id="snippet-box" class="snippet"></pre>
            </div>
            <div class="qr-box">
              <img id="qr-img" alt="Public MCP QR Code" style="display:none;" />
              <div id="qr-placeholder" class="qr-placeholder" role="button" tabindex="0" aria-label="Click to reveal QR code for 30 seconds" data-tooltip="Click to reveal the QR code for 30 seconds." style="width:180px;height:180px;margin:0 auto;display:flex;align-items:center;justify-content:center;background:#e2e8f0;border-radius:8px;font-weight:600;text-align:center;">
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
            <div class="subpanel-title">Screenshots, Sessions &amp; Desktop</div>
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
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-notify">
                      <span class="toggle-title">Desktop Toast Notifications</span>
                      <span class="switch"><input id="set-notify" type="checkbox" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Shows OS desktop alerts for pending approvals, rate-limit lockouts, and idle shutoffs.</div>
                  </div>
                  <div class="toggle-field" id="startup-toggle-field">
                    <label class="toggle-row" for="set-startup">
                      <span class="toggle-title">Launch at Windows Startup</span>
                      <span class="switch"><input id="set-startup" type="checkbox" data-no-autosave="true" /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc" id="set-startup-desc">Runs <code>start --daemon</code> (with Tailscale Funnel ON) hidden on Windows login via Startup folder VBS.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;">
                  <div>
                    <label for="set-shot-fmt">Img Format</label>
                    <select id="set-shot-fmt" style="width:100%;"><option value="jpeg">JPEG</option><option value="webp">WebP</option><option value="png">PNG</option></select>
                  </div>
                  <div>
                    <label for="set-shot-width">Max Width</label>
                    <input id="set-shot-width" type="number" min="320" max="4096" style="width:100%;" />
                  </div>
                  <div>
                    <label for="set-shot-qual">Quality</label>
                    <input id="set-shot-qual" type="number" min="20" max="100" style="width:100%;" />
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
                <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;">
                  <div>
                    <label for="set-pw-nav-ms">Nav Timeout (ms)</label>
                    <input id="set-pw-nav-ms" type="number" min="3000" max="180000" data-save-on-change-only="true" style="width:100%;" />
                  </div>
                  <div>
                    <label for="set-pw-act-ms">Action (ms)</label>
                    <input id="set-pw-act-ms" type="number" min="1000" max="60000" data-save-on-change-only="true" style="width:100%;" />
                  </div>
                  <div>
                    <label for="set-pw-settle-ms">Settle (ms)</label>
                    <input id="set-pw-settle-ms" type="number" min="0" max="10000" data-save-on-change-only="true" style="width:100%;" />
                  </div>
                </div>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:6px;">
                  <div>
                    <label for="set-pw-viewport">Viewport Size (WxH)</label>
                    <input id="set-pw-viewport" type="text" data-save-on-change-only="true" placeholder="1280x800" style="width:100%;" />
                  </div>
                  <div>
                    <label for="set-pw-console">Console Level</label>
                    <select id="set-pw-console" style="width:100%;">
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
              <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;">
                <div>
                  <label for="set-agent-steps">Max Steps</label>
                  <input id="set-agent-steps" type="number" min="1" max="30" style="width:100%;" />
                </div>
                <div>
                  <label for="set-agent-timeout">Task Timeout (s)</label>
                  <input id="set-agent-timeout" type="number" min="10" max="600" style="width:100%;" />
                </div>
                <div>
                  <label for="set-agent-llm-timeout">LLM Timeout (s)</label>
                  <input id="set-agent-llm-timeout" type="number" min="3" max="120" style="width:100%;" />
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

          <div class="fallback-lists" style="margin-top:14px;margin-bottom:14px;">
            <div class="fallback-box">
              <div class="fallback-box-title">Local Fallback Order (Enabled Runners Only)</div>
              <div class="field-desc">Drag and drop (or use arrows) to set auto-detection priority across enabled local runners.</div>
              <div id="local-fallback-order" class="fallback-list"></div>
            </div>
            <div class="fallback-box">
              <div class="fallback-box-title">Cloud Fallback Order (Enabled Providers Only)</div>
              <div class="field-desc">Drag and drop (or use arrows) to set failover order across enabled cloud providers.</div>
              <div id="cloud-fallback-order" class="fallback-list"></div>
            </div>
          </div>

          <div style="margin-bottom:6px;font-weight:600;font-size:14px;">Local LLM Runners (Auto-Detected — Toggle On/Off &amp; Select Model per Card)</div>
          <div id="local-runners-grid" class="provider-grid"></div>
          <div style="margin-bottom:6px;font-weight:600;font-size:14px;">Cloud Fallback Providers (Configure Model per Card — Used When Local Runners Are Offline/Disabled)</div>
          <div id="cloud-providers-grid" class="provider-grid"></div>
        </div>
      </details>
    </div>

    <div id="sec-audit" class="card section">
      <details class="sec-details" data-section-id="sec-audit" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Audit Log</span>
        </summary>
        <div class="sec-body">
          <div class="controls" style="margin:0 0 12px;">
            <input id="search-audit" type="text" aria-label="Search audit log" placeholder="Search tool, args, IP..." class="w-auto" style="flex:1;min-width:200px;" />
            <select id="filter-outcome" aria-label="Filter outcome" style="width:auto;">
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
            <button type="button" id="btn-clear-audit" class="btn" data-tooltip="Clear all entries from the audit log view.">Clear Log</button>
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
                <tr><td colspan="8" style="color:var(--muted);text-align:center;padding:18px;">No requests recorded yet.</td></tr>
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
      let activeSnippet = 'web';
      let lastQrUrl = '';
      let lastShotsKey = '';
      let lastApprovalsKey = '';
      let lastLocalGridKey = '';
      let lastCloudGridKey = '';
      let lastLocalOrderKey = '';
      let lastCloudOrderKey = '';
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

      const CLOUD_MODEL_SETTING_KEY = {
        google_ai_studio: 'agentGoogleAiModel',
        openrouter: 'agentOpenRouterModel',
        openai: 'agentOpenAiModel',
        google_vertex: 'agentVertexModel',
        anthropic: 'agentAnthropicModel',
        custom_cloud: 'agentCustomCloudModel',
      };

      const CLOUD_MODEL_PLACEHOLDER = {
        google_ai_studio: 'gemini-2.5-flash',
        openrouter: 'google/gemini-2.5-flash',
        openai: 'gpt-4.1-mini',
        google_vertex: 'gemini-2.5-flash',
        anthropic: 'claude-3-5-haiku-latest',
        custom_cloud: 'fast-model',
      };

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
              'local-browser': { url },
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
        $('set-readonly').checked = Boolean(s.readOnlyMode);
        $('set-ssrf').checked = Boolean(s.blockInternalUrls);
        $('set-approval').checked = Boolean(s.approvalEnabled);
        $('set-autorestart').checked = Boolean(s.autoRestartPlaywright);
        $('set-session-rec').checked = Boolean(s.sessionRecovery);
        $('set-shot-opt').checked = Boolean(s.screenshotOptimize);
        $('set-notify').checked = Boolean(s.notifyEnabled);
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

        $('set-agent-enabled').checked = s.agentEnabled !== false;
        $('set-agent-fallback').checked = s.agentFallbackEnabled !== false;
        $('set-agent-vision').checked = s.agentVisionFallback !== false;
        setVal('set-humanize-mode', s.humanizeMode || 'careful');
        setVal('set-agent-steps', String(s.agentMaxSteps || 15));
        setVal('set-agent-timeout', String(Math.round((s.agentTimeoutMs || 120000) / 1000)));
        setVal('set-agent-llm-timeout', String(Math.round((s.agentLlmTimeoutMs || 30000) / 1000)));
      }

      function collectSecuritySettingsPatch() {
        const splitCsv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
        return {
          readOnlyMode: $('set-readonly').checked,
          blockInternalUrls: $('set-ssrf').checked,
          approvalEnabled: $('set-approval').checked,
          autoRestartPlaywright: $('set-autorestart').checked,
          sessionRecovery: $('set-session-rec').checked,
          screenshotOptimize: $('set-shot-opt').checked,
          screenshotFormat: $('set-shot-fmt').value,
          screenshotMaxWidth: Number($('set-shot-width').value || 1280),
          screenshotQuality: Number($('set-shot-qual').value || 80),
          notifyEnabled: $('set-notify').checked,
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
      }

      function collectAgentSettingsPatch() {
        return {
          agentEnabled: $('set-agent-enabled').checked,
          agentFallbackEnabled: $('set-agent-fallback').checked,
          agentVisionFallback: $('set-agent-vision').checked,
          agentProvider: 'auto',
          humanizeMode: $('set-humanize-mode').value,
          agentMaxSteps: Number($('set-agent-steps').value || 15),
          agentTimeoutMs: Number($('set-agent-timeout').value || 120) * 1000,
          agentLlmTimeoutMs: Number($('set-agent-llm-timeout').value || 30) * 1000,
        };
      }

      const CLOUD_SECRET_PLACEHOLDER = {
        google_ai_studio: 'GEMINI_API_KEY / AIza...',
        openrouter: 'OPENROUTER_API_KEY / sk-or-...',
        openai: 'OPENAI_API_KEY / sk-...',
        google_vertex: 'VERTEX_API_KEY or ya29. token',
        anthropic: 'ANTHROPIC_API_KEY / sk-ant-...',
        custom_cloud: 'Optional Bearer key',
      };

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

      async function toggleProviderEnabled(providerId, enabled) {
        const current = Array.isArray(state?.settings?.agentDisabledProviders)
          ? [...state.settings.agentDisabledProviders]
          : [];
        const nextDisabled = enabled
          ? current.filter((id) => id !== providerId)
          : (current.includes(providerId) ? current : [...current, providerId]);
        if (state?.settings) {
          state.settings.agentDisabledProviders = nextDisabled;
        }
        for (const list of [state?.agent?.localRunners, state?.agent?.cloudProviders]) {
          const item = Array.isArray(list) ? list.find((p) => p.id === providerId) : null;
          if (item) item.enabled = enabled;
        }
        renderAgentSection();
        await saveSettingPatch({ agentDisabledProviders: nextDisabled }, providerId + ' ' + (enabled ? 'enabled' : 'disabled'));
      }

      async function selectLocalRunnerModel(runnerId, model) {
        const currentMap =
          state?.settings?.agentLocalModels && typeof state.settings.agentLocalModels === 'object'
            ? { ...state.settings.agentLocalModels }
            : {};
        currentMap[runnerId] = model;
        await saveSettingPatch(
          { agentLocalModels: currentMap },
          model ? runnerId + ' model set to ' + model : runnerId + ' model reset to Auto'
        );
      }

      function renderFallbackOrderList(containerId, settingKey, items, configuredOrder) {
        const el = $(containerId);
        if (!el) return;
        const itemMap = new Map((items || []).map((p) => [p.id, p]));
        const enabledOrdered = [];
        const seen = new Set();
        for (const id of configuredOrder || []) {
          const item = itemMap.get(id);
          if (item && item.enabled && !seen.has(id)) {
            seen.add(id);
            enabledOrdered.push(item);
          }
        }
        for (const item of items || []) {
          if (item.enabled && !seen.has(item.id)) {
            seen.add(item.id);
            enabledOrdered.push(item);
          }
        }
        const disabledIds = (items || []).filter((p) => !p.enabled).map((p) => p.id);
        const sig = JSON.stringify(enabledOrdered.map((p) => [p.id, p.online, p.configured]));
        if (settingKey === 'agentLocalFallbackOrder') {
          if (sig === lastLocalOrderKey) return;
          lastLocalOrderKey = sig;
        } else {
          if (sig === lastCloudOrderKey) return;
          lastCloudOrderKey = sig;
        }

        if (!enabledOrdered.length) {
          el.innerHTML = '<div class="meta">No enabled providers. Toggle a provider ON above to include it here.</div>';
          return;
        }

        el.innerHTML = enabledOrdered.map((p, idx) => {
          const ready = p.kind === 'local' ? p.online : p.configured;
          const dotClass = ready ? 'dot ok' : (p.kind === 'local' ? 'dot' : 'dot warn');
          return '<div class="fallback-item" draggable="true" data-fallback-id="' + escapeHtml(p.id) + '">'
            + '<div class="fallback-item-left">'
            + '<span class="drag-handle" aria-hidden="true">⠿</span>'
            + '<span class="rank-pill">#' + (idx + 1) + '</span>'
            + '<span class="' + dotClass + '"></span>'
            + '<span>' + escapeHtml(p.name) + '</span>'
            + '</div>'
            + '<div class="fallback-arrows">'
            + '<button type="button" class="btn" data-move="up" data-id="' + escapeHtml(p.id) + '" aria-label="Move ' + escapeHtml(p.name) + ' up"' + (idx === 0 ? ' disabled' : '') + '>↑</button>'
            + '<button type="button" class="btn" data-move="down" data-id="' + escapeHtml(p.id) + '" aria-label="Move ' + escapeHtml(p.name) + ' down"' + (idx === enabledOrdered.length - 1 ? ' disabled' : '') + '>↓</button>'
            + '</div>'
            + '</div>';
        }).join('');

        const persistOrder = async (nextEnabledIds) => {
          const merged = [...nextEnabledIds, ...disabledIds.filter((id) => !nextEnabledIds.includes(id))];
          await saveSettingPatch({ [settingKey]: merged }, 'Updated fallback order');
        };

        let dragSrcId = null;
        el.querySelectorAll('.fallback-item').forEach((row) => {
          row.addEventListener('dragstart', (ev) => {
            dragSrcId = row.getAttribute('data-fallback-id');
            row.classList.add('dragging');
            if (ev.dataTransfer) {
              ev.dataTransfer.effectAllowed = 'move';
              ev.dataTransfer.setData('text/plain', dragSrcId || '');
            }
          });
          row.addEventListener('dragend', () => {
            row.classList.remove('dragging');
            el.querySelectorAll('.fallback-item').forEach((r) => r.classList.remove('drag-over'));
          });
          row.addEventListener('dragover', (ev) => {
            ev.preventDefault();
            if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
            row.classList.add('drag-over');
          });
          row.addEventListener('dragleave', () => {
            row.classList.remove('drag-over');
          });
          row.addEventListener('drop', (ev) => {
            ev.preventDefault();
            row.classList.remove('drag-over');
            const targetId = row.getAttribute('data-fallback-id');
            const srcId = dragSrcId || ev.dataTransfer?.getData('text/plain');
            if (!srcId || !targetId || srcId === targetId) return;
            const ids = enabledOrdered.map((p) => p.id);
            const fromIdx = ids.indexOf(srcId);
            const toIdx = ids.indexOf(targetId);
            if (fromIdx === -1 || toIdx === -1) return;
            ids.splice(fromIdx, 1);
            ids.splice(toIdx, 0, srcId);
            void persistOrder(ids);
          });
        });

        el.querySelectorAll('button[data-move]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-id');
            const dir = btn.getAttribute('data-move');
            const ids = enabledOrdered.map((p) => p.id);
            const idx = ids.indexOf(id);
            if (idx === -1) return;
            const swapIdx = dir === 'up' ? idx - 1 : idx + 1;
            if (swapIdx < 0 || swapIdx >= ids.length) return;
            [ids[idx], ids[swapIdx]] = [ids[swapIdx], ids[idx]];
            void persistOrder(ids);
          });
        });
      }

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
        const savedLocalModels = settings.agentLocalModels || {};
        const secretMap = agent.secrets || {};

        const renderProviderCards = (items, containerId, isLocal) => {
          const el = $(containerId);
          if (!el) return;
          const activeEl = document.activeElement;
          const activeToggleId =
            activeEl && el.contains(activeEl) && activeEl.tagName === 'INPUT' && activeEl.type === 'checkbox'
              ? activeEl.getAttribute('data-toggle-provider')
              : null;
          if (
            activeEl &&
            el.contains(activeEl) &&
            (activeEl.tagName === 'SELECT' || (activeEl.tagName === 'INPUT' && activeEl.type !== 'checkbox'))
          ) {
            return;
          }
          const sig = JSON.stringify({
            items: (items || []).map((p) => {
              const sec = secretMap[p.id];
              return {
                id: p.id,
                enabled: p.enabled,
                online: p.online,
                configured: p.configured,
                authSource: p.authSource,
                models: p.models,
                selectedModel: p.selectedModel,
                error: p.error,
                maskedSecret: p.maskedSecret,
                secretConfigured: Boolean(sec && sec.configured),
                secretMasked: (sec && sec.masked) || '',
              };
            }),
            saved: isLocal
              ? {
                  localModels: savedLocalModels,
                  customLocalUrl: settings.agentCustomLocalUrl || '',
                  customLocalModel: settings.agentCustomLocalModel || '',
                }
              : {
                  google: settings.agentGoogleAiModel || '',
                  openrouter: settings.agentOpenRouterModel || '',
                  openai: settings.agentOpenAiModel || '',
                  anthropic: settings.agentAnthropicModel || '',
                  vertexProject: settings.agentVertexProject || '',
                  vertexLoc: settings.agentVertexLocation || '',
                  vertexModel: settings.agentVertexModel || '',
                  customCloudUrl: settings.agentCustomCloudUrl || '',
                  customCloudModel: settings.agentCustomCloudModel || '',
                },
          });
          if (isLocal) {
            if (sig === lastLocalGridKey) return;
            lastLocalGridKey = sig;
          } else {
            if (sig === lastCloudGridKey) return;
            lastCloudGridKey = sig;
          }

          el.innerHTML = (items || []).map((p) => {
            const ready = isLocal ? p.online : p.configured;
            const dotClass = !p.enabled ? 'dot' : (ready ? 'dot ok' : (isLocal ? 'dot' : 'dot warn'));
            const stateText = !p.enabled ? 'Disabled' : (ready ? (isLocal ? 'Online (' + (p.models?.length || 0) + ' models)' : 'Ready (' + p.authSource + ')') : (p.error || 'Offline'));
            let cardControlsHtml = '';

            if (isLocal) {
              if (p.online && Array.isArray(p.models) && p.models.length > 0) {
                const savedChoice = savedLocalModels[p.id] || '';
                const modelOptions = savedChoice && !p.models.includes(savedChoice) ? [savedChoice, ...p.models] : p.models;
                cardControlsHtml +=
                  '<div class="card-field"><label>Model</label>'
                  + '<select data-select-model="' + escapeHtml(p.id) + '" aria-label="Select model for ' + escapeHtml(p.name) + '">'
                  + '<option value=""' + (!savedChoice ? ' selected' : '') + '>Auto (' + escapeHtml(p.models[0]) + ')</option>'
                  + modelOptions.map((m) =>
                      '<option value="' + escapeHtml(m) + '"' + (savedChoice === m ? ' selected' : '') + '>' + escapeHtml(m) + '</option>'
                    ).join('')
                  + '</select></div>';
              } else if (p.id !== 'custom_local' && p.baseUrl) {
                cardControlsHtml += '<div class="mono meta" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escapeHtml(p.baseUrl) + '</div>';
              }
              if (p.id === 'custom_local') {
                cardControlsHtml +=
                  '<div class="card-field"><label>Base URL</label>'
                  + '<input type="text" aria-label="Custom local base URL" data-setting-input="agentCustomLocalUrl" value="' + escapeHtml(settings.agentCustomLocalUrl || '') + '" placeholder="http://127.0.0.1:8080/v1" /></div>'
                  + '<div class="card-field"><label>Model</label>'
                  + '<input type="text" aria-label="Custom local model" data-setting-input="agentCustomLocalModel" value="' + escapeHtml(settings.agentCustomLocalModel || '') + '" placeholder="my-local-model" /></div>';
              }
            } else {
              const settingKey = CLOUD_MODEL_SETTING_KEY[p.id];
              const currentModel = (settingKey && settings[settingKey]) || p.selectedModel || '';
              if (p.id === 'custom_cloud') {
                cardControlsHtml +=
                  '<div class="card-field"><label>Base URL</label>'
                  + '<input type="text" aria-label="Custom cloud base URL" data-setting-input="agentCustomCloudUrl" value="' + escapeHtml(settings.agentCustomCloudUrl || '') + '" placeholder="https://api.example.com/v1" /></div>';
              }
              if (p.id === 'google_vertex') {
                cardControlsHtml +=
                  '<div class="grid-2col">'
                  + '<div class="card-field"><label>Project ID</label>'
                  + '<input type="text" aria-label="Vertex Project ID" data-setting-input="agentVertexProject" value="' + escapeHtml(settings.agentVertexProject || '') + '" placeholder="my-gcp-project" /></div>'
                  + '<div class="card-field"><label>Region</label>'
                  + '<input type="text" aria-label="Vertex Region" data-setting-input="agentVertexLocation" value="' + escapeHtml(settings.agentVertexLocation || 'us-central1') + '" placeholder="us-central1" /></div>'
                  + '</div>';
              }
              if (settingKey) {
                cardControlsHtml +=
                  '<div class="card-field"><label>Model</label>'
                  + '<input type="text" aria-label="' + escapeHtml(p.name) + ' model" data-cloud-model="' + escapeHtml(p.id) + '" data-setting-input="' + escapeHtml(settingKey) + '" value="' + escapeHtml(currentModel) + '" placeholder="' + escapeHtml(CLOUD_MODEL_PLACEHOLDER[p.id] || 'model') + '" /></div>';
              }
              const sec = secretMap[p.id];
              const secretConfigured = Boolean((sec && sec.configured) || p.configured);
              const maskedHint = (sec && sec.masked) || p.maskedSecret || '';
              const secretStatus = secretConfigured ? ('SET' + (maskedHint ? ' ' + maskedHint : '')) : 'NOT SET';
              const secretPlaceholder = CLOUD_SECRET_PLACEHOLDER[p.id] || 'API key';
              cardControlsHtml +=
                '<div class="card-field">'
                + '<label style="display:flex;justify-content:space-between;align-items:center;gap:6px;">'
                + '<span>API Key</span>'
                + '<span class="mono" style="font-size:12px;color:' + (secretConfigured ? '#86efac' : 'var(--muted)') + ';">' + escapeHtml(secretStatus) + '</span>'
                + '</label>'
                + '<input type="password" autocomplete="off" aria-label="' + escapeHtml(p.name) + ' API key" data-secret-provider="' + escapeHtml(p.id) + '" placeholder="' + escapeHtml(secretPlaceholder) + '" />'
                + '</div>';
            }

            return '<div class="provider-card' + (p.enabled ? '' : ' disabled') + '">'
              + '<div class="provider-head">'
              + '<div class="provider-title"><span class="' + dotClass + '"></span><span>' + escapeHtml(p.name) + '</span></div>'
              + '<label class="switch" title="Enable/Disable ' + escapeHtml(p.name) + '">'
              + '<input type="checkbox" aria-label="Enable ' + escapeHtml(p.name) + '" data-toggle-provider="' + escapeHtml(p.id) + '"' + (p.enabled ? ' checked' : '') + ' />'
              + '<span class="slider"></span></label>'
              + '</div>'
              + '<div class="meta">' + escapeHtml(stateText) + '</div>'
              + cardControlsHtml
              + '</div>';
          }).join('');

          el.querySelectorAll('input[data-toggle-provider]').forEach((chk) => {
            chk.addEventListener('change', () => {
              const id = chk.getAttribute('data-toggle-provider');
              if (id) void toggleProviderEnabled(id, chk.checked);
            });
          });
          el.querySelectorAll('select[data-select-model]').forEach((sel) => {
            sel.addEventListener('change', () => {
              const id = sel.getAttribute('data-select-model');
              if (id) void selectLocalRunnerModel(id, sel.value);
            });
          });
          el.querySelectorAll('input[data-setting-input]').forEach((inp) => {
            inp.addEventListener('change', () => {
              const key = inp.getAttribute('data-setting-input');
              if (key) void saveSettingPatch({ [key]: inp.value.trim() }, null);
            });
          });
          el.querySelectorAll('input[data-secret-provider]').forEach((inp) => {
            inp.addEventListener('change', async () => {
              const id = inp.getAttribute('data-secret-provider');
              if (!id) return;
              const val = inp.value.trim();
              if (document.activeElement === inp) inp.blur();
              try {
                await apiPost('/api/agent/secrets', { [id]: val });
                inp.value = '';
                showToast(val ? 'Saved API key for ' + id : 'Cleared API key for ' + id, { type: val ? 'success' : 'info' });
              } catch (err) {
                showToast('Error: ' + err.message, { type: 'error' });
              }
            });
          });
          if (activeToggleId) {
            const restored = el.querySelector('input[data-toggle-provider="' + CSS.escape(activeToggleId) + '"]');
            if (restored && typeof restored.focus === 'function') {
              restored.focus({ preventScroll: true });
            }
          }
        };

        renderProviderCards(agent.localRunners, 'local-runners-grid', true);
        renderProviderCards(agent.cloudProviders, 'cloud-providers-grid', false);

        renderFallbackOrderList('local-fallback-order', 'agentLocalFallbackOrder', agent.localRunners, settings.agentLocalFallbackOrder);
        renderFallbackOrderList('cloud-fallback-order', 'agentCloudFallbackOrder', agent.cloudProviders, settings.agentCloudFallbackOrder);
      }

      function renderState() {
        if (!state) return;

        renderSetupGuide();
        syncCollapsedSections();
        populateSettingsForm();

        const startup = state.startup;
        const startupEl = $('set-startup');
        const startupDesc = $('set-startup-desc');
        if (startupEl) {
          if (startup && startup.supported === false) {
            startupEl.checked = false;
            startupEl.disabled = true;
            if (startupDesc) startupDesc.textContent = 'Windows login autostart is only supported on Windows (win32).';
          } else if (startup) {
            startupEl.disabled = false;
            startupEl.checked = Boolean(startup.enabled);
          }
        }

        const paused = Boolean(state.proxy?.paused);
        document.getElementById('global-paused-banner')?.classList.toggle('show', paused);

        const s = state.settings || {};
        const ro = Boolean(s.readOnlyMode);
        const roBtn = $('btn-readonly');
        if (roBtn) {
          roBtn.textContent = ro ? 'Read-Only: ON' : 'Read-Only: OFF';
          roBtn.className = ro ? 'btn warn' : 'btn';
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
        const tools = tel.topTools || [];
        $('tel-tools').innerHTML = tools.length
          ? tools.map((t) => '<span class="chip">' + escapeHtml(t.tool) + ' ×' + escapeHtml(t.count) + '</span>').join('')
          : '<span class="meta">No tool calls yet</span>';

        if (Array.isArray(state.screenshots)) {
          screenshots = state.screenshots;
          renderScreenshots();
        }

        const urls = state.urls || {};
        $('url-public-mcp').textContent = maskUrl(urls.publicMcp);
        $('url-public-sse').textContent = maskUrl(urls.publicSse);
        $('url-local-mcp').textContent = maskUrl(urls.localMcp);
        $('snippet-box').textContent = buildSnippetText(activeSnippet, !revealToken);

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
        const readOnly = Boolean(state?.settings?.readOnlyMode);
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
                return '<label class="pill' + (blocked ? ' disabled' : ' cursor-pointer') + '">'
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
        const current = Array.isArray(state?.settings?.services?.browser?.disabledTools)
          ? [...state.settings.services.browser.disabledTools]
          : [];
        const nextSet = new Set(current);
        if (target.checked) nextSet.delete(tool);
        else nextSet.add(tool);
        const nextDisabled = Array.from(nextSet);
        if (state?.settings?.services?.browser) {
          state.settings.services.browser.disabledTools = nextDisabled;
        }
        void saveSettingPatch(
          { services: { browser: { disabledTools: nextDisabled } } },
          (target.checked ? 'Enabled ' : 'Disabled ') + tool
        );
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
        listEl.innerHTML = items.map((t) => {
          const dotClass = t.injected ? 'dot ok' : 'dot';
          const pillClass = t.injected ? 'pill allowed' : 'pill paused';
          const label = t.injected ? 'Injected' : 'Excluded';
          const titleAttr = escapeHtml((t.title ? t.title + ' — ' : '') + (t.reason || label));
          return '<div class="synthetic-tool-row' + (t.injected ? '' : ' excluded') + '" title="' + titleAttr + '">'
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
          tbody.innerHTML = '<tr><td colspan="8" style="color:var(--muted);text-align:center;padding:18px;">No matching audit entries.</td></tr>';
          return;
        }
        tbody.innerHTML = rows.slice(0, 150).map((e) => {
          const methodCell = e.toolName
            ? '<strong>' + escapeHtml(e.toolName) + '</strong> <span style="color:var(--muted)">(' + escapeHtml(e.rpcMethod) + ')</span>'
            : escapeHtml(e.rpcMethod || (e.httpMethod + ' ' + e.path));
          const detail = e.argsSummary || e.note || '—';
          const outcomeClass = ALLOWED_OUTCOMES.has(e.outcome) ? e.outcome : 'error';
          return '<tr>'
            + '<td class="mono">' + escapeHtml(String(e.timestamp || '').slice(11, 19)) + '</td>'
            + '<td><span class="pill ' + outcomeClass + '">' + escapeHtml(e.outcome) + '</span></td>'
            + '<td class="mono">' + escapeHtml(e.statusCode) + '</td>'
            + '<td class="mono">' + escapeHtml(e.clientIp) + '</td>'
            + '<td class="mono">' + escapeHtml(e.transport) + '</td>'
            + '<td class="mono">' + methodCell + '</td>'
            + '<td class="mono" style="max-width:340px;overflow-wrap:anywhere;">' + escapeHtml(detail) + '</td>'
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
        try {
          const next = !Boolean(state?.settings?.readOnlyMode);
          await saveSettingPatch({ readOnlyMode: next }, next ? 'Read-Only Mode ON' : 'Read-Only Mode OFF');
        } catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
      });
      $('btn-restart-pw').addEventListener('click', async () => {
        try { showToast('Restarting Playwright MCP...'); await apiPost('/api/playwright/restart'); showToast('Playwright MCP restarted', { type: 'success' }); }
        catch (err) { showToast('Restart failed: ' + err.message, { type: 'error' }); }
      });
      $('btn-browser-toggle').addEventListener('click', async () => {
        const btn = $('btn-browser-toggle');
        const enabled = btn.getAttribute('data-enabled') === 'true';
        try {
          await apiPost('/api/services/browser/enable', { enabled });
          showToast((enabled ? 'Enabled' : 'Disabled') + ' Local Browser', { type: 'success' });
        } catch (err) {
          showToast('Error: ' + err.message, { type: 'error' });
        }
      });
      $('btn-browser-quick-restart').addEventListener('click', async () => {
        try {
          await apiPost('/api/services/browser/restart', { mode: 'quick' });
          showToast('Quick restarted Local Browser', { type: 'success' });
        } catch (err) {
          showToast('Restart failed: ' + err.message, { type: 'error' });
        }
      });
      $('btn-browser-full-restart').addEventListener('click', async () => {
        try {
          await apiPost('/api/services/browser/restart', { mode: 'full' });
          showToast('Full restarted Local Browser', { type: 'success' });
        } catch (err) {
          showToast('Restart failed: ' + err.message, { type: 'error' });
        }
      });
      $('btn-clear-audit').addEventListener('click', async () => {
        try { await apiPost('/api/audit/clear'); showToast('Audit view cleared'); }
        catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
      });
      $('btn-agent-probe').addEventListener('click', async () => {
        try { showToast('Scanning local & cloud LLM runners...'); await apiPost('/api/agent/probe'); showToast('Runner scan complete', { type: 'success' }); }
        catch (err) { showToast('Probe error: ' + err.message, { type: 'error' }); }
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

      const qrPhEl = $('qr-placeholder');
      if (qrPhEl) {
        const triggerQrReveal = () => {
          clearTimeout(qrRevealTimer);
          qrRevealUntil = Date.now() + 30000;
          applyState();
          const capEl = $('qr-caption');
          if (capEl) capEl.textContent = 'Visible for 30s — Scan for Public MCP URL';
          qrRevealTimer = setTimeout(() => {
            qrRevealUntil = 0;
            applyState();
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

      const startupCheckbox = $('set-startup');
      if (startupCheckbox) {
        startupCheckbox.addEventListener('change', async () => {
          const next = startupCheckbox.checked;
          startupCheckbox.disabled = true;
          try {
            await apiPost('/api/startup', { enabled: next });
            showToast(next ? 'Windows startup autostart enabled' : 'Windows startup autostart disabled', { type: 'success' });
          } catch (err) {
            startupCheckbox.checked = !next;
            showToast('Startup update failed: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
          } finally {
            if (state?.startup?.supported !== false) {
              startupCheckbox.disabled = false;
            }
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
        if (ev.key === 'Escape') closeLightbox();
      });

      $('filter-outcome').addEventListener('change', renderAudit);
      $('search-audit').addEventListener('input', renderAudit);

      document.querySelectorAll('button.tab').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeSnippet = btn.getAttribute('data-snippet') || 'web';
          document.querySelectorAll('button.tab').forEach((b) => {
            const active = b === btn;
            b.classList.toggle('active', active);
            b.setAttribute('aria-selected', active ? 'true' : 'false');
          });
          $('snippet-box').textContent = buildSnippetText(activeSnippet, !revealToken);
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
