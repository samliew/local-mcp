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
  <title>Local Browser — Control &amp; Audit Dashboard</title>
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
    html { scroll-behavior: smooth; }
    body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 16px; line-height: 1.5; }
    .sticky-header {
      position: sticky;
      top: 0;
      z-index: 30;
      background: rgba(11, 16, 32, 0.94);
      backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
    }
    .sticky-inner { max-width: 1200px; margin: 0 auto; padding: 12px 20px 10px; }
    .header-top { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; }
    .section-nav { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; padding-top: 8px; border-top: 1px solid rgba(38, 52, 86, 0.65); }
    .nav-link {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 14px;
      font-weight: 600;
      color: var(--muted);
      background: rgba(23, 33, 59, 0.65);
      border: 1px solid var(--border);
      text-decoration: none;
      transition: color .12s, border-color .12s, background .12s;
    }
    .nav-link:hover { color: #e0f2fe; border-color: var(--accent); background: rgba(56, 189, 248, 0.14); }
    .wrap { max-width: 1200px; margin: 0 auto; padding: 18px 20px 32px; }
    .section[id], #sec-overview, #sec-setup { scroll-margin-top: 122px; }
    h1 { margin: 0; font-size: 24px; letter-spacing: -0.01em; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .sub { color: var(--muted); font-size: 14px; }
    .badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 14px; font-weight: 600; background: var(--panel-2); border: 1px solid var(--border); }
    .autosave-pill { font-size: 14px; font-weight: 600; padding: 2px 9px; border-radius: 999px; background: rgba(34,197,94,.12); border: 1px solid rgba(34,197,94,.35); color: #86efac; }
    .autosave-pill.saving { background: rgba(56,189,248,.14); border-color: rgba(56,189,248,.45); color: #bae6fd; }
    .autosave-pill.err { background: rgba(239,68,68,.16); border-color: rgba(239,68,68,.5); color: #fecaca; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
    .dot.ok { background: var(--green); box-shadow: 0 0 8px rgba(34,197,94,.6); }
    .dot.warn { background: var(--amber); box-shadow: 0 0 8px rgba(245,158,11,.6); }
    .dot.err { background: var(--red); box-shadow: 0 0 8px rgba(239,68,68,.6); }
    .banner { display: none; padding: 12px 16px; border-radius: 10px; margin-bottom: 16px; font-weight: 600; background: rgba(239,68,68,.15); border: 1px solid rgba(239,68,68,.55); color: #fecaca; align-items: center; justify-content: space-between; gap: 12px; }
    .banner.show { display: flex; }
    .approval-box { display: none; background: rgba(245,158,11,.12); border: 1px solid rgba(245,158,11,.6); border-radius: 12px; padding: 14px 16px; margin-bottom: 16px; }
    .approval-box.show { display: block; }
    .approval-item { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; padding: 10px 0; border-top: 1px solid rgba(245,158,11,.25); }
    .approval-item:first-of-type { border-top: 0; }
    .setup-card { background: linear-gradient(135deg, rgba(56,189,248,.10), rgba(18,26,47,.95)); border: 1px solid rgba(56,189,248,.45); border-radius: 12px; padding: 14px 16px; margin-bottom: 18px; }
    .setup-card.hidden { display: none; }
    .setup-steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 12px; margin-top: 12px; }
    .setup-step { background: #090e1c; border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; justify-content: space-between; }
    .setup-step.done { border-color: rgba(34,197,94,.5); background: rgba(34,197,94,.06); }
    .setup-step.skipped { opacity: .6; }
    .setup-step-title { font-weight: 700; font-size: 15px; display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .setup-step-list { margin: 6px 0 0; padding-left: 18px; font-size: 14px; color: var(--muted); line-height: 1.5; }
    .setup-step-list li { margin-bottom: 4px; }
    .setup-code { font-family: var(--mono); font-size: 14px; background: #121a2f; border: 1px solid var(--border); border-radius: 4px; padding: 1px 5px; color: #dbeafe; word-break: break-all; }
    .setup-step-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; align-items: center; }
    .setup-step-actions button, .setup-step-actions a.btn { padding: 5px 10px; font-size: 14px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .card h2 { margin: 0 0 10px; font-size: 15px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
    .metric { font-size: 22px; font-weight: 700; margin-bottom: 4px; }
    .meta { color: var(--muted); font-size: 14px; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    button, a.btn { display: inline-flex; align-items: center; justify-content: center; text-decoration: none; background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 7px 12px; font-size: 15px; font-weight: 600; cursor: pointer; transition: background .12s, border-color .12s; }
    button:hover, a.btn:hover { background: #1f2d52; border-color: #3a4f82; }
    button:disabled { opacity: .5; cursor: not-allowed; }
    button.primary, a.btn.primary { background: rgba(56,189,248,.16); border-color: rgba(56,189,248,.5); color: #bae6fd; }
    button.warn { background: rgba(245,158,11,.18); border-color: rgba(245,158,11,.55); color: #fde68a; }
    button.danger { background: rgba(239,68,68,.18); border-color: rgba(239,68,68,.55); color: #fecaca; }
    button.success { background: rgba(34,197,94,.16); border-color: rgba(34,197,94,.5); color: #bbf7d0; }
    .url-row { display: grid; grid-template-columns: 150px 1fr auto; gap: 8px; align-items: center; margin-bottom: 8px; }
    .url-label { font-size: 14px; color: var(--muted); font-weight: 600; }
    .url-val { font-family: var(--mono); font-size: 14px; background: #090e1c; border: 1px solid var(--border); border-radius: 6px; padding: 7px 10px; overflow-x: auto; white-space: nowrap; color: #dbeafe; }
    .section { margin-bottom: 18px; }
    details.sec-details > summary.section-summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      justify-content: space-between;
      user-select: none;
    }
    details.sec-details > summary.section-summary::-webkit-details-marker { display: none; }
    .summary-left { display: inline-flex; align-items: center; gap: 8px; font-weight: 700; color: var(--accent); text-transform: uppercase; font-size: 14px; letter-spacing: .06em; }
    .chevron { display: inline-block; transition: transform .15s; font-size: 14px; color: var(--muted); }
    details.sec-details:not([open]) > summary.section-summary .chevron { transform: rotate(-90deg); }
    .sec-body { margin-top: 12px; }
    .subpanel { border-top: 1px solid var(--border); margin-top: 14px; padding-top: 12px; }
    .subpanel-title { font-size: 14px; font-weight: 700; color: var(--text); margin-bottom: 8px; text-transform: uppercase; letter-spacing: .04em; }
    select, input[type="text"], input[type="number"], input[type="password"] { background: #090e1c; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; font-size: 15px; }
    .provider-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(235px, 1fr)); gap: 10px; margin: 10px 0 14px; }
    .provider-card { background: #090e1c; border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
    .provider-card.disabled { opacity: .55; }
    .provider-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .provider-title { display: flex; align-items: center; gap: 7px; font-weight: 600; font-size: 15px; min-width: 0; }
    .card-field { display: flex; flex-direction: column; gap: 3px; margin-top: 2px; }
    .card-field label { font-size: 14px; color: var(--muted); font-weight: 600; }
    .card-field input, .card-field select { width: 100%; font-size: 14px; padding: 4px 8px; }
    .switch { position: relative; display: inline-block; width: 36px; height: 20px; flex-shrink: 0; cursor: pointer; }
    .switch input { opacity: 0; width: 0; height: 0; position: absolute; }
    .slider { position: absolute; inset: 0; background: #263456; border-radius: 999px; transition: background .15s; }
    .slider::before { content: ""; position: absolute; height: 14px; width: 14px; left: 3px; top: 3px; background: #e6edf9; border-radius: 50%; transition: transform .15s; }
    .switch input:checked + .slider { background: var(--green); }
    .switch input:checked + .slider::before { transform: translateX(16px); }
    .toggle-list { display: flex; flex-direction: column; gap: 10px; }
    .toggle-field { display: flex; flex-direction: column; gap: 3px; padding: 8px 10px; background: #090e1c; border: 1px solid var(--border); border-radius: 8px; }
    .toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; }
    .toggle-title { font-size: 15px; font-weight: 600; color: var(--text); }
    .field-desc { font-size: 14px; color: var(--muted); line-height: 1.4; }
    .secret-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 8px; padding: 8px 10px; background: #090e1c; border: 1px solid var(--border); border-radius: 8px; }
    .secret-meta { display: flex; align-items: center; gap: 10px; min-width: 240px; flex: 0 1 280px; }
    .secret-input-group { display: flex; flex: 1 1 340px; gap: 6px; align-items: center; }
    .secret-input-group input { flex: 1; min-width: 160px; }
    .split { display: grid; grid-template-columns: 1fr 220px; gap: 16px; align-items: start; }
    @media (max-width: 820px) { .split { grid-template-columns: 1fr; } }
    .qr-box { background: #ffffff; border-radius: 10px; padding: 10px; text-align: center; }
    .qr-box img { width: 180px; height: 180px; display: block; margin: 0 auto; }
    .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 8px; }
    .tab { padding: 5px 10px; font-size: 14px; }
    .tab.active { background: rgba(56,189,248,.22); border-color: var(--accent); color: #e0f2fe; }
    pre.snippet, pre.logs { margin: 0; background: #090e1c; border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-family: var(--mono); font-size: 14px; color: #cbd5e1; white-space: pre-wrap; word-break: break-word; overflow: auto; }
    pre.logs { max-height: 220px; }
    .settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; margin-top: 10px; }
    .field { display: flex; flex-direction: column; gap: 6px; }
    .field > label { font-size: 14px; color: var(--muted); font-weight: 600; }
    .fallback-lists { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin-top: 12px; }
    .fallback-box { background: #090e1c; border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; }
    .fallback-box-title { font-size: 14px; font-weight: 700; color: var(--text); margin-bottom: 4px; }
    .fallback-list { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; min-height: 36px; }
    .fallback-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 9px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      cursor: grab;
      user-select: none;
      transition: border-color .12s, background .12s, opacity .12s;
    }
    .fallback-item:active { cursor: grabbing; }
    .fallback-item.dragging { opacity: .45; }
    .fallback-item.drag-over { border-color: var(--accent); background: rgba(56,189,248,.12); }
    .fallback-item-left { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 14px; font-weight: 600; }
    .drag-handle { color: var(--muted); font-family: var(--mono); font-size: 15px; }
    .rank-pill { font-family: var(--mono); font-size: 14px; color: var(--accent); background: rgba(56,189,248,.12); border-radius: 4px; padding: 1px 5px; }
    .fallback-arrows { display: flex; gap: 4px; }
    .fallback-arrows button { padding: 2px 6px; font-size: 14px; border-radius: 5px; }
    .inline-test-result { display: none; margin-top: 8px; padding: 7px 9px; border-radius: 8px; font-size: 14px; line-height: 1.35; align-items: flex-start; justify-content: space-between; gap: 8px; word-break: break-word; }
    .inline-test-result.show { display: flex; }
    .inline-test-result.ok { background: rgba(34,197,94,.14); border: 1px solid rgba(34,197,94,.45); color: #bbf7d0; }
    .inline-test-result.err { background: rgba(239,68,68,.16); border: 1px solid rgba(239,68,68,.55); color: #fecaca; }
    .inline-test-close { padding: 0 5px; font-size: 15px; line-height: 1.2; background: transparent; border-color: transparent; color: inherit; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: 14px; text-transform: uppercase; letter-spacing: .05em; }
    .mono { font-family: var(--mono); }
    .pill { display: inline-block; padding: 2px 7px; border-radius: 6px; font-size: 14px; font-weight: 700; }
    .pill.allowed { background: rgba(34,197,94,.18); color: #86efac; }
    .pill.denied, .pill.policy_blocked, .pill.approval_denied, .pill.error { background: rgba(239,68,68,.2); color: #fca5a5; }
    .pill.rate_limited, .pill.paused { background: rgba(245,158,11,.22); color: #fcd34d; }
    .table-wrap { max-height: 400px; overflow: auto; border: 1px solid var(--border); border-radius: 10px; background: #0d1426; }
    .shots-strip { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 10px; }
    .shot-card { background: #090e1c; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; cursor: pointer; transition: border-color .12s; }
    .shot-card:hover { border-color: var(--accent); }
    .shot-card img { width: 100%; height: 110px; object-fit: cover; display: block; background: #000; }
    .shot-meta { padding: 6px 8px; font-size: 14px; color: var(--muted); }
    .tool-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .chip { background: var(--panel-2); border: 1px solid var(--border); border-radius: 6px; padding: 2px 8px; font-size: 14px; font-family: var(--mono); }
    .synthetic-tools-list { display: flex; flex-direction: column; gap: 5px; margin-top: 8px; }
    .synthetic-tool-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 8px; background: #090e1c; border: 1px solid var(--border); border-radius: 8px; font-size: 14px; }
    .synthetic-tool-row.excluded { opacity: .65; }
    .synthetic-tool-name { display: inline-flex; align-items: center; gap: 7px; font-family: var(--mono); font-size: 14px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lightbox { position: fixed; inset: 0; background: rgba(2,6,23,.88); display: none; align-items: center; justify-content: center; padding: 24px; z-index: 40; cursor: zoom-out; }
    .lightbox.show { display: flex; }
    .lightbox img { max-width: 94vw; max-height: 90vh; border-radius: 10px; border: 1px solid var(--border); }
    .toast { position: fixed; bottom: 18px; right: 18px; max-width: min(480px, calc(100vw - 36px)); background: #1e293b; border: 1px solid var(--accent); color: var(--text); padding: 9px 12px; border-radius: 8px; font-size: 15px; display: none; align-items: center; gap: 10px; z-index: 50; box-shadow: 0 10px 30px rgba(0,0,0,.45); }
    .toast.show { display: flex; }
    .toast.error { background: #3f151d; border-color: var(--red); color: #fecaca; }
    .toast.success { background: #122b22; border-color: var(--green); color: #bbf7d0; }
    .toast-close { padding: 1px 6px; font-size: 16px; line-height: 1.2; background: transparent; border-color: transparent; color: inherit; margin-left: auto; }
    .brand-switcher { position: relative; display: inline-flex; align-items: center; gap: 10px; }
    .brand-h1-btn { display: inline-flex; align-items: center; gap: 8px; padding: 4px 10px 4px 0; background: transparent; border: 1px solid transparent; border-radius: 8px; color: var(--text); font-size: 20px; font-weight: 700; cursor: pointer; }
    .brand-h1-btn:hover { background: var(--panel-2); border-color: var(--border); padding-left: 8px; }
    .brand-menu { position: absolute; top: calc(100% + 6px); left: 0; min-width: 240px; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 6px; box-shadow: 0 12px 32px rgba(0,0,0,.45); display: none; z-index: 60; }
    .brand-menu.open { display: flex; flex-direction: column; gap: 4px; }
    .brand-menu-item { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; border-radius: 7px; color: var(--text); text-decoration: none; font-size: 14px; font-weight: 600; }
    .brand-menu-item:hover, .brand-menu-item.active { background: rgba(56,189,248,.16); color: #e0f2fe; }
  </style>
</head>
<body>
  <header class="sticky-header">
    <div class="sticky-inner">
      <div class="header-top">
        <div>
          <div class="brand-switcher">
            <button type="button" id="brand-switcher-btn" class="brand-h1-btn" aria-haspopup="menu" aria-expanded="false">
              <h1 style="margin:0;font-size:inherit;font-weight:inherit;">Local Browser</h1>
              <span aria-hidden="true" style="font-size:14px;color:var(--muted);">▼</span>
            </button>
            <div id="brand-switcher-menu" class="brand-menu" role="menu">
              <a class="brand-menu-item" href="/" role="menuitem"><span>Local MCP (Shared)</span></a>
              <a class="brand-menu-item active" href="/browser" role="menuitem"><span>Local Browser</span></a>
              <a class="brand-menu-item" href="/folder" role="menuitem"><span>Local Folder</span></a>
            </div>
            <span class="badge"><span id="sse-dot" class="dot"></span><span id="sse-label">Connecting</span></span>
            <span id="autosave-pill" class="autosave-pill">Auto-save ON</span>
          </div>
          <div class="sub">Loopback-only operator console — never exposed via Tailscale Funnel</div>
        </div>
        <div class="controls" style="margin-top:0;">
          <button id="btn-pause" class="danger">Pause Proxy (Kill-Switch)</button>
          <button id="btn-readonly">Read-Only: OFF</button>
          <button id="btn-funnel" class="primary">Toggle Funnel</button>
          <button id="btn-restart-pw">Restart Playwright</button>
        </div>
      </div>
      <nav class="section-nav" aria-label="Dashboard Sections">
        <a class="nav-link" href="#sec-setup" id="nav-setup">Setup Guide</a>
        <a class="nav-link" href="#sec-overview">Overview</a>
        <a class="nav-link" href="#sec-telemetry">Telemetry</a>
        <a class="nav-link" href="#sec-screenshots">Screenshots</a>
        <a class="nav-link" href="#sec-connector">Connector</a>
        <a class="nav-link" href="#sec-security">Security Guardrails</a>
        <a class="nav-link" href="#sec-agent">Task Agent</a>
        <a class="nav-link" href="#sec-api-keys">API Keys</a>
        <a class="nav-link" href="#sec-audit">Audit Log</a>
        <a class="nav-link" href="#sec-logs">Process Logs</a>
      </nav>
    </div>
  </header>

  <div class="wrap">
    <div id="paused-banner" class="banner">
      <span>KILL-SWITCH ENGAGED: All incoming authenticated MCP requests are blocked (HTTP 503). Chrome remains open.</span>
      <button id="btn-resume-banner" class="success">Resume Proxy</button>
    </div>

    <div id="oauth-box" class="approval-box" style="border-color:rgba(56,189,248,.6);background:rgba(56,189,248,.10);">
      <div style="font-weight:700;color:#7dd3fc;margin-bottom:6px;">Pending OAuth 2.1 Sign-In Requests</div>
      <div id="oauth-list"></div>
    </div>

    <div id="approval-box" class="approval-box">
      <div style="font-weight:700;color:#fde68a;margin-bottom:6px;">Pending High-Risk Tool Approvals</div>
      <div id="approval-list"></div>
    </div>

    <section id="sec-setup" class="setup-card">
      <div class="header-top">
        <div>
          <span style="font-weight:700;color:var(--accent);text-transform:uppercase;font-size:14px;letter-spacing:.06em;">Getting Started — Setup Guide</span>
          <span id="setup-progress" class="badge" style="margin-left:8px;">0 / 5</span>
          <div class="sub" style="margin-top:2px;">Complete or skip these steps to get the best experience from Local MCP.</div>
        </div>
        <button id="btn-dismiss-setup">Close Setup Guide</button>
      </div>
      <div id="setup-steps-list" class="setup-steps"></div>
    </section>

    <div id="sec-overview" class="grid">
      <div class="card">
        <h2>Playwright MCP</h2>
        <div class="metric" id="pw-status">—</div>
        <div class="meta" id="pw-meta">127.0.0.1:—</div>
        <div class="field-desc" id="pw-mode-note" style="margin-top:6px;">Auto-detects the Playwright MCP Bridge extension; falls back to a managed browser window (profile) if not installed.</div>
        <div class="controls">
          <a class="btn primary" href="https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm" target="_blank" rel="noopener noreferrer">Install Bridge Extension ↗</a>
        </div>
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
        <div id="agent-test-result" class="inline-test-result" role="status">
          <span id="agent-test-result-text"></span>
          <button id="btn-close-test-result" class="inline-test-close" aria-label="Dismiss test result">×</button>
        </div>
      </div>
      <div class="card">
        <h2>Synthetic MCP Tools</h2>
        <div class="metric" id="synthetic-tools-count">—</div>
        <div class="meta" id="synthetic-tools-meta">Injected into tools/list</div>
        <div id="synthetic-tools-list" class="synthetic-tools-list"></div>
      </div>
    </div>

    <div id="sec-telemetry" class="card section">
      <details class="sec-details" data-section-id="sec-telemetry" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Performance Telemetry &amp; Bandwidth Savings</span>
          <span class="meta" id="tel-sessions">Auto-Recovered Sessions: 0</span>
        </summary>
        <div class="sec-body">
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
      </details>
    </div>

    <div id="sec-screenshots" class="card section">
      <details class="sec-details" data-section-id="sec-screenshots" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>What the AI Sees — Live Screenshot Gallery</span>
          <div class="controls no-toggle" style="margin:0;">
            <button id="btn-clear-shots">Clear Gallery</button>
          </div>
        </summary>
        <div class="sec-body">
          <div id="shots-strip" class="shots-strip">
            <div class="meta">No screenshots captured yet. When an AI calls browser_take_screenshot, optimized previews appear here.</div>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-connector" class="card section">
      <details class="sec-details" data-section-id="sec-connector" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Connector URLs, QR Code &amp; Client Snippets</span>
          <div class="controls no-toggle" style="margin:0;">
            <button id="btn-reveal">Reveal Token</button>
            <button id="btn-rotate" class="danger">Rotate Token</button>
          </div>
        </summary>
        <div class="sec-body">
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
              <div id="qr-placeholder" style="width:180px;height:180px;margin:0 auto;display:flex;align-items:center;justify-content:center;background:#e2e8f0;color:#334155;border-radius:8px;padding:12px;font-size:14px;font-weight:600;text-align:center;">
                Hidden while token is masked.<br/>Click "Reveal Token" to display QR.
              </div>
              <div style="color:#0f172a;font-size:14px;font-weight:700;margin-top:6px;">Scan for Public MCP URL</div>
            </div>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-security" class="card section">
      <details class="sec-details" data-section-id="sec-security" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Guardrails &amp; Persistent Settings (config.json)</span>
          <span class="meta">Changes auto-save &amp; apply immediately</span>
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
              <div class="field">
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
                  <div>
                    <label for="set-funnel-port">Funnel HTTPS Port</label>
                    <select id="set-funnel-port" style="width:100%;">
                      <option value="8443">8443 (Recommended)</option>
                      <option value="10000">10000</option>
                      <option value="443">443</option>
                    </select>
                  </div>
                  <div>
                    <label for="set-funnel-path">Funnel Path</label>
                    <input id="set-funnel-path" type="text" data-save-on-change-only="true" placeholder="/browser or /" style="width:100%;" />
                  </div>
                </div>
                <div class="field-desc">Port 8443 avoids root (/) OAuth discovery conflicts with EasyMCP on port 443.</div>
                <label for="set-idle-min" style="margin-top:6px;">Idle Funnel Auto-Off (minutes, 0 = disabled)</label>
                <input id="set-idle-min" type="number" min="0" max="1440" />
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

          <div class="controls">
            <button id="btn-save-settings" class="primary">Apply Now</button>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-agent" class="card section">
      <details class="sec-details" data-section-id="sec-agent" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Task Agent — Local Runners, Cloud Fallback &amp; Per-Provider Toggles</span>
          <span class="meta">Auto-saves on change</span>
        </summary>
        <div class="sec-body">
          <div class="meta" style="margin-bottom:6px;font-weight:600;">Local LLM Runners (Auto-Detected — Toggle On/Off &amp; Select Model per Card)</div>
          <div id="local-runners-grid" class="provider-grid"></div>
          <div class="meta" style="margin-bottom:6px;font-weight:600;">Cloud Fallback Providers (Configure Model per Card — Used When Local Runners Are Offline/Disabled)</div>
          <div id="cloud-providers-grid" class="provider-grid"></div>

          <div class="fallback-lists">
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

          <div class="settings-grid" style="margin-top:14px;">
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
              <label for="set-agent-provider">Primary Provider Selection</label>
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
              <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-top:6px;">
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
          <div class="controls">
            <button id="btn-save-agent-settings" class="primary">Apply Agent Settings</button>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-api-keys" class="card section">
      <details class="sec-details" data-section-id="sec-api-keys" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Write-Only Cloud &amp; Custom API Keys (~/.local-mcp/config.json)</span>
        </summary>
        <div class="sec-body">
          <div class="meta" style="margin-bottom:10px;">Stored owner-only (chmod 0600) and never returned in plaintext.</div>
          <div id="agent-secrets-list"></div>
        </div>
      </details>
    </div>

    <div id="sec-audit" class="card section">
      <details class="sec-details" data-section-id="sec-audit" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Live MCP JSON-RPC Audit Log</span>
          <div class="controls no-toggle" style="margin:0;">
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
        </summary>
        <div class="sec-body">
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

    <div id="sec-logs" class="card section">
      <details class="sec-details" data-section-id="sec-logs">
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Playwright MCP Process Logs</span>
        </summary>
        <div class="sec-body">
          <pre id="pw-logs" class="logs">(no logs yet)</pre>
        </div>
      </details>
    </div>

    <div id="sec-settings-io" class="card section">
      <details class="sec-details" data-section-id="sec-settings-io" open>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Export / Import Settings</span>
        </summary>
        <div class="sec-body">
          <div class="row" style="justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;">
            <div style="flex:1;min-width:260px;">
              <div class="field-desc" style="margin-top:0;">
                Download your current <code>config.json</code> settings as a portable JSON file for transfer to another machine, or upload a previously exported JSON file to validate and apply immediately.
                LLM API keys (<code>agentSecrets</code>) are stored in <code>config.json</code> and included when checked below (merged on import); the MCP access token (<code>token</code>) is always excluded for security.
              </div>
              <label style="display:inline-flex;align-items:center;gap:8px;margin-top:8px;font-size:14px;cursor:pointer;">
                <input id="export-include-secrets" type="checkbox" checked />
                <span>Include LLM API keys in export</span>
              </label>
              <div id="settings-io-status" class="muted" style="font-size:14px;margin-top:6px;"></div>
            </div>
            <div class="row" style="gap:8px;flex-wrap:wrap;">
              <button id="btn-export-settings" class="primary">Export Settings JSON</button>
              <button id="btn-import-settings">Import Settings JSON…</button>
              <input id="import-settings-file" type="file" accept=".json,application/json" style="display:none" />
            </div>
          </div>
        </div>
      </details>
    </div>
  </div>
  <div id="lightbox" class="lightbox"><img id="lightbox-img" alt="Zoomed screenshot" /></div>
  <div id="toast" class="toast" role="status" aria-live="polite">
    <span id="toast-text"></span>
    <button id="toast-close" class="toast-close" aria-label="Dismiss notification">×</button>
  </div>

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
      let lastLocalOrderKey = '';
      let lastCloudOrderKey = '';
      let lastSetupKey = '';
      let lastSyntheticToolsKey = '';
      let pauseBusy = false;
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

        let funnelActionHtml = '<button type="button" class="primary" data-setup-action="enable-funnel">Enable Funnel Now (One-Click)</button>';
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
              '<a class="btn primary" href="' + BRIDGE_EXT_URL + '" target="_blank" rel="noopener noreferrer">Open Web Store ↗</a>'
              + '<button type="button" data-setup-action="restart-pw">Restart Playwright</button>',
          },
          {
            id: 'setup_funnel',
            title: '2. Setup Tailscale Funnel (:' + escapeHtml(port) + ')',
            steps: [
              'Install Tailscale and sign in (<span class="setup-code">tailscale up</span>) on this machine.',
              'In the Tailscale Admin Console, enable <strong>HTTPS Certificates</strong> (DNS tab) and grant <span class="setup-code">funnel</span> in <strong>Access Controls</strong> (<span class="setup-code">nodeAttrs</span>).',
              'Click <strong>Enable Funnel Now</strong> below for one-click setup, or run: <span class="setup-code">' + escapeHtml(funnelCmd) + '</span>',
              'Port <span class="setup-code">' + escapeHtml(port) + '</span> keeps OAuth discovery isolated from EasyMCP on <span class="setup-code">:443</span>.'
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
              '<button type="button" class="primary" data-setup-action="copy-mcp-url">Copy MCP URL</button>'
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
              '<button type="button" data-setup-action="probe-agent">Re-scan Runners</button>'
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

      function setAutoSaveStatus(mode, text) {
        const pill = $('autosave-pill');
        if (!pill) return;
        pill.textContent = text;
        pill.className = 'autosave-pill' + (mode === 'saving' ? ' saving' : (mode === 'err' ? ' err' : ''));
      }

      function showToast(msg, opts) {
        const type = opts?.type || 'info';
        const durationMs = typeof opts?.durationMs === 'number'
          ? opts.durationMs
          : (type === 'error' ? 10000 : 2800);
        const el = $('toast');
        $('toast-text').textContent = msg;
        el.className = 'toast show' + (type === 'error' ? ' error' : (type === 'success' ? ' success' : ''));
        clearTimeout(showToast._t);
        if (durationMs > 0) {
          showToast._t = setTimeout(() => el.classList.remove('show'), durationMs);
        }
      }

      $('toast-close').addEventListener('click', () => {
        clearTimeout(showToast._t);
        $('toast').classList.remove('show');
      });

      function showTestResult(ok, text) {
        const box = $('agent-test-result');
        $('agent-test-result-text').textContent = text;
        box.className = 'inline-test-result show ' + (ok ? 'ok' : 'err');
      }

      $('btn-close-test-result').addEventListener('click', () => {
        $('agent-test-result').classList.remove('show');
      });

      document.querySelectorAll('.no-toggle').forEach((el) => {
        el.addEventListener('click', (ev) => ev.stopPropagation());
      });

      document.querySelectorAll('details.sec-details[data-section-id]').forEach((details) => {
        details.addEventListener('toggle', () => {
          const secId = details.getAttribute('data-section-id');
          if (!secId) return;
          const nextCollapsed = !details.open;
          const current = { ...(state?.settings?.dashboardCollapsedSections || {}) };
          if (Boolean(current[secId]) === nextCollapsed) return;
          current[secId] = nextCollapsed;
          if (!state) state = { settings: {} };
          if (!state.settings) state.settings = {};
          state.settings.dashboardCollapsedSections = current;
          void saveSettingPatch({ dashboardCollapsedSections: current }, null);
        });
      });

      document.querySelectorAll('.section-nav a.nav-link').forEach((link) => {
        link.addEventListener('click', () => {
          const href = link.getAttribute('href') || '';
          if (!href.startsWith('#')) return;
          const targetId = href.slice(1);
          if (targetId === 'sec-setup') {
            if (state?.settings?.dashboardSetupDismissed) {
              void saveSettingPatch({ dashboardSetupDismissed: false }, null);
            }
            $('sec-setup').classList.remove('hidden');
            return;
          }
          const target = document.getElementById(targetId);
          const details = target?.querySelector('details.sec-details');
          if (details && !details.open) {
            details.open = true;
          }
        });
      });

      function renderSetupGuide() {
        const s = state?.settings || {};
        const dismissed = Boolean(s.dashboardSetupDismissed);
        const setupCard = $('sec-setup');
        setupCard.classList.toggle('hidden', dismissed);
        const stepStates = s.dashboardSetupSteps || {};
        const steps = getSetupSteps();
        const doneCount = steps.filter((st) => stepStates[st.id] === 'done').length;
        $('setup-progress').textContent = doneCount + ' / ' + steps.length + ' done';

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
          const badge = status === 'done' ? '✓ Done' : (status === 'skipped' ? 'Skipped' : 'Pending');
          return '<div class="setup-step ' + escapeHtml(status) + '">'
            + '<div>'
            + '<div class="setup-step-title"><span>' + escapeHtml(st.title) + '</span><span class="meta">' + badge + '</span></div>'
            + '<ol class="setup-step-list">' + st.steps.map((item) => '<li>' + item + '</li>').join('') + '</ol>'
            + '</div>'
            + '<div class="setup-step-actions">'
            + st.actionHtml
            + (status !== 'done'
                ? '<button type="button" class="success" data-setup-step="' + escapeHtml(st.id) + '" data-setup-val="done">Done</button>'
                : '<button type="button" data-setup-step="' + escapeHtml(st.id) + '" data-setup-val="pending">Undo</button>')
            + (status === 'pending'
                ? '<button type="button" data-setup-step="' + escapeHtml(st.id) + '" data-setup-val="skipped">Skip</button>'
                : '')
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
                showToast('Clipboard blocked; click Reveal Token in Connector URLs.', { type: 'error' });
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
        void saveSettingPatch({ dashboardSetupDismissed: true }, 'Setup Guide hidden (re-open anytime from header nav)');
      });

      function syncCollapsedSections() {
        const collapsedMap = state?.settings?.dashboardCollapsedSections || {};
        document.querySelectorAll('details.sec-details[data-section-id]').forEach((details) => {
          const secId = details.getAttribute('data-section-id');
          if (!secId) return;
          const shouldCollapse = Boolean(collapsedMap[secId]);
          if (details.open === shouldCollapse) {
            details.open = !shouldCollapse;
          }
        });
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

      function renderOAuthPending() {
        const box = $('oauth-box');
        const list = $('oauth-list');
        if (!box || !list) return;
        const items = Array.isArray(state && state.pendingOAuth) ? state.pendingOAuth : [];
        if (!items.length) {
          box.classList.remove('show');
          list.innerHTML = '';
          return;
        }
        box.classList.add('show');
        list.innerHTML = items.map((p) =>
          '<div class="approval-item">'
          + '<div><strong>' + escapeHtml(p.clientName || 'MCP Client') + '</strong> <span class="badge mono">' + escapeHtml(p.userCode || '') + '</span>'
          + '<div class="meta">Scopes: ' + escapeHtml((p.requestedScopes || []).join(', ')) + '</div></div>'
          + '<div class="controls" style="margin:0;">'
          + '<button class="success" data-oauth-decide="approve" data-request-id="' + escapeHtml(p.requestId) + '">Approve</button>'
          + '<button class="danger" data-oauth-decide="deny" data-request-id="' + escapeHtml(p.requestId) + '">Deny</button>'
          + '</div></div>'
        ).join('');
        list.querySelectorAll('button[data-oauth-decide]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const approve = btn.getAttribute('data-oauth-decide') === 'approve';
            const requestId = btn.getAttribute('data-request-id') || '';
            try {
              await apiPost('/api/oauth/pending/' + encodeURIComponent(requestId), { approve });
              state.pendingOAuth = (state.pendingOAuth || []).filter((x) => x.requestId !== requestId);
              renderOAuthPending();
              showToast(approve ? 'OAuth approved' : 'OAuth denied', { type: approve ? 'success' : 'info' });
            } catch (err) {
              showToast('Error: ' + err.message, { type: 'error' });
            }
          });
        });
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
              showToast(approved ? 'Tool call approved' : 'Tool call denied', { type: approved ? 'success' : 'info' });
            } catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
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
        setVal('set-idle-min', String(Math.round((s.idleTimeoutMs || 0) / 60000)));
        setVal('set-funnel-port', String(s.funnelHttpsPort || 8443));
        setVal('set-funnel-path', s.funnelPath || '/');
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
        setVal('set-agent-provider', s.agentProvider || 'auto');
        setVal('set-humanize-mode', s.humanizeMode || 'careful');
        setVal('set-agent-steps', String(s.agentMaxSteps || 15));
        setVal('set-agent-timeout', String(Math.round((s.agentTimeoutMs || 120000) / 1000)));
        setVal('set-agent-llm-timeout', String(Math.round((s.agentLlmTimeoutMs || 30000) / 1000)));
      }

      function collectSecuritySettingsPatch() {
        const splitCsv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
        const idleMin = Math.max(0, Number($('set-idle-min').value || 0));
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
          idleTimeoutMs: idleMin * 60000,
          funnelHttpsPort: Number($('set-funnel-port').value || 8443),
          funnelPath: $('set-funnel-path').value.trim(),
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
          agentProvider: $('set-agent-provider').value,
          humanizeMode: $('set-humanize-mode').value,
          agentMaxSteps: Number($('set-agent-steps').value || 15),
          agentTimeoutMs: Number($('set-agent-timeout').value || 120) * 1000,
          agentLlmTimeoutMs: Number($('set-agent-llm-timeout').value || 30) * 1000,
        };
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

      async function saveSettingPatch(patch, successMsg) {
        setAutoSaveStatus('saving', 'Saving…');
        try {
          await apiPost('/api/settings', patch);
          setAutoSaveStatus('ok', 'Saved & Applied');
          if (successMsg) showToast(successMsg, { type: 'success' });
          return true;
        } catch (err) {
          setAutoSaveStatus('err', 'Save failed');
          showToast('Save failed: ' + err.message, { type: 'error' });
          renderState();
          return false;
        }
      }

      function scheduleAutoSave(containerId, patchFn) {
        setAutoSaveStatus('saving', 'Saving…');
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
            + '<button type="button" data-move="up" data-id="' + escapeHtml(p.id) + '" aria-label="Move ' + escapeHtml(p.name) + ' up"' + (idx === 0 ? ' disabled' : '') + '>↑</button>'
            + '<button type="button" data-move="down" data-id="' + escapeHtml(p.id) + '" aria-label="Move ' + escapeHtml(p.name) + ' down"' + (idx === enabledOrdered.length - 1 ? ' disabled' : '') + '>↓</button>'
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
                  + '<input type="text" data-setting-input="agentCustomLocalUrl" value="' + escapeHtml(settings.agentCustomLocalUrl || '') + '" placeholder="http://127.0.0.1:8080/v1" /></div>'
                  + '<div class="card-field"><label>Model</label>'
                  + '<input type="text" data-setting-input="agentCustomLocalModel" value="' + escapeHtml(settings.agentCustomLocalModel || '') + '" placeholder="my-local-model" /></div>';
              }
            } else {
              const settingKey = CLOUD_MODEL_SETTING_KEY[p.id];
              const currentModel = (settingKey && settings[settingKey]) || p.selectedModel || '';
              if (p.id === 'custom_cloud') {
                cardControlsHtml +=
                  '<div class="card-field"><label>Base URL</label>'
                  + '<input type="text" data-setting-input="agentCustomCloudUrl" value="' + escapeHtml(settings.agentCustomCloudUrl || '') + '" placeholder="https://api.example.com/v1" /></div>';
              }
              if (p.id === 'google_vertex') {
                cardControlsHtml +=
                  '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">'
                  + '<div class="card-field"><label>Project ID</label>'
                  + '<input type="text" data-setting-input="agentVertexProject" value="' + escapeHtml(settings.agentVertexProject || '') + '" placeholder="my-gcp-project" /></div>'
                  + '<div class="card-field"><label>Region</label>'
                  + '<input type="text" data-setting-input="agentVertexLocation" value="' + escapeHtml(settings.agentVertexLocation || 'us-central1') + '" placeholder="us-central1" /></div>'
                  + '</div>';
              }
              if (settingKey) {
                cardControlsHtml +=
                  '<div class="card-field"><label>Model</label>'
                  + '<input type="text" data-cloud-model="' + escapeHtml(p.id) + '" data-setting-input="' + escapeHtml(settingKey) + '" value="' + escapeHtml(currentModel) + '" placeholder="' + escapeHtml(CLOUD_MODEL_PLACEHOLDER[p.id] || 'model') + '" /></div>';
              }
            }

            return '<div class="provider-card' + (p.enabled ? '' : ' disabled') + '">'
              + '<div class="provider-head">'
              + '<div class="provider-title"><span class="' + dotClass + '"></span><span>' + escapeHtml(p.name) + '</span></div>'
              + '<label class="switch" title="Enable/Disable ' + escapeHtml(p.name) + '">'
              + '<input type="checkbox" data-toggle-provider="' + escapeHtml(p.id) + '"' + (p.enabled ? ' checked' : '') + ' />'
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
          if (activeToggleId) {
            const restored = el.querySelector('input[data-toggle-provider="' + activeToggleId + '"]');
            if (restored && typeof restored.focus === 'function') {
              restored.focus({ preventScroll: true });
            }
          }
        };

        renderProviderCards(agent.localRunners, 'local-runners-grid', true);
        renderProviderCards(agent.cloudProviders, 'cloud-providers-grid', false);

        renderFallbackOrderList('local-fallback-order', 'agentLocalFallbackOrder', agent.localRunners, settings.agentLocalFallbackOrder);
        renderFallbackOrderList('cloud-fallback-order', 'agentCloudFallbackOrder', agent.cloudProviders, settings.agentCloudFallbackOrder);

        const secretsHost = $('agent-secrets-list');
        if (secretsHost && !secretsHost.dataset.built) {
          secretsHost.dataset.built = '1';
          secretsHost.innerHTML = SECRET_PROVIDERS_UI.map((sp) =>
            '<div class="secret-row">'
            + '<div class="secret-meta">'
            + '<div style="font-weight:600;font-size:15px;min-width:125px;">' + escapeHtml(sp.label) + '</div>'
            + '<div id="sec-badge-' + escapeHtml(sp.id) + '" class="mono meta">NOT SET</div>'
            + '</div>'
            + '<div class="secret-input-group">'
            + '<input id="sec-input-' + escapeHtml(sp.id) + '" type="password" autocomplete="off" placeholder="' + escapeHtml(sp.placeholder) + '" />'
            + '<button data-save-secret="' + escapeHtml(sp.id) + '" class="primary">Save</button>'
            + '<button data-clear-secret="' + escapeHtml(sp.id) + '">Clear</button>'
            + '</div>'
            + '</div>'
          ).join('');
          secretsHost.querySelectorAll('button[data-save-secret]').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const id = btn.getAttribute('data-save-secret');
              const inp = $('sec-input-' + id);
              const val = String(inp?.value || '').trim();
              if (!val) { showToast('Enter an API key first', { type: 'error' }); return; }
              try {
                await apiPost('/api/agent/secrets', { [id]: val });
                inp.value = '';
                showToast('Saved key for ' + id, { type: 'success' });
              } catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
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
              } catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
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

        renderOAuthPending();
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
        $('paused-banner').classList.toggle('show', paused);
        const pauseBtn = $('btn-pause');
        if (!pauseBusy) {
          pauseBtn.disabled = false;
          pauseBtn.textContent = paused ? 'Resume Proxy' : 'Pause Proxy (Kill-Switch)';
          pauseBtn.className = paused ? 'success' : 'danger';
        }

        const ro = Boolean(state.settings?.readOnlyMode);
        const roBtn = $('btn-readonly');
        roBtn.textContent = ro ? 'Read-Only: ON' : 'Read-Only: OFF';
        roBtn.className = ro ? 'warn' : '';

        const pw = state.playwright || {};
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
        renderSyntheticTools();
      }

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
        let hasConnectedOnce = false;
        const es = new EventSource('/api/events');
        es.onopen = () => {
          $('sse-dot').className = 'dot ok';
          $('sse-label').textContent = 'Live';
          if (hasConnectedOnce) {
            void loadInitial().catch(() => {});
          }
          hasConnectedOnce = true;
        };
        es.onerror = () => { $('sse-dot').className = 'dot warn'; $('sse-label').textContent = 'Reconnecting'; };
        es.addEventListener('entry', (ev) => {
          const entry = safeParseEvent(ev.data);
          if (!entry || typeof entry !== 'object') return;
          auditEntries.unshift(entry);
          if (auditEntries.length > 500) auditEntries.length = 500;
          renderAudit();
        });
        es.addEventListener('state', (ev) => {
          const nextState = safeParseEvent(ev.data);
          if (!nextState || typeof nextState !== 'object') return;
          state = nextState;
          renderState();
        });
        es.addEventListener('approval_requested', (ev) => {
          const item = safeParseEvent(ev.data);
          if (!item || typeof item !== 'object') return;
          pendingApprovals = pendingApprovals.filter((a) => a.id !== item.id);
          pendingApprovals.unshift(item);
          renderApprovals();
          showToast('Approval requested: ' + item.toolName);
        });
        es.addEventListener('approval_resolved', (ev) => {
          const item = safeParseEvent(ev.data);
          if (!item || typeof item !== 'object') return;
          pendingApprovals = pendingApprovals.filter((a) => a.id !== item.id);
          renderApprovals();
        });
        es.addEventListener('screenshot', (ev) => {
          const meta = safeParseEvent(ev.data);
          if (!meta || typeof meta !== 'object') return;
          screenshots = [meta, ...screenshots.filter((s) => s.id !== meta.id)].slice(0, 10);
          renderScreenshots();
        });
        es.addEventListener('cleared', () => { auditEntries = []; renderAudit(); });
      }

      async function setProxyPaused(nextPaused) {
        if (pauseBusy) return;
        pauseBusy = true;
        const pauseBtn = $('btn-pause');
        const resumeBannerBtn = $('btn-resume-banner');
        pauseBtn.disabled = true;
        resumeBannerBtn.disabled = true;
        pauseBtn.textContent = nextPaused ? 'Pausing…' : 'Resuming…';
        try {
          await apiPost('/api/pause', { paused: nextPaused });
          showToast(nextPaused ? 'Proxy paused (Kill-Switch ON)' : 'Proxy resumed', { type: nextPaused ? 'info' : 'success' });
        } catch (err) {
          showToast('Error: ' + err.message, { type: 'error' });
        } finally {
          pauseBusy = false;
          pauseBtn.disabled = false;
          resumeBannerBtn.disabled = false;
          renderState();
        }
      }

      $('btn-pause').addEventListener('click', () => {
        const next = !Boolean(state?.proxy?.paused);
        void setProxyPaused(next);
      });
      $('btn-resume-banner').addEventListener('click', () => {
        void setProxyPaused(false);
      });
      $('btn-readonly').addEventListener('click', async () => {
        try {
          const next = !Boolean(state?.settings?.readOnlyMode);
          await saveSettingPatch({ readOnlyMode: next }, next ? 'Read-Only Mode ON' : 'Read-Only Mode OFF');
        } catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
      });
      $('btn-funnel').addEventListener('click', async () => {
        try { const next = !Boolean(state?.tailscale?.active); await apiPost('/api/funnel', { enabled: next }); showToast(next ? 'Tailscale Funnel enabled' : 'Tailscale Funnel disabled'); }
        catch (err) { showToast('Funnel error: ' + err.message, { type: 'error' }); }
      });
      $('btn-restart-pw').addEventListener('click', async () => {
        try { showToast('Restarting Playwright MCP...'); await apiPost('/api/playwright/restart'); showToast('Playwright MCP restarted', { type: 'success' }); }
        catch (err) { showToast('Restart failed: ' + err.message, { type: 'error' }); }
      });
      $('btn-reveal').addEventListener('click', () => { revealToken = !revealToken; renderState(); });
      $('btn-rotate').addEventListener('click', async () => {
        if (!confirm('Rotate secret token? Existing MCP clients will immediately get 403 until updated with the new URL.')) return;
        try { await apiPost('/api/token/rotate'); showToast('Secret token rotated live', { type: 'success' }); }
        catch (err) { showToast('Rotate failed: ' + err.message, { type: 'error' }); }
      });
      $('btn-clear-rl').addEventListener('click', async () => {
        try { await apiPost('/api/rate-limit/clear'); showToast('Rate-limit lockouts cleared'); }
        catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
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

      $('btn-save-agent-settings').addEventListener('click', () => {
        clearTimeout(autoSaveTimers['sec-agent']);
        delete autoSaveTimers['sec-agent'];
        void saveSettingPatch(collectAgentSettingsPatch(), 'Task Agent settings applied');
      });
      $('btn-save-settings').addEventListener('click', () => {
        clearTimeout(autoSaveTimers['sec-security']);
        delete autoSaveTimers['sec-security'];
        void saveSettingPatch(collectSecuritySettingsPatch(), 'Settings applied to config.json');
      });

      wireAutoSave('sec-security', collectSecuritySettingsPatch);
      wireAutoSave('sec-agent', collectAgentSettingsPatch);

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

      $('btn-export-settings').addEventListener('click', async () => {
        const includeSecrets = Boolean($('export-include-secrets')?.checked ?? true);
        const statusEl = $('settings-io-status');
        try {
          const res = await fetch('/api/settings/export?includeSecrets=' + (includeSecrets ? '1' : '0'), {
            headers: { Accept: 'application/json' },
          });
          if (!res.ok) {
            throw new Error('HTTP ' + res.status);
          }
          const json = await res.text();
          const blob = new Blob([json], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const date = new Date().toISOString().slice(0, 10);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'local-mcp-settings-' + date + '.json';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          const suffix = includeSecrets ? ' (with LLM API keys)' : ' (without LLM API keys)';
          if (statusEl) statusEl.textContent = 'Exported ' + a.download + suffix;
          showToast('Exported settings JSON' + suffix, { type: 'success' });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (statusEl) statusEl.textContent = 'Export failed: ' + msg;
          showToast('Export failed: ' + msg, { type: 'error' });
        }
      });

      $('btn-import-settings').addEventListener('click', () => {
        $('import-settings-file').click();
      });

      $('import-settings-file').addEventListener('change', async (ev) => {
        const input = ev.target;
        const file = input?.files?.[0];
        if (!file) return;
        const statusEl = $('settings-io-status');
        try {
          if (file.size > 64 * 1024) {
            throw new Error('Settings file exceeds 64 KB limit.');
          }
          const text = await file.text();
          const parsed = JSON.parse(text);
          const candidate =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)
              ? parsed.settings
              : parsed;
          if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) || Object.keys(candidate).length === 0) {
            throw new Error('File must contain a non-empty JSON settings object.');
          }
          Object.keys(autoSaveTimers).forEach((k) => {
            clearTimeout(autoSaveTimers[k]);
            delete autoSaveTimers[k];
          });
          const ok = await saveSettingPatch(candidate, 'Imported settings from ' + file.name);
          if (statusEl) {
            statusEl.textContent = ok
              ? 'Imported and applied settings from ' + file.name
              : 'Import failed (see error toast).';
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (statusEl) statusEl.textContent = 'Import failed: ' + msg;
          showToast('Import failed: ' + msg, { type: 'error' });
        } finally {
          input.value = '';
        }
      });

      document.querySelectorAll('button[data-extend]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const minutes = Number(btn.getAttribute('data-extend'));
          try {
            await apiPost('/api/idle/extend', { minutes });
            showToast('Extended Funnel timer by +' + minutes + 'm', { type: 'success' });
          } catch (err) { showToast('Extend failed: ' + err.message, { type: 'error' }); }
        });
      });

      $('btn-clear-shots').addEventListener('click', async () => {
        try { await apiPost('/api/screenshots/clear'); screenshots = []; renderScreenshots(); showToast('Screenshot gallery cleared'); }
        catch (err) { showToast('Error: ' + err.message, { type: 'error' }); }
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
        try { await navigator.clipboard.writeText(buildSnippetText(activeSnippet, false)); showToast('Copied snippet (with live token)', { type: 'success' }); }
        catch { showToast('Clipboard blocked; click Reveal Token to copy manually.', { type: 'error' }); }
      });

      document.querySelectorAll('button[data-copy]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const key = btn.getAttribute('data-copy');
          const value = state?.urls?.[key];
          if (!value) { showToast('URL not available', { type: 'error' }); return; }
          try { await navigator.clipboard.writeText(value); showToast('Copied URL to clipboard', { type: 'success' }); }
          catch { showToast('Clipboard blocked; click Reveal Token to copy manually.', { type: 'error' }); }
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

      const brandBtn = $('brand-switcher-btn');
      const brandMenu = $('brand-switcher-menu');
      if (brandBtn && brandMenu) {
        brandBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const open = brandMenu.classList.toggle('open');
          brandBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        if (typeof document.addEventListener === 'function') {
          document.addEventListener('click', () => {
            brandMenu.classList.remove('open');
            brandBtn.setAttribute('aria-expanded', 'false');
          });
        }
      }

      loadInitial().then(connectEvents).catch((err) => showToast('Init error: ' + err.message, { type: 'error' }));
    })();
  </script>
</body>
</html>`;
}
