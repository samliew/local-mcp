// @ts-check

/**
 * Renders the self-contained loopback-only operator dashboard HTML (zero build step).
 *
 * @returns {string}
 */
export function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Local Browser MCP — Control &amp; Audit Dashboard</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b1020;
      --panel: #121a2f;
      --panel-2: #17213b;
      --border: #263456;
      --text: #e6edf9;
      --muted: #93a4c7;
      --accent: #38bdf8;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 14px; line-height: 1.5; }
    .wrap { max-width: 1200px; margin: 0 auto; padding: 20px; }
    header { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 20px; letter-spacing: -0.01em; display: flex; align-items: center; gap: 10px; }
    .sub { color: var(--muted); font-size: 12px; }
    .badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--panel-2); border: 1px solid var(--border); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
    .dot.ok { background: var(--green); box-shadow: 0 0 8px rgba(34,197,94,.6); }
    .dot.warn { background: var(--amber); box-shadow: 0 0 8px rgba(245,158,11,.6); }
    .dot.err { background: var(--red); box-shadow: 0 0 8px rgba(239,68,68,.6); }
    .banner { display: none; padding: 12px 16px; border-radius: 10px; margin-bottom: 16px; font-weight: 600; background: rgba(239,68,68,.15); border: 1px solid rgba(239,68,68,.55); color: #fecaca; align-items: center; justify-content: space-between; gap: 12px; }
    .banner.show { display: flex; }
    .approval-box { display: none; background: rgba(245,158,11,.12); border: 1px solid rgba(245,158,11,.6); border-radius: 12px; padding: 14px 16px; margin-bottom: 16px; }
    .approval-box.show { display: block; }
    .approval-item { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; padding: 10px 0; border-top: 1px solid rgba(245,158,11,.25); }
    .approval-item:first-of-type { border-top: 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .card h2 { margin: 0 0 10px; font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
    .metric { font-size: 18px; font-weight: 700; margin-bottom: 4px; }
    .meta { color: var(--muted); font-size: 12px; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    button, a.btn { display: inline-flex; align-items: center; justify-content: center; text-decoration: none; background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 7px 12px; font-size: 13px; font-weight: 600; cursor: pointer; transition: background .12s, border-color .12s; }
    button:hover, a.btn:hover { background: #1f2d52; border-color: #3a4f82; }
    button:disabled { opacity: .5; cursor: not-allowed; }
    button.primary { background: rgba(56,189,248,.16); border-color: rgba(56,189,248,.5); color: #bae6fd; }
    button.warn { background: rgba(245,158,11,.18); border-color: rgba(245,158,11,.55); color: #fde68a; }
    button.danger { background: rgba(239,68,68,.18); border-color: rgba(239,68,68,.55); color: #fecaca; }
    button.success { background: rgba(34,197,94,.16); border-color: rgba(34,197,94,.5); color: #bbf7d0; }
    .url-row { display: grid; grid-template-columns: 150px 1fr auto; gap: 8px; align-items: center; margin-bottom: 8px; }
    .url-label { font-size: 12px; color: var(--muted); font-weight: 600; }
    .url-val { font-family: var(--mono); font-size: 12px; background: #090e1c; border: 1px solid var(--border); border-radius: 6px; padding: 7px 10px; overflow-x: auto; white-space: nowrap; color: #dbeafe; }
    .section { margin-bottom: 18px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 10px; }
    select, input[type="text"], input[type="number"], input[type="password"] { background: #090e1c; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; font-size: 13px; }
    .provider-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(225px, 1fr)); gap: 10px; margin: 10px 0 14px; }
    .provider-card { background: #090e1c; border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
    .provider-card.disabled { opacity: .55; }
    .provider-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .provider-title { display: flex; align-items: center; gap: 7px; font-weight: 600; font-size: 13px; min-width: 0; }
    .switch { position: relative; display: inline-block; width: 36px; height: 20px; flex-shrink: 0; cursor: pointer; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider { position: absolute; inset: 0; background: #263456; border-radius: 999px; transition: background .15s; }
    .slider::before { content: ""; position: absolute; height: 14px; width: 14px; left: 3px; top: 3px; background: #e6edf9; border-radius: 50%; transition: transform .15s; }
    .switch input:checked + .slider { background: var(--green); }
    .switch input:checked + .slider::before { transform: translateX(16px); }
    .secret-row { display: grid; grid-template-columns: 165px 110px 1fr auto auto; gap: 8px; align-items: center; margin-bottom: 8px; }
    @media (max-width: 820px) { .secret-row { grid-template-columns: 1fr; } }
    .split { display: grid; grid-template-columns: 1fr 220px; gap: 16px; align-items: start; }
    @media (max-width: 820px) { .split { grid-template-columns: 1fr; } }
    .qr-box { background: #ffffff; border-radius: 10px; padding: 10px; text-align: center; }
    .qr-box img { width: 180px; height: 180px; display: block; margin: 0 auto; }
    .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 8px; }
    .tab { padding: 5px 10px; font-size: 12px; }
    .tab.active { background: rgba(56,189,248,.22); border-color: var(--accent); color: #e0f2fe; }
    pre.snippet, pre.logs { margin: 0; background: #090e1c; border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-family: var(--mono); font-size: 12px; color: #cbd5e1; white-space: pre-wrap; word-break: break-word; overflow: auto; }
    pre.logs { max-height: 220px; }
    .settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin-top: 10px; }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field label { font-size: 12px; color: var(--muted); font-weight: 600; }
    .check-row { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; }
    .mono { font-family: var(--mono); }
    .pill { display: inline-block; padding: 2px 7px; border-radius: 6px; font-size: 11px; font-weight: 700; }
    .pill.allowed { background: rgba(34,197,94,.18); color: #86efac; }
    .pill.denied, .pill.policy_blocked, .pill.approval_denied, .pill.error { background: rgba(239,68,68,.2); color: #fca5a5; }
    .pill.rate_limited, .pill.paused { background: rgba(245,158,11,.22); color: #fcd34d; }
    .table-wrap { max-height: 400px; overflow: auto; border: 1px solid var(--border); border-radius: 10px; background: #0d1426; }
    .shots-strip { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 10px; }
    .shot-card { background: #090e1c; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; cursor: pointer; transition: border-color .12s; }
    .shot-card:hover { border-color: var(--accent); }
    .shot-card img { width: 100%; height: 110px; object-fit: cover; display: block; background: #000; }
    .shot-meta { padding: 6px 8px; font-size: 11px; color: var(--muted); }
    .tool-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .chip { background: var(--panel-2); border: 1px solid var(--border); border-radius: 6px; padding: 2px 8px; font-size: 11px; font-family: var(--mono); }
    .lightbox { position: fixed; inset: 0; background: rgba(2,6,23,.88); display: none; align-items: center; justify-content: center; padding: 24px; z-index: 40; cursor: zoom-out; }
    .lightbox.show { display: flex; }
    .lightbox img { max-width: 94vw; max-height: 90vh; border-radius: 10px; border: 1px solid var(--border); }
    .toast { position: fixed; bottom: 18px; right: 18px; background: #1e293b; border: 1px solid var(--accent); color: var(--text); padding: 9px 14px; border-radius: 8px; font-size: 13px; display: none; z-index: 20; }
    .toast.show { display: block; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Local Browser MCP <span class="badge"><span id="sse-dot" class="dot"></span><span id="sse-label">Connecting</span></span></h1>
        <div class="sub">Loopback-only operator console — never exposed via Tailscale Funnel</div>
      </div>
      <div class="controls">
        <button id="btn-pause" class="danger">Pause Proxy (Kill-Switch)</button>
        <button id="btn-readonly">Read-Only: OFF</button>
        <button id="btn-funnel" class="primary">Toggle Funnel</button>
        <button id="btn-restart-pw">Restart Playwright</button>
      </div>
    </header>

    <div id="paused-banner" class="banner">
      <span>KILL-SWITCH ENGAGED: All incoming authenticated MCP requests are blocked (HTTP 503). Chrome remains open.</span>
      <button id="btn-resume-banner" class="success">Resume Proxy</button>
    </div>

    <div id="approval-box" class="approval-box">
      <div style="font-weight:700;color:#fde68a;margin-bottom:6px;">Pending High-Risk Tool Approvals</div>
      <div id="approval-list"></div>
    </div>

    <div class="grid">
      <div class="card">
        <h2>Playwright MCP</h2>
        <div class="metric" id="pw-status">—</div>
        <div class="meta" id="pw-meta">127.0.0.1:—</div>
      </div>
      <div class="card">
        <h2>Auth Reverse Proxy</h2>
        <div class="metric" id="proxy-status">—</div>
        <div class="meta" id="proxy-meta">Forwarded: 0</div>
      </div>
      <div class="card">
        <h2>Tailscale Funnel</h2>
        <div class="metric" id="funnel-status">—</div>
        <div class="meta" id="funnel-meta">—</div>
      </div>
      <div class="card">
        <h2>Security &amp; Idle Timer</h2>
        <div class="metric" id="idle-status">—</div>
        <div class="meta" id="rl-meta">Failed auths: 0 • Locked IPs: 0</div>
        <div class="controls">
          <button data-extend="15">+15m</button>
          <button data-extend="30" class="primary">+30m</button>
          <button data-extend="60">+1h</button>
          <button id="btn-clear-rl">Clear Lockouts</button>
        </div>
      </div>
      <div class="card">
        <h2>Task Agent (LLM)</h2>
        <div class="metric" id="agent-status">—</div>
        <div class="meta" id="agent-meta">Scanning local &amp; cloud runners...</div>
        <div class="controls">
          <button id="btn-agent-probe" class="primary">Re-scan Runners</button>
          <button id="btn-agent-test">Test LLM</button>
        </div>
      </div>
    </div>

    <div class="card section">
      <div class="toolbar">
        <h2 style="margin:0;">Performance Telemetry &amp; Bandwidth Savings</h2>
        <div class="meta" id="tel-sessions">Auto-Recovered Sessions: 0</div>
      </div>
      <div class="grid" style="margin-bottom:0;">
        <div>
          <div class="meta">Latency (p50 / p95)</div>
          <div class="metric" id="tel-latency">—</div>
        </div>
        <div>
          <div class="meta">Total Bandwidth Saved</div>
          <div class="metric" id="tel-saved">0 KB</div>
          <div class="meta" id="tel-saved-detail">HTTP: 0 KB • Screenshots: 0 KB</div>
        </div>
        <div>
          <div class="meta">Top MCP Tools</div>
          <div id="tel-tools" class="tool-chips"><span class="meta">No tool calls yet</span></div>
        </div>
      </div>
    </div>

    <div class="card section">
      <div class="toolbar">
        <h2 style="margin:0;">What the AI Sees — Live Screenshot Gallery</h2>
        <div class="controls" style="margin:0;">
          <button id="btn-clear-shots">Clear Gallery</button>
        </div>
      </div>
      <div id="shots-strip" class="shots-strip">
        <div class="meta">No screenshots captured yet. When an AI calls browser_take_screenshot, optimized previews appear here.</div>
      </div>
    </div>

    <div class="card section">
      <div class="toolbar">
        <h2 style="margin:0;">Connector URLs, QR Code &amp; Client Snippets</h2>
        <div class="controls" style="margin:0;">
          <button id="btn-reveal">Reveal Token</button>
          <button id="btn-rotate" class="danger">Rotate Token</button>
        </div>
      </div>
      <div class="split">
        <div>
          <div class="url-row">
            <div class="url-label">Public MCP (HTTP)</div>
            <div class="url-val" id="url-public-mcp">—</div>
            <button data-copy="publicMcp">Copy</button>
          </div>
          <div class="url-row">
            <div class="url-label">Public SSE (Legacy)</div>
            <div class="url-val" id="url-public-sse">—</div>
            <button data-copy="publicSse">Copy</button>
          </div>
          <div class="url-row">
            <div class="url-label">Local MCP (Loopback)</div>
            <div class="url-val" id="url-local-mcp">—</div>
            <button data-copy="localMcp">Copy</button>
          </div>
          <div class="meta" id="mounts-meta"></div>

          <div class="tabs">
            <button class="tab active" data-snippet="web">Claude Web / ChatGPT</button>
            <button class="tab" data-snippet="desktop">Claude Desktop</button>
            <button class="tab" data-snippet="cursor">Antigravity / Cursor / Windsurf</button>
            <button class="tab" data-snippet="curl">cURL Test</button>
            <button id="btn-copy-snippet" class="primary" style="margin-left:auto;">Copy Snippet</button>
          </div>
          <pre id="snippet-box" class="snippet"></pre>
        </div>
        <div class="qr-box">
          <img id="qr-img" alt="Public MCP QR Code" style="display:none;" />
          <div id="qr-placeholder" style="width:180px;height:180px;margin:0 auto;display:flex;align-items:center;justify-content:center;background:#e2e8f0;color:#334155;border-radius:8px;padding:12px;font-size:12px;font-weight:600;text-align:center;">
            Hidden while token is masked.<br/>Click "Reveal Token" to display QR.
          </div>
          <div style="color:#0f172a;font-size:11px;font-weight:700;margin-top:6px;">Scan for Public MCP URL</div>
        </div>
      </div>
    </div>

    <div class="card section">
      <details>
        <summary style="cursor:pointer;font-weight:700;color:var(--accent);text-transform:uppercase;font-size:12px;letter-spacing:.06em;">Task Agent — Local Runners, Cloud Fallback &amp; Per-Provider Toggles</summary>
        <div style="margin-top:12px;">
          <div class="meta" style="margin-bottom:6px;font-weight:600;">Local LLM Runners (Auto-Detected — Toggle Any Runner On/Off)</div>
          <div id="local-runners-grid" class="provider-grid"></div>
          <div class="meta" style="margin-bottom:6px;font-weight:600;">Cloud Fallback Providers (Used When Local Runners Are Offline/Disabled or Error)</div>
          <div id="cloud-providers-grid" class="provider-grid"></div>
        </div>
        <div class="settings-grid">
          <div class="field">
            <label class="check-row"><input id="set-agent-enabled" type="checkbox" /> Enable browser_run_task MCP Tool</label>
            <label class="check-row"><input id="set-agent-fallback" type="checkbox" /> Auto-Fallback to Cloud on Local Failure/Offline</label>
            <label class="check-row"><input id="set-agent-vision" type="checkbox" /> Vision Screenshot Fallback for Sparse Pages</label>
            <label for="set-agent-provider" style="margin-top:6px;">Primary Provider Selection</label>
            <select id="set-agent-provider">
              <option value="auto">Auto-Detect (Local First -&gt; Cloud Fallback)</option>
              <option value="lmstudio">LM Studio</option>
              <option value="ollama">Ollama</option>
              <option value="llamacpp">llama.cpp</option>
              <option value="vllm">vLLM</option>
              <option value="jan">Jan</option>
              <option value="localai">LocalAI</option>
              <option value="koboldcpp">KoboldCpp</option>
              <option value="tabbyapi">TabbyAPI</option>
              <option value="oobabooga">Text Generation WebUI</option>
              <option value="mlx">MLX LM Server</option>
              <option value="docker">Docker Model Runner</option>
              <option value="foundry">Foundry Local</option>
              <option value="gpt4all">GPT4All</option>
              <option value="custom_local">Custom Local</option>
              <option value="google_ai_studio">Google AI Studio (Gemini)</option>
              <option value="openrouter">OpenRouter</option>
              <option value="openai">OpenAI</option>
              <option value="google_vertex">Google Cloud Vertex AI</option>
              <option value="anthropic">Anthropic</option>
              <option value="custom_cloud">Custom Cloud</option>
            </select>
            <label for="set-agent-model" style="margin-top:6px;">Model Override (blank = auto-pick)</label>
            <input id="set-agent-model" type="text" placeholder="e.g. qwen2.5-14b-instruct" />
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
            <label for="set-agent-fallback-order" style="margin-top:6px;">Cloud Fallback Order (comma-separated)</label>
            <input id="set-agent-fallback-order" type="text" placeholder="google_ai_studio, openrouter, openai, google_vertex, anthropic, custom_cloud" />
            <label for="set-custom-local-url" style="margin-top:6px;">Custom Local Base URL (OpenAI-compatible)</label>
            <input id="set-custom-local-url" type="text" placeholder="http://127.0.0.1:8080/v1" />
            <label for="set-custom-local-model" style="margin-top:6px;">Custom Local Model</label>
            <input id="set-custom-local-model" type="text" placeholder="my-local-model" />
          </div>
          <div class="field">
            <label for="set-custom-cloud-url">Custom Cloud Base URL (OpenAI-compatible)</label>
            <input id="set-custom-cloud-url" type="text" placeholder="https://api.example.com/v1" />
            <label for="set-custom-cloud-model" style="margin-top:6px;">Custom Cloud Model</label>
            <input id="set-custom-cloud-model" type="text" placeholder="fast-model" />
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:6px;">
              <div>
                <label for="set-google-ai-model">Google AI Studio Model</label>
                <input id="set-google-ai-model" type="text" style="width:100%;" />
              </div>
              <div>
                <label for="set-openrouter-model">OpenRouter Model</label>
                <input id="set-openrouter-model" type="text" style="width:100%;" />
              </div>
              <div>
                <label for="set-openai-model">OpenAI Model</label>
                <input id="set-openai-model" type="text" style="width:100%;" />
              </div>
              <div>
                <label for="set-anthropic-model">Anthropic Model</label>
                <input id="set-anthropic-model" type="text" style="width:100%;" />
              </div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-top:6px;">
              <div>
                <label for="set-vertex-project">Vertex Project ID</label>
                <input id="set-vertex-project" type="text" placeholder="my-gcp-project" style="width:100%;" />
              </div>
              <div>
                <label for="set-vertex-loc">Vertex Region</label>
                <input id="set-vertex-loc" type="text" placeholder="us-central1" style="width:100%;" />
              </div>
              <div>
                <label for="set-vertex-model">Vertex Model</label>
                <input id="set-vertex-model" type="text" style="width:100%;" />
              </div>
            </div>
          </div>
        </div>
        <div class="controls" style="margin-bottom:14px;">
          <button id="btn-save-agent-settings" class="primary">Save Agent Settings</button>
        </div>
        <div style="border-top:1px solid var(--border);padding-top:12px;">
          <div class="meta" style="margin-bottom:8px;font-weight:600;">Write-Only Cloud &amp; Custom API Keys (~/.local-browser-mcp/llm-secrets.json, chmod 0600 — never returned in plaintext)</div>
          <div id="agent-secrets-list"></div>
        </div>
      </details>
    </div>

    <div class="card section">
      <details>
        <summary style="cursor:pointer;font-weight:700;color:var(--accent);text-transform:uppercase;font-size:12px;letter-spacing:.06em;">Security Guardrails &amp; Persistent Settings (config.json)</summary>
        <div class="settings-grid">
          <div class="field">
            <label class="check-row"><input id="set-readonly" type="checkbox" /> Read-Only Mode (block mutating tools)</label>
            <label class="check-row"><input id="set-ssrf" type="checkbox" /> Block Internal / SSRF URLs (localhost, RFC1918, file://)</label>
            <label class="check-row"><input id="set-approval" type="checkbox" /> Interactive Approval Queue for high-risk tools</label>
            <label class="check-row"><input id="set-autorestart" type="checkbox" /> Auto-Restart Playwright MCP on crash</label>
            <label class="check-row"><input id="set-session-rec" type="checkbox" /> Transparent Stale-Session Auto-Recovery</label>
            <label class="check-row"><input id="set-shot-opt" type="checkbox" /> Optimize Screenshots with sharp</label>
            <label class="check-row"><input id="set-notify" type="checkbox" /> Desktop Toast Notifications</label>
          </div>
          <div class="field">
            <label for="set-blocked">Blocked Domains (comma-separated, supports *.example.com)</label>
            <input id="set-blocked" type="text" placeholder="*.bank.com, 1password.com" />
            <label for="set-allowed" style="margin-top:6px;">Allowed Domains Allowlist (blank = allow all non-blocked)</label>
            <input id="set-allowed" type="text" placeholder="example.com, *.github.com" />
            <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-top:6px;">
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
          <div class="field">
            <label for="set-approval-tools">High-Risk Tools Requiring Approval (comma-separated)</label>
            <input id="set-approval-tools" type="text" placeholder="browser_evaluate, browser_file_upload" />
            <label for="set-idle-min" style="margin-top:6px;">Idle Funnel Auto-Off (minutes, 0 = disabled)</label>
            <input id="set-idle-min" type="number" min="0" max="1440" />
          </div>
        </div>
        <div class="controls">
          <button id="btn-save-settings" class="primary">Save &amp; Apply Settings</button>
        </div>
      </details>
    </div>

    <div class="card section">
      <div class="toolbar">
        <h2 style="margin:0;">Live MCP JSON-RPC Audit Log</h2>
        <div class="controls" style="margin:0;">
          <input id="search-audit" type="text" placeholder="Search tool, args, IP..." />
          <select id="filter-outcome" aria-label="Filter outcome">
            <option value="all">All outcomes</option>
            <option value="allowed">Allowed</option>
            <option value="denied">Denied (403)</option>
            <option value="policy_blocked">Policy Blocked</option>
            <option value="approval_denied">Approval Denied</option>
            <option value="rate_limited">Rate-limited (429)</option>
            <option value="paused">Paused (503)</option>
            <option value="error">Errors</option>
          </select>
          <a class="btn" href="/api/audit/export?format=jsonl">Export JSONL</a>
          <a class="btn" href="/api/audit/export?format=csv">Export CSV</a>
          <button id="btn-clear-audit">Clear View</button>
        </div>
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

    <div class="card section">
      <details>
        <summary style="cursor:pointer;font-weight:600;color:var(--muted);text-transform:uppercase;font-size:12px;letter-spacing:.06em;">Playwright MCP Process Logs</summary>
        <pre id="pw-logs" class="logs" style="margin-top:10px;">(no logs yet)</pre>
      </details>
    </div>
  </div>
  <div id="lightbox" class="lightbox"><img id="lightbox-img" alt="Zoomed screenshot" /></div>
  <div id="toast" class="toast"></div>

  <script>
    (() => {
      let state = null;
      let auditEntries = [];
      let pendingApprovals = [];
      let screenshots = [];
      let revealToken = false;
      let activeSnippet = 'web';
      let lastQrUrl = '';
      let lastShotsKey = '';
      let lastApprovalsKey = '';
      let lastLocalGridKey = '';
      let lastCloudGridKey = '';

      const $ = (id) => document.getElementById(id);
      const ALLOWED_OUTCOMES = new Set(['allowed', 'denied', 'policy_blocked', 'approval_denied', 'rate_limited', 'paused', 'error']);

      function showToast(msg) {
        const el = $('toast');
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(showToast._t);
        showToast._t = setTimeout(() => el.classList.remove('show'), 2600);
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
        const rawUrl = state?.urls?.publicMcp || state?.urls?.localMcp || 'https://<host>.ts.net/browser/mcp/<TOKEN>';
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

      function renderApprovals() {
        const box = $('approval-box');
        const list = $('approval-list');
        if (!pendingApprovals.length) {
          lastApprovalsKey = '';
          box.classList.remove('show');
          list.innerHTML = '';
          return;
        }
        box.classList.add('show');
        const nextKey = pendingApprovals.map((a) => a.id).join(',');
        if (nextKey === lastApprovalsKey) {
          pendingApprovals.forEach((a) => {
            const el = document.querySelector('.approval-ttl[data-id="' + a.id + '"]');
            if (el) el.textContent = fmtDuration(a.remainingMs);
          });
          return;
        }
        lastApprovalsKey = nextKey;
        list.innerHTML = pendingApprovals.map((a) =>
          '<div class="approval-item">'
          + '<div><strong>' + escapeHtml(a.toolName) + '</strong> <span class="meta">from ' + escapeHtml(a.clientIp) + ' • expires in <span class="approval-ttl" data-id="' + escapeHtml(a.id) + '">' + fmtDuration(a.remainingMs) + '</span></span>'
          + '<div class="mono meta">' + escapeHtml(a.argsSummary || '{}') + '</div></div>'
          + '<div class="controls" style="margin:0;">'
          + '<button class="success" data-decide="approve" data-id="' + escapeHtml(a.id) + '">Approve</button>'
          + '<button class="danger" data-decide="deny" data-id="' + escapeHtml(a.id) + '">Deny</button>'
          + '</div></div>'
        ).join('');
        list.querySelectorAll('button[data-decide]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const id = btn.getAttribute('data-id');
            const approved = btn.getAttribute('data-decide') === 'approve';
            try {
              await apiPost('/api/approvals/' + encodeURIComponent(id) + '/decide', { approved });
              showToast(approved ? 'Tool call approved' : 'Tool call denied');
            } catch (err) { showToast('Error: ' + err.message); }
          });
        });
      }

      function fmtBytes(b) {
        const n = Number(b || 0);
        if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB';
        return Math.round(n / 1024) + ' KB';
      }

      function renderScreenshots() {
        const strip = $('shots-strip');
        if (!screenshots.length) {
          if (lastShotsKey === '__empty__' && strip.children.length > 0) return;
          lastShotsKey = '__empty__';
          strip.innerHTML = '<div class="meta">No screenshots captured yet. When an AI calls browser_take_screenshot, optimized previews appear here.</div>';
          return;
        }
        const nextKey = screenshots.map((s) => s.id).join(',');
        if (nextKey === lastShotsKey) return;
        lastShotsKey = nextKey;
        strip.innerHTML = screenshots.map((s) => {
          const pct = s.originalBytes > 0 ? Math.round((s.savedBytes / s.originalBytes) * 100) : 0;
          const badge = pct > 0 ? ' (-' + pct + '%)' : '';
          return '<div class="shot-card" data-shot-id="' + escapeHtml(s.id) + '">'
            + '<img src="/api/screenshots/' + encodeURIComponent(s.id) + '" alt="' + escapeHtml(s.toolName) + '" loading="lazy" />'
            + '<div class="shot-meta"><div><strong>' + escapeHtml(String(s.timestamp || '').slice(11, 19)) + '</strong> • ' + escapeHtml(fmtBytes(s.optimizedBytes)) + escapeHtml(badge) + '</div>'
            + '<div class="mono">' + escapeHtml(s.toolName) + '</div></div></div>';
        }).join('');
        strip.querySelectorAll('.shot-card').forEach((card) => {
          card.addEventListener('click', () => {
            const id = card.getAttribute('data-shot-id');
            $('lightbox-img').src = '/api/screenshots/' + encodeURIComponent(id);
            $('lightbox').classList.add('show');
          });
        });
      }

      function populateSettingsForm() {
        const s = state?.settings;
        if (!s) return;
        $('set-readonly').checked = Boolean(s.readOnlyMode);
        $('set-ssrf').checked = Boolean(s.blockInternalUrls);
        $('set-approval').checked = Boolean(s.approvalEnabled);
        $('set-autorestart').checked = Boolean(s.autoRestartPlaywright);
        $('set-session-rec').checked = Boolean(s.sessionRecovery);
        $('set-shot-opt').checked = Boolean(s.screenshotOptimize);
        $('set-notify').checked = Boolean(s.notifyEnabled);
        $('set-blocked').value = (s.blockedDomains || []).join(', ');
        $('set-allowed').value = (s.allowedDomains || []).join(', ');
        $('set-shot-fmt').value = s.screenshotFormat || 'jpeg';
        $('set-shot-width').value = String(s.screenshotMaxWidth || 1280);
        $('set-shot-qual').value = String(s.screenshotQuality || 80);
        $('set-approval-tools').value = (s.approvalTools || []).join(', ');
        $('set-idle-min').value = String(Math.round((s.idleTimeoutMs || 0) / 60000));

        $('set-agent-enabled').checked = s.agentEnabled !== false;
        $('set-agent-fallback').checked = s.agentFallbackEnabled !== false;
        $('set-agent-vision').checked = s.agentVisionFallback !== false;
        $('set-agent-provider').value = s.agentProvider || 'auto';
        $('set-agent-model').value = s.agentModel || '';
        $('set-agent-steps').value = String(s.agentMaxSteps || 15);
        $('set-agent-timeout').value = String(Math.round((s.agentTimeoutMs || 120000) / 1000));
        $('set-agent-llm-timeout').value = String(Math.round((s.agentLlmTimeoutMs || 30000) / 1000));
        $('set-agent-fallback-order').value = (s.agentCloudFallbackOrder || []).join(', ');
        $('set-custom-local-url').value = s.agentCustomLocalUrl || '';
        $('set-custom-local-model').value = s.agentCustomLocalModel || '';
        $('set-custom-cloud-url').value = s.agentCustomCloudUrl || '';
        $('set-custom-cloud-model').value = s.agentCustomCloudModel || '';
        $('set-google-ai-model').value = s.agentGoogleAiModel || 'gemini-2.5-flash';
        $('set-openrouter-model').value = s.agentOpenRouterModel || 'google/gemini-2.5-flash';
        $('set-openai-model').value = s.agentOpenAiModel || 'gpt-4.1-mini';
        $('set-anthropic-model').value = s.agentAnthropicModel || 'claude-3-5-haiku-latest';
        $('set-vertex-project').value = s.agentVertexProject || '';
        $('set-vertex-loc').value = s.agentVertexLocation || 'us-central1';
        $('set-vertex-model').value = s.agentVertexModel || 'gemini-2.5-flash';
      }

      const SECRET_PROVIDERS_UI = [
        { id: 'google_ai_studio', label: 'Google AI Studio', placeholder: 'GEMINI_API_KEY / AIza...' },
        { id: 'openrouter', label: 'OpenRouter', placeholder: 'OPENROUTER_API_KEY / sk-or-...' },
        { id: 'openai', label: 'OpenAI', placeholder: 'OPENAI_API_KEY / sk-...' },
        { id: 'google_vertex', label: 'Google Vertex AI', placeholder: 'VERTEX_API_KEY or ya29. token (optional if ADC)' },
        { id: 'anthropic', label: 'Anthropic', placeholder: 'ANTHROPIC_API_KEY / sk-ant-...' },
        { id: 'custom_local', label: 'Custom Local Key', placeholder: 'Optional Bearer key' },
        { id: 'custom_cloud', label: 'Custom Cloud Key', placeholder: 'Optional Bearer key' },
      ];

      async function toggleProviderEnabled(providerId, enabled) {
        const current = Array.isArray(state?.settings?.agentDisabledProviders)
          ? [...state.settings.agentDisabledProviders]
          : [];
        const nextDisabled = enabled
          ? current.filter((id) => id !== providerId)
          : (current.includes(providerId) ? current : [...current, providerId]);
        try {
          await apiPost('/api/settings', { agentDisabledProviders: nextDisabled });
          showToast(providerId + ' ' + (enabled ? 'enabled' : 'disabled'));
        } catch (err) {
          showToast('Toggle failed: ' + err.message);
          renderState();
        }
      }

      async function selectLocalRunnerModel(runnerId, model) {
        const currentMap =
          state?.settings?.agentLocalModels && typeof state.settings.agentLocalModels === 'object'
            ? { ...state.settings.agentLocalModels }
            : {};
        currentMap[runnerId] = model;
        try {
          await apiPost('/api/settings', { agentLocalModels: currentMap });
          showToast(model ? runnerId + ' model set to ' + model : runnerId + ' model reset to Auto');
        } catch (err) {
          showToast('Model switch failed: ' + err.message);
          renderState();
        }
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

        const savedLocalModels = state?.settings?.agentLocalModels || {};

        const renderProviderCards = (items, containerId, isLocal) => {
          const el = $(containerId);
          if (!el) return;
          if (isLocal && document.activeElement && el.contains(document.activeElement) && document.activeElement.tagName === 'SELECT') {
            return;
          }
          const sig = JSON.stringify({
            items: (items || []).map((p) => ({
              id: p.id,
              enabled: p.enabled,
              online: p.online,
              configured: p.configured,
              authSource: p.authSource,
              models: p.models,
              selectedModel: p.selectedModel,
              error: p.error,
              maskedSecret: p.maskedSecret,
            })),
            saved: isLocal ? savedLocalModels : undefined,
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
            const detailText = p.selectedModel ? 'Model: ' + p.selectedModel : (p.baseUrl || p.maskedSecret || '');
            let modelPickerHtml = '';
            if (isLocal && p.online && Array.isArray(p.models) && p.models.length > 0) {
              const savedChoice = savedLocalModels[p.id] || '';
              const modelOptions = savedChoice && !p.models.includes(savedChoice) ? [savedChoice, ...p.models] : p.models;
              modelPickerHtml =
                '<select data-select-model="' + escapeHtml(p.id) + '" aria-label="Select model for ' + escapeHtml(p.name) + '" style="width:100%;margin-top:2px;font-size:12px;padding:4px 8px;">'
                + '<option value=""' + (!savedChoice ? ' selected' : '') + '>Auto (' + escapeHtml(p.models[0]) + ')</option>'
                + modelOptions.map((m) =>
                    '<option value="' + escapeHtml(m) + '"' + (savedChoice === m ? ' selected' : '') + '>' + escapeHtml(m) + '</option>'
                  ).join('')
                + '</select>';
            }
            return '<div class="provider-card' + (p.enabled ? '' : ' disabled') + '">'
              + '<div class="provider-head">'
              + '<div class="provider-title"><span class="' + dotClass + '"></span><span>' + escapeHtml(p.name) + '</span></div>'
              + '<label class="switch" title="Enable/Disable ' + escapeHtml(p.name) + '">'
              + '<input type="checkbox" data-toggle-provider="' + escapeHtml(p.id) + '"' + (p.enabled ? ' checked' : '') + ' />'
              + '<span class="slider"></span></label>'
              + '</div>'
              + '<div class="meta">' + escapeHtml(stateText) + '</div>'
              + (modelPickerHtml || (detailText ? '<div class="mono meta" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escapeHtml(detailText) + '</div>' : ''))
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
        };

        renderProviderCards(agent.localRunners, 'local-runners-grid', true);
        renderProviderCards(agent.cloudProviders, 'cloud-providers-grid', false);

        const secretsHost = $('agent-secrets-list');
        if (secretsHost && !secretsHost.dataset.built) {
          secretsHost.dataset.built = '1';
          secretsHost.innerHTML = SECRET_PROVIDERS_UI.map((sp) =>
            '<div class="secret-row">'
            + '<div style="font-weight:600;font-size:12px;">' + escapeHtml(sp.label) + '</div>'
            + '<div id="sec-badge-' + escapeHtml(sp.id) + '" class="mono meta">NOT SET</div>'
            + '<input id="sec-input-' + escapeHtml(sp.id) + '" type="password" autocomplete="off" placeholder="' + escapeHtml(sp.placeholder) + '" />'
            + '<button data-save-secret="' + escapeHtml(sp.id) + '" class="primary">Save</button>'
            + '<button data-clear-secret="' + escapeHtml(sp.id) + '">Clear</button>'
            + '</div>'
          ).join('');
          secretsHost.querySelectorAll('button[data-save-secret]').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const id = btn.getAttribute('data-save-secret');
              const inp = $('sec-input-' + id);
              const val = String(inp?.value || '').trim();
              if (!val) { showToast('Enter an API key first'); return; }
              try {
                await apiPost('/api/agent/secrets', { [id]: val });
                inp.value = '';
                showToast('Saved key for ' + id);
              } catch (err) { showToast('Error: ' + err.message); }
            });
          });
          secretsHost.querySelectorAll('button[data-clear-secret]').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const id = btn.getAttribute('data-clear-secret');
              try {
                await apiPost('/api/agent/secrets', { [id]: '' });
                const inp = $('sec-input-' + id);
                if (inp) inp.value = '';
                showToast('Cleared stored key for ' + id);
              } catch (err) { showToast('Error: ' + err.message); }
            });
          });
        }

        const cloudMap = new Map((agent.cloudProviders || []).map((c) => [c.id, c]));
        const secretMap = agent.secrets || {};
        for (const sp of SECRET_PROVIDERS_UI) {
          const badge = $('sec-badge-' + sp.id);
          if (!badge) continue;
          const sec = secretMap[sp.id];
          const c = cloudMap.get(sp.id);
          if (sec && sec.configured) {
            badge.textContent = String(sec.source || 'file').toUpperCase() + (sec.masked ? ' ' + sec.masked : '');
            badge.style.color = '#86efac';
          } else if (c && c.configured) {
            badge.textContent = String(c.authSource || 'file').toUpperCase() + (c.maskedSecret ? ' ' + c.maskedSecret : '');
            badge.style.color = '#86efac';
          } else {
            badge.textContent = 'NOT SET';
            badge.style.color = 'var(--muted)';
          }
        }
      }

      function renderState() {
        if (!state) return;

        const paused = Boolean(state.proxy?.paused);
        $('paused-banner').classList.toggle('show', paused);
        const pauseBtn = $('btn-pause');
        pauseBtn.textContent = paused ? 'Resume Proxy' : 'Pause Proxy (Kill-Switch)';
        pauseBtn.className = paused ? 'success' : 'danger';

        const ro = Boolean(state.settings?.readOnlyMode);
        const roBtn = $('btn-readonly');
        roBtn.textContent = ro ? 'Read-Only: ON' : 'Read-Only: OFF';
        roBtn.className = ro ? 'warn' : '';

        const pw = state.playwright || {};
        $('pw-status').textContent = (pw.status || 'unknown').toUpperCase();
        $('pw-meta').textContent = '127.0.0.1:' + (pw.port || '—') + ' • mode: ' + (pw.browserMode || '—') + (pw.pid ? ' • PID ' + pw.pid : '') + (pw.restartCount ? ' • restarts: ' + pw.restartCount : '');

        const proxy = state.proxy || {};
        $('proxy-status').textContent = paused ? 'PAUSED' : (ro ? 'READ-ONLY' : (proxy.running ? 'LISTENING' : 'STOPPED'));
        $('proxy-meta').textContent = '127.0.0.1:' + (proxy.port || '—') + ' • Active: ' + (proxy.activeConnections || 0) + ' • Total: ' + (proxy.totalForwarded || 0);

        const ts = state.tailscale || {};
        const funnelBtn = $('btn-funnel');
        if (ts.active) {
          $('funnel-status').textContent = 'PUBLIC (ON)';
          $('funnel-meta').textContent = (ts.dnsName || '—') + ':' + ts.httpsPort + (ts.funnelPath || '/');
          funnelBtn.textContent = 'Turn Funnel OFF';
          funnelBtn.className = 'danger';
        } else {
          $('funnel-status').textContent = ts.available ? 'OFF (LOCAL ONLY)' : 'UNAVAILABLE';
          $('funnel-meta').textContent = ts.conflict || ts.error || ('Mount: :' + ts.httpsPort + (ts.funnelPath || '/'));
          funnelBtn.textContent = 'Turn Funnel ON';
          funnelBtn.className = 'primary';
        }

        const idle = state.idle || {};
        $('idle-status').textContent = !idle.enabled ? 'Auto-Off Disabled' : (!idle.armed ? 'Idle: Standby' : 'Auto-Off in ' + fmtDuration(idle.remainingMs));

        const rl = state.rateLimit || {};
        $('rl-meta').textContent = 'Failed auths: ' + (rl.totalFailedAttempts || 0) + ' • Locked IPs: ' + ((rl.lockedIps || []).length) + ' • 429s: ' + (rl.totalBlockedResponses || 0);

        const tel = state.telemetry || {};
        $('tel-latency').textContent = tel.sampleCount ? (tel.p50Ms + 'ms / ' + tel.p95Ms + 'ms') : '—';
        $('tel-saved').textContent = fmtBytes(tel.totalBytesSaved);
        $('tel-saved-detail').textContent = 'HTTP: ' + fmtBytes(tel.httpBytesSaved) + ' • Screenshots: ' + fmtBytes(tel.screenshotBytesSaved);
        $('tel-sessions').textContent = 'Auto-Recovered Sessions: ' + (tel.sessionsRecovered || 0);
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
        $('btn-reveal').textContent = revealToken ? 'Hide Token' : 'Reveal Token';
        $('snippet-box').textContent = buildSnippetText(activeSnippet, !revealToken);

        const qrTarget = urls.publicMcp ? 'publicMcp' : 'localMcp';
        const qrKey = (urls.publicMcp || urls.localMcp || '');
        const qrImg = $('qr-img');
        const qrPlaceholder = $('qr-placeholder');
        if (revealToken && qrKey) {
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

        const otherMounts = (ts.existingMounts || []).map((m) => m.hostPort + m.mountPath + ' -> ' + m.proxyTarget);
        $('mounts-meta').textContent = otherMounts.length ? 'Active Tailscale mounts: ' + otherMounts.join(' | ') : '';

        pendingApprovals = state.approvals || [];
        renderApprovals();

        const logs = pw.logs || [];
        $('pw-logs').textContent = logs.length
          ? logs.map((l) => '[' + l.timestamp.slice(11, 19) + '] [' + l.stream + '] ' + l.text).join('\\n')
          : '(no logs yet)';

        renderAgentSection();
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
        state = await res.json();
        auditEntries = state.audit || [];
        renderState();
        populateSettingsForm();
        renderAudit();
      }

      function connectEvents() {
        const es = new EventSource('/api/events');
        es.onopen = () => { $('sse-dot').className = 'dot ok'; $('sse-label').textContent = 'Live'; };
        es.onerror = () => { $('sse-dot').className = 'dot warn'; $('sse-label').textContent = 'Reconnecting'; };
        es.addEventListener('entry', (ev) => {
          auditEntries.unshift(JSON.parse(ev.data));
          if (auditEntries.length > 500) auditEntries.length = 500;
          renderAudit();
        });
        es.addEventListener('state', (ev) => {
          state = JSON.parse(ev.data);
          renderState();
        });
        es.addEventListener('approval_requested', (ev) => {
          const item = JSON.parse(ev.data);
          pendingApprovals = pendingApprovals.filter((a) => a.id !== item.id);
          pendingApprovals.unshift(item);
          renderApprovals();
          showToast('Approval requested: ' + item.toolName);
        });
        es.addEventListener('approval_resolved', (ev) => {
          const item = JSON.parse(ev.data);
          pendingApprovals = pendingApprovals.filter((a) => a.id !== item.id);
          renderApprovals();
        });
        es.addEventListener('screenshot', (ev) => {
          const meta = JSON.parse(ev.data);
          screenshots = [meta, ...screenshots.filter((s) => s.id !== meta.id)].slice(0, 10);
          renderScreenshots();
        });
        es.addEventListener('cleared', () => { auditEntries = []; renderAudit(); });
      }

      $('btn-pause').addEventListener('click', async () => {
        try { const next = !Boolean(state?.proxy?.paused); await apiPost('/api/pause', { paused: next }); showToast(next ? 'Proxy paused (Kill-Switch ON)' : 'Proxy resumed'); }
        catch (err) { showToast('Error: ' + err.message); }
      });
      $('btn-resume-banner').addEventListener('click', async () => {
        try { await apiPost('/api/pause', { paused: false }); showToast('Proxy resumed'); }
        catch (err) { showToast('Error: ' + err.message); }
      });
      $('btn-readonly').addEventListener('click', async () => {
        try {
          const next = !Boolean(state?.settings?.readOnlyMode);
          await apiPost('/api/settings', { readOnlyMode: next });
          populateSettingsForm();
          showToast(next ? 'Read-Only Mode ON' : 'Read-Only Mode OFF');
        } catch (err) { showToast('Error: ' + err.message); }
      });
      $('btn-funnel').addEventListener('click', async () => {
        try { const next = !Boolean(state?.tailscale?.active); await apiPost('/api/funnel', { enabled: next }); showToast(next ? 'Tailscale Funnel enabled' : 'Tailscale Funnel disabled'); }
        catch (err) { showToast('Funnel error: ' + err.message); }
      });
      $('btn-restart-pw').addEventListener('click', async () => {
        try { showToast('Restarting Playwright MCP...'); await apiPost('/api/playwright/restart'); showToast('Playwright MCP restarted'); }
        catch (err) { showToast('Restart failed: ' + err.message); }
      });
      $('btn-reveal').addEventListener('click', () => { revealToken = !revealToken; renderState(); });
      $('btn-rotate').addEventListener('click', async () => {
        if (!confirm('Rotate secret token? Existing MCP clients will immediately get 403 until updated with the new URL.')) return;
        try { await apiPost('/api/token/rotate'); showToast('Secret token rotated live'); }
        catch (err) { showToast('Rotate failed: ' + err.message); }
      });
      $('btn-clear-rl').addEventListener('click', async () => {
        try { await apiPost('/api/rate-limit/clear'); showToast('Rate-limit lockouts cleared'); }
        catch (err) { showToast('Error: ' + err.message); }
      });
      $('btn-clear-audit').addEventListener('click', async () => {
        try { await apiPost('/api/audit/clear'); showToast('Audit view cleared'); }
        catch (err) { showToast('Error: ' + err.message); }
      });
      $('btn-agent-probe').addEventListener('click', async () => {
        try { showToast('Scanning local & cloud LLM runners...'); await apiPost('/api/agent/probe'); showToast('Runner scan complete'); }
        catch (err) { showToast('Probe error: ' + err.message); }
      });
      $('btn-agent-test').addEventListener('click', async () => {
        try {
          showToast('Testing active LLM provider...');
          const res = await apiPost('/api/agent/test', {});
          if (res.ok) {
            showToast('LLM OK (' + res.providerId + ' / ' + res.model + ' in ' + res.latencyMs + 'ms): ' + res.reply);
          } else {
            showToast('LLM Test Failed: ' + (res.error || 'Unknown error'));
          }
        } catch (err) { showToast('Test error: ' + err.message); }
      });
      $('btn-save-agent-settings').addEventListener('click', async () => {
        try {
          const splitCsv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
          await apiPost('/api/settings', {
            agentEnabled: $('set-agent-enabled').checked,
            agentFallbackEnabled: $('set-agent-fallback').checked,
            agentVisionFallback: $('set-agent-vision').checked,
            agentProvider: $('set-agent-provider').value,
            agentModel: $('set-agent-model').value,
            agentMaxSteps: Number($('set-agent-steps').value || 15),
            agentTimeoutMs: Number($('set-agent-timeout').value || 120) * 1000,
            agentLlmTimeoutMs: Number($('set-agent-llm-timeout').value || 30) * 1000,
            agentCloudFallbackOrder: splitCsv($('set-agent-fallback-order').value),
            agentCustomLocalUrl: $('set-custom-local-url').value,
            agentCustomLocalModel: $('set-custom-local-model').value,
            agentCustomCloudUrl: $('set-custom-cloud-url').value,
            agentCustomCloudModel: $('set-custom-cloud-model').value,
            agentGoogleAiModel: $('set-google-ai-model').value,
            agentOpenRouterModel: $('set-openrouter-model').value,
            agentOpenAiModel: $('set-openai-model').value,
            agentAnthropicModel: $('set-anthropic-model').value,
            agentVertexProject: $('set-vertex-project').value,
            agentVertexLocation: $('set-vertex-loc').value,
            agentVertexModel: $('set-vertex-model').value,
          });
          populateSettingsForm();
          showToast('Task Agent settings saved');
        } catch (err) { showToast('Save failed: ' + err.message); }
      });
      $('btn-save-settings').addEventListener('click', async () => {
        try {
          const splitCsv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
          const idleMin = Math.max(0, Number($('set-idle-min').value || 0));
          await apiPost('/api/settings', {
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
            idleTimeoutMs: idleMin * 60000,
          });
          populateSettingsForm();
          showToast('Settings saved to config.json');
        } catch (err) { showToast('Save failed: ' + err.message); }
      });

      document.querySelectorAll('button[data-extend]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const minutes = Number(btn.getAttribute('data-extend'));
          try {
            await apiPost('/api/idle/extend', { minutes });
            showToast('Extended Funnel timer by +' + minutes + 'm');
          } catch (err) { showToast('Extend failed: ' + err.message); }
        });
      });

      $('btn-clear-shots').addEventListener('click', async () => {
        try { await apiPost('/api/screenshots/clear'); screenshots = []; renderScreenshots(); showToast('Screenshot gallery cleared'); }
        catch (err) { showToast('Error: ' + err.message); }
      });

      $('lightbox').addEventListener('click', () => { $('lightbox').classList.remove('show'); });

      $('filter-outcome').addEventListener('change', renderAudit);
      $('search-audit').addEventListener('input', renderAudit);

      document.querySelectorAll('button.tab').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeSnippet = btn.getAttribute('data-snippet') || 'web';
          document.querySelectorAll('button.tab').forEach((b) => b.classList.toggle('active', b === btn));
          $('snippet-box').textContent = buildSnippetText(activeSnippet, !revealToken);
        });
      });

      $('btn-copy-snippet').addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(buildSnippetText(activeSnippet, false)); showToast('Copied snippet (with live token)'); }
        catch { showToast('Clipboard blocked; click Reveal Token to copy manually.'); }
      });

      document.querySelectorAll('button[data-copy]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const key = btn.getAttribute('data-copy');
          const value = state?.urls?.[key];
          if (!value) { showToast('URL not available'); return; }
          try { await navigator.clipboard.writeText(value); showToast('Copied URL to clipboard'); }
          catch { showToast('Clipboard blocked; click Reveal Token to copy manually.'); }
        });
      });

      setInterval(() => {
        if (state?.idle?.armed && typeof state.idle.remainingMs === 'number') {
          const prev = state.idle.remainingMs;
          state.idle.remainingMs = Math.max(0, state.idle.remainingMs - 1000);
          $('idle-status').textContent = 'Auto-Off in ' + fmtDuration(state.idle.remainingMs);
          if (prev > 0 && state.idle.remainingMs === 0) {
            setTimeout(() => { loadInitial().catch(() => {}); }, 1500);
          }
        }
        if (pendingApprovals.length) {
          pendingApprovals = pendingApprovals.map((a) => ({ ...a, remainingMs: Math.max(0, (a.remainingMs || 0) - 1000) }));
          pendingApprovals.forEach((a) => {
            const el = document.querySelector('.approval-ttl[data-id="' + a.id + '"]');
            if (el) el.textContent = fmtDuration(a.remainingMs);
          });
        }
      }, 1000);

      loadInitial().then(connectEvents).catch((err) => showToast('Init error: ' + err.message));
    })();
  </script>
</body>
</html>`;
}
