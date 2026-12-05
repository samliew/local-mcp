// @ts-check

/**
 * Renders the self-contained loopback-only operator dashboard HTML (zero external dependencies).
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
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.5;
    }
    .wrap { max-width: 1180px; margin: 0 auto; padding: 20px; }
    header {
      display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between;
      border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 18px;
    }
    h1 { margin: 0; font-size: 20px; letter-spacing: -0.01em; display: flex; align-items: center; gap: 10px; }
    .sub { color: var(--muted); font-size: 12px; }
    .badge {
      display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px;
      font-size: 12px; font-weight: 600; background: var(--panel-2); border: 1px solid var(--border);
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
    .dot.ok { background: var(--green); box-shadow: 0 0 8px rgba(34,197,94,.6); }
    .dot.warn { background: var(--amber); box-shadow: 0 0 8px rgba(245,158,11,.6); }
    .dot.err { background: var(--red); box-shadow: 0 0 8px rgba(239,68,68,.6); }
    .banner {
      display: none; padding: 12px 16px; border-radius: 10px; margin-bottom: 16px; font-weight: 600;
      background: rgba(239,68,68,.15); border: 1px solid rgba(239,68,68,.55); color: #fecaca;
      align-items: center; justify-content: space-between; gap: 12px;
    }
    .banner.show { display: flex; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px;
    }
    .card h2 { margin: 0 0 10px; font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
    .metric { font-size: 18px; font-weight: 700; margin-bottom: 4px; }
    .meta { color: var(--muted); font-size: 12px; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    button {
      background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 8px;
      padding: 7px 12px; font-size: 13px; font-weight: 600; cursor: pointer; transition: background .12s, border-color .12s;
    }
    button:hover { background: #1f2d52; border-color: #3a4f82; }
    button:disabled { opacity: .5; cursor: not-allowed; }
    button.primary { background: rgba(56,189,248,.16); border-color: rgba(56,189,248,.5); color: #bae6fd; }
    button.danger { background: rgba(239,68,68,.18); border-color: rgba(239,68,68,.55); color: #fecaca; }
    button.success { background: rgba(34,197,94,.16); border-color: rgba(34,197,94,.5); color: #bbf7d0; }
    .url-row {
      display: grid; grid-template-columns: 150px 1fr auto; gap: 8px; align-items: center;
      margin-bottom: 8px;
    }
    .url-label { font-size: 12px; color: var(--muted); font-weight: 600; }
    .url-val {
      font-family: var(--mono); font-size: 12px; background: #090e1c; border: 1px solid var(--border);
      border-radius: 6px; padding: 7px 10px; overflow-x: auto; white-space: nowrap; color: #dbeafe;
    }
    .section { margin-bottom: 18px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 10px; }
    select {
      background: var(--panel-2); color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 6px 10px; font-size: 13px;
    }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; }
    .mono { font-family: var(--mono); }
    .pill {
      display: inline-block; padding: 2px 7px; border-radius: 6px; font-size: 11px; font-weight: 700;
    }
    .pill.allowed { background: rgba(34,197,94,.18); color: #86efac; }
    .pill.denied { background: rgba(239,68,68,.2); color: #fca5a5; }
    .pill.rate_limited { background: rgba(245,158,11,.22); color: #fcd34d; }
    .pill.paused { background: rgba(245,158,11,.22); color: #fde68a; }
    .pill.error { background: rgba(239,68,68,.2); color: #fca5a5; }
    .table-wrap { max-height: 400px; overflow: auto; border: 1px solid var(--border); border-radius: 10px; background: #0d1426; }
    pre.logs {
      margin: 0; max-height: 220px; overflow: auto; background: #090e1c; border: 1px solid var(--border);
      border-radius: 8px; padding: 10px; font-family: var(--mono); font-size: 12px; color: #cbd5e1;
      white-space: pre-wrap; word-break: break-word;
    }
    .toast {
      position: fixed; bottom: 18px; right: 18px; background: #1e293b; border: 1px solid var(--accent);
      color: var(--text); padding: 9px 14px; border-radius: 8px; font-size: 13px; display: none; z-index: 20;
    }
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
        <button id="btn-funnel" class="primary">Toggle Funnel</button>
        <button id="btn-restart-pw">Restart Playwright</button>
      </div>
    </header>

    <div id="paused-banner" class="banner">
      <span>KILL-SWITCH ENGAGED: All incoming authenticated MCP requests are blocked (HTTP 503). Chrome remains open.</span>
      <button id="btn-resume-banner" class="success">Resume Proxy</button>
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
          <button id="btn-clear-rl">Clear Lockouts</button>
        </div>
      </div>
    </div>

    <div class="card section">
      <div class="toolbar">
        <h2 style="margin:0;">Connector URLs (Path-Token Auth)</h2>
        <div class="controls" style="margin:0;">
          <button id="btn-reveal">Reveal Token</button>
          <button id="btn-rotate" class="danger">Rotate Token</button>
        </div>
      </div>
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
    </div>

    <div class="card section">
      <div class="toolbar">
        <h2 style="margin:0;">Live MCP JSON-RPC Audit Log</h2>
        <div class="controls" style="margin:0;">
          <select id="filter-outcome" aria-label="Filter outcome">
            <option value="all">All outcomes</option>
            <option value="allowed">Allowed</option>
            <option value="denied">Denied (403)</option>
            <option value="rate_limited">Rate-limited (429)</option>
            <option value="paused">Paused (503)</option>
            <option value="error">Errors</option>
          </select>
          <button id="btn-clear-audit">Clear Log</button>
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
  <div id="toast" class="toast"></div>

  <script>
    (() => {
      let state = null;
      let auditEntries = [];
      let revealToken = false;

      const $ = (id) => document.getElementById(id);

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

      const ALLOWED_OUTCOMES = new Set(['allowed', 'denied', 'rate_limited', 'paused', 'error']);

      function renderState() {
        if (!state) return;

        const paused = Boolean(state.proxy?.paused);
        $('paused-banner').classList.toggle('show', paused);
        const pauseBtn = $('btn-pause');
        pauseBtn.textContent = paused ? 'Resume Proxy' : 'Pause Proxy (Kill-Switch)';
        pauseBtn.className = paused ? 'success' : 'danger';

        const pw = state.playwright || {};
        $('pw-status').textContent = (pw.status || 'unknown').toUpperCase();
        $('pw-meta').textContent = '127.0.0.1:' + (pw.port || '—') + ' • mode: ' + (pw.browserMode || '—') + (pw.pid ? ' • PID ' + pw.pid : '');

        const proxy = state.proxy || {};
        $('proxy-status').textContent = paused ? 'PAUSED' : (proxy.running ? 'LISTENING' : 'STOPPED');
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
        if (!idle.enabled) {
          $('idle-status').textContent = 'Auto-Off Disabled';
        } else if (!idle.armed) {
          $('idle-status').textContent = 'Idle: Standby';
        } else {
          $('idle-status').textContent = 'Auto-Off in ' + fmtDuration(idle.remainingMs);
        }

        const rl = state.rateLimit || {};
        $('rl-meta').textContent = 'Failed auths: ' + (rl.totalFailedAttempts || 0) + ' • Locked IPs: ' + ((rl.lockedIps || []).length) + ' • 429s: ' + (rl.totalBlockedResponses || 0);

        const urls = state.urls || {};
        $('url-public-mcp').textContent = maskUrl(urls.publicMcp);
        $('url-public-sse').textContent = maskUrl(urls.publicSse);
        $('url-local-mcp').textContent = maskUrl(urls.localMcp);
        $('btn-reveal').textContent = revealToken ? 'Hide Token' : 'Reveal Token';

        const otherMounts = (ts.existingMounts || []).map((m) => m.hostPort + m.mountPath + ' -> ' + m.proxyTarget);
        $('mounts-meta').textContent = otherMounts.length ? 'Active Tailscale mounts: ' + otherMounts.join(' | ') : '';

        const logs = pw.logs || [];
        $('pw-logs').textContent = logs.length
          ? logs.map((l) => '[' + l.timestamp.slice(11, 19) + '] [' + l.stream + '] ' + l.text).join('\\n')
          : '(no logs yet)';
      }

      function renderAudit() {
        const filter = $('filter-outcome').value;
        const rows = filter === 'all' ? auditEntries : auditEntries.filter((e) => e.outcome === filter);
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
        renderAudit();
      }

      function connectEvents() {
        const es = new EventSource('/api/events');
        es.onopen = () => {
          $('sse-dot').className = 'dot ok';
          $('sse-label').textContent = 'Live';
        };
        es.onerror = () => {
          $('sse-dot').className = 'dot warn';
          $('sse-label').textContent = 'Reconnecting';
        };
        es.addEventListener('entry', (ev) => {
          const entry = JSON.parse(ev.data);
          auditEntries.unshift(entry);
          if (auditEntries.length > 500) auditEntries.length = 500;
          renderAudit();
        });
        es.addEventListener('state', (ev) => {
          state = JSON.parse(ev.data);
          renderState();
        });
        es.addEventListener('cleared', () => {
          auditEntries = [];
          renderAudit();
        });
      }

      $('btn-pause').addEventListener('click', async () => {
        try {
          const next = !Boolean(state?.proxy?.paused);
          await apiPost('/api/pause', { paused: next });
          showToast(next ? 'Proxy paused (Kill-Switch ON)' : 'Proxy resumed');
        } catch (err) { showToast('Error: ' + err.message); }
      });

      $('btn-resume-banner').addEventListener('click', async () => {
        try {
          await apiPost('/api/pause', { paused: false });
          showToast('Proxy resumed');
        } catch (err) { showToast('Error: ' + err.message); }
      });

      $('btn-funnel').addEventListener('click', async () => {
        try {
          const next = !Boolean(state?.tailscale?.active);
          await apiPost('/api/funnel', { enabled: next });
          showToast(next ? 'Tailscale Funnel enabled' : 'Tailscale Funnel disabled');
        } catch (err) { showToast('Funnel error: ' + err.message); }
      });

      $('btn-restart-pw').addEventListener('click', async () => {
        try {
          showToast('Restarting Playwright MCP...');
          await apiPost('/api/playwright/restart');
          showToast('Playwright MCP restarted');
        } catch (err) { showToast('Restart failed: ' + err.message); }
      });

      $('btn-reveal').addEventListener('click', () => {
        revealToken = !revealToken;
        renderState();
      });

      $('btn-rotate').addEventListener('click', async () => {
        if (!confirm('Rotate secret token? Existing MCP clients will immediately get 403 until updated with the new URL.')) return;
        try {
          await apiPost('/api/token/rotate');
          showToast('Secret token rotated live');
        } catch (err) { showToast('Rotate failed: ' + err.message); }
      });

      $('btn-clear-rl').addEventListener('click', async () => {
        try {
          await apiPost('/api/rate-limit/clear');
          showToast('Rate-limit lockouts cleared');
        } catch (err) { showToast('Error: ' + err.message); }
      });

      $('btn-clear-audit').addEventListener('click', async () => {
        try {
          await apiPost('/api/audit/clear');
          showToast('Audit log cleared');
        } catch (err) { showToast('Error: ' + err.message); }
      });

      $('filter-outcome').addEventListener('change', renderAudit);

      document.querySelectorAll('button[data-copy]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const key = btn.getAttribute('data-copy');
          const value = state?.urls?.[key];
          if (!value) { showToast('URL not available'); return; }
          try {
            await navigator.clipboard.writeText(value);
            showToast('Copied URL to clipboard');
          } catch {
            showToast('Clipboard blocked; click Reveal Token to copy manually.');
          }
        });
      });

      // Refresh idle countdown every second locally
      setInterval(() => {
        if (state?.idle?.armed && typeof state.idle.remainingMs === 'number') {
          const prev = state.idle.remainingMs;
          state.idle.remainingMs = Math.max(0, state.idle.remainingMs - 1000);
          $('idle-status').textContent = 'Auto-Off in ' + fmtDuration(state.idle.remainingMs);
          if (prev > 0 && state.idle.remainingMs === 0) {
            setTimeout(() => { loadInitial().catch(() => {}); }, 1500);
          }
        }
      }, 1000);

      loadInitial().then(connectEvents).catch((err) => showToast('Init error: ' + err.message));
    })();
  </script>
</body>
</html>`;
}
