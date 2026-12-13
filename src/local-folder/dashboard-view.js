// @ts-check
import { COPY_ICON_SVG, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import { renderTaskAgentClientScript, renderTaskAgentSectionHtml } from '../shared/service-dashboard-helpers.js';

/**
 * Renders the `Local Folder` dashboard view (`/folder`).
 *
 * @param {{
 *   services: import('../shared/service-plugin.js').ServiceHealthStatus[],
 *   mounts: import('./mount-manager.js').FolderMount[],
 *   snapshots: import('./snapshot-store.js').FileSnapshotRecord[],
 *   presets: import('./tools/preset-shell-tools.js').CommandPreset[],
 *   readOnly: boolean,
 *   globalReadOnly?: boolean,
 *   secretGuardEnabled?: boolean,
 *   shellEnabled: boolean,
 *   disabledTools?: string[],
 *   availableTools?: Array<string | { name: string }>,
 *   registeredTools?: Array<{ name: string, category?: string }>,
 *   jobs?: Array<{ id: string, command: string, cwd: string, status: string, startedAt?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   settings?: { dashboardSetupDismissed?: boolean, dashboardCollapsedSections?: Record<string, boolean>, dashboardSetupSteps?: Record<string, 'pending' | 'done' | 'skipped'> },
 *   telemetry?: {
 *     totalRequests?: number,
 *     filesRead?: number,
 *     filesWritten?: number,
 *     commandsRun?: number,
 *     snapshotsCreated?: number,
 *     snapshotsReverted?: number,
 *     sampleCount?: number,
 *     p50Ms?: number,
 *     p95Ms?: number,
 *     topTools?: Array<{ tool: string, count: number }>,
 *   },
 *   urls?: { localUrl?: string, publicUrl?: string, localMcp?: string, publicMcp?: string | null, publicSse?: string | null, oauthUrl?: string, tokenUrl?: string },
 *   linkMode?: 'oauth' | 'token',
 *   proxy?: { paused?: boolean },
 *   taskAgent?: import('../shared/settings-store.js').TaskAgentSettings,
 *   agent?: import('../shared/llm-providers.js').ProviderProbeSummary | null,
 * }} state
 * @returns {string}
 */
export function renderFolderDashboardView(state) {
  /** @type {import('../shared/dashboard-shell.js').DashboardNavItem[]} */
  const navItems = [
    { id: 'shared', label: 'Local MCP (Shared)', href: '/' },
    ...state.services.map((s) => ({
      id: s.id,
      label: s.name,
      href: s.dashboardPath,
      badge: state.proxy?.paused ? 'STOPPED' : s.enabled === false ? 'DISABLED' : s.state.toUpperCase(),
    })),
  ];

  const secretGuardEnabled = state.secretGuardEnabled !== false;
  const disabledSet = new Set(state.disabledTools ?? []);
  const availableToolNames = (state.availableTools ?? [])
    .map((t) => (typeof t === 'string' ? t : String(t?.name ?? '')))
    .filter(Boolean);
  const writeToolCategories = new Set(['write', 'preset', 'shell']);
  const fallbackWriteTools = new Set([
    'write_file',
    'edit_file',
    'patch_file',
    'create_directory',
    'move_file',
    'delete_file',
    'run_preset',
    'run_command',
    'stop_job',
  ]);
  const allToolNames = Array.from(new Set([...availableToolNames, ...(state.disabledTools ?? [])])).sort();
  /** @type {Array<{ name: string, category: string }>} */
  const toolCatalog =
    Array.isArray(state.registeredTools) && state.registeredTools.length > 0
      ? state.registeredTools.map((t) => ({ name: t.name, category: String(t.category || 'read') }))
      : allToolNames.map((name) => ({ name, category: fallbackWriteTools.has(name) ? 'write' : 'read' }));
  const toolGroupsMeta = [
    { key: 'read', label: 'Read' },
    { key: 'write', label: 'Write' },
    { key: 'git', label: 'Git' },
    { key: 'preset', label: 'Presets' },
    { key: 'shell', label: 'Shell' },
    { key: 'web', label: 'Web' },
  ];
  const toolGroups = toolGroupsMeta
    .map((g) => ({
      ...g,
      tools: toolCatalog.filter((t) => t.category === g.key).sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .filter((g) => g.tools.length > 0);
  const jobs = state.jobs ?? [];
  const folderService = state.services.find((s) => s.id === 'folder');
  const serviceState = folderService?.state ?? 'running';
  const folderEnabled = folderService?.enabled !== false;
  const isPaused = Boolean(state.proxy?.paused);
  const folderStatusText = isPaused ? 'STOPPED' : !folderEnabled ? 'DISABLED' : serviceState.toUpperCase();
  const setupDismissed = Boolean(state.settings?.dashboardSetupDismissed);
  const setupStepStates = state.settings?.dashboardSetupSteps ?? {};
  /**
   * @param {string} stepId
   * @param {boolean} autoDone
   */
  const isStepDone = (stepId, autoDone) =>
    Object.prototype.hasOwnProperty.call(setupStepStates, stepId) ? setupStepStates[stepId] === 'done' : autoDone;
  const collapsedSections = state.settings?.dashboardCollapsedSections ?? {};
  /** @param {string} secId */
  const secOpen = (secId) => (!collapsedSections[secId] ? ' open' : '');
  const tel = {
    totalRequests: Number(state.telemetry?.totalRequests ?? 0),
    filesRead: Number(state.telemetry?.filesRead ?? 0),
    filesWritten: Number(state.telemetry?.filesWritten ?? 0),
    commandsRun: Number(state.telemetry?.commandsRun ?? 0),
    snapshotsCreated: Number(state.telemetry?.snapshotsCreated ?? 0),
    snapshotsReverted: Number(state.telemetry?.snapshotsReverted ?? 0),
    sampleCount: Number(state.telemetry?.sampleCount ?? 0),
    p50Ms: Number(state.telemetry?.p50Ms ?? 0),
    p95Ms: Number(state.telemetry?.p95Ms ?? 0),
    topTools: Array.isArray(state.telemetry?.topTools) ? state.telemetry.topTools : [],
  };
  const topTools = tel.topTools.slice(0, 3);
  const topToolsHtml = topTools.length
    ? escapeHtml(topTools.map((t) => t.tool).join(', '))
    : '<span class="meta">No tool calls yet</span>';
  const localUrl = state.urls?.localMcp || state.urls?.localUrl || 'http://127.0.0.1:8932/folder/mcp';
  const publicUrl =
    state.urls?.publicMcp ||
    state.urls?.publicUrl ||
    (state.linkMode === 'token' ? state.urls?.tokenUrl || state.urls?.oauthUrl : state.urls?.oauthUrl) ||
    '';
  const publicSseUrl = state.urls?.publicSse || '';
  const qrTargetUrl = publicUrl || localUrl;
  const maskUrl = (/** @type {string} */ u) =>
    u ? u.replace(/(\/(?:mcp|sse|messages)\/)([A-Za-z0-9_-]+)/, '$1••••••••••••••••') : '';
  const maskedPublicUrl = publicUrl ? maskUrl(publicUrl) : '';
  const maskedPublicSseUrl = publicSseUrl ? maskUrl(publicSseUrl) : '';
  const maskedLocalUrl = maskUrl(localUrl);
  const hasTokenInUrl = /\/(?:mcp|sse)\/[A-Za-z0-9_-]+$/.test(qrTargetUrl);

  const mountsHtml =
    state.mounts.length === 0
      ? '<p class="muted">No folders mounted yet. Click <strong>Pick Folder…</strong> or enter a path below.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th>Workspace Alias</th><th>Local Path</th><th>Mode</th><th class="text-right">Actions</th></tr></thead>
          <tbody>
            ${state.mounts
              .map(
                (m) => `<tr>
                  <td class="mono">${escapeHtml(m.name)}</td>
                  <td class="mono">${escapeHtml(m.rootPath)}</td>
                  <td>${m.readOnly ? '<span class="pill warn">READ-ONLY</span>' : '<span class="pill ok">READ/WRITE</span>'}</td>
                  <td class="text-right"><button type="button" class="btn danger" data-action="remove-mount" data-name="${escapeHtml(m.name)}">Unmount</button></td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table></div>`;

  const presetsHtml =
    state.presets.length === 0
      ? '<p class="muted">No command presets configured. Add a safe preset or click <strong>Suggest from Mount</strong>.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th>Name</th><th>Command</th><th>CWD</th><th class="text-right">Actions</th></tr></thead>
          <tbody>
            ${state.presets
              .map(
                (p, idx) => `<tr>
                  <td class="mono"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="name" title="Click to edit">${escapeHtml(p.name)}</button></td>
                  <td class="mono"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="command" title="Click to edit">${escapeHtml([p.command, ...(p.args ?? [])].join(' '))}</button></td>
                  <td class="mono">${escapeHtml(p.mount ?? '(any mount)')}</td>
                  <td class="text-right"><button type="button" class="btn danger" data-action="delete-preset" data-index="${idx}">Remove</button></td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table></div>`;

  const jobsHtml =
    jobs.length === 0
      ? '<p class="muted">No active or recent background jobs.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th>Job ID</th><th>Command</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>
            ${jobs
              .map(
                (j) => `<tr>
                  <td class="mono">${escapeHtml(j.id)}</td>
                  <td class="mono">${escapeHtml(j.command)}</td>
                  <td><span class="pill ${j.status === 'running' ? 'info' : 'ok'}">${escapeHtml(j.status)}</span></td>
                  <td>${
                    j.status === 'running'
                      ? `<button type="button" class="btn danger" data-action="stop-job" data-job-id="${escapeHtml(j.id)}">Stop Job</button>`
                      : '<span class="muted">—</span>'
                  }</td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table></div>`;

  const snapshotsHtml =
    state.snapshots.length === 0
      ? '<p class="muted">No file edits recorded yet.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th>Time</th><th>Tool</th><th>File</th><th>Undo</th></tr></thead>
          <tbody>
            ${state.snapshots
              .map(
                (s) => `<tr>
                  <td class="muted">${escapeHtml(s.timestamp)}</td>
                  <td class="mono">${escapeHtml(s.tool)}</td>
                  <td class="mono">${escapeHtml(s.mountName)}/${escapeHtml(s.relPath)}</td>
                  <td>
                    ${
                      s.reverted
                        ? '<span class="pill">Reverted</span>'
                        : `<button type="button" class="btn" data-action="undo-snapshot" data-snapshot-id="${escapeHtml(s.id)}">1-Click Undo</button>`
                    }
                  </td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table></div>`;

  const toolTogglesHtml =
    toolGroups.length === 0
      ? ''
      : `<div style="margin-top:12px;">
          <div class="subpanel-title">Per-Tool Access</div>
          <div class="field-desc">Disable individual MCP tools immediately without stopping the service.</div>
          ${toolGroups
            .map(
              (g) => `<div class="subpanel" style="margin-top:10px;">
                <div class="subpanel-title">${escapeHtml(g.label)} (${g.tools.length})</div>
                <div class="row">
                  ${g.tools
                    .map((t) => {
                      const enabled = !disabledSet.has(t.name);
                      const effectiveReadOnly = Boolean(state.readOnly || state.globalReadOnly);
                      const blocked =
                        Boolean(effectiveReadOnly && writeToolCategories.has(t.category)) ||
                        Boolean(!state.shellEnabled && t.category === 'shell');
                      return `<label class="pill${blocked || !enabled ? ' disabled' : ''}${blocked ? '' : ' cursor-pointer'}">
                        <input type="checkbox" class="w-auto" data-action="toggle-tool" data-tool="${escapeHtml(t.name)}" ${enabled && !blocked ? 'checked' : ''} ${blocked ? 'disabled' : ''} />
                        <span class="mono">${escapeHtml(t.name)}</span>
                      </label>`;
                    })
                    .join('\n')}
                </div>
              </div>`
            )
            .join('\n')}
        </div>`;

  const allowedOutcomes = new Set([
    'allowed',
    'denied',
    'policy_blocked',
    'approval_denied',
    'rate_limited',
    'paused',
    'error',
  ]);
  const initialAuditEntries = (state.audit ?? []).slice(0, 150);
  const auditRowsHtml = initialAuditEntries.length
    ? initialAuditEntries
        .map((e) => {
          const outcome = String(e.outcome ?? 'error');
          const outcomeClass = allowedOutcomes.has(outcome) ? outcome : 'error';
          const toolName = e.toolName ? String(e.toolName) : '';
          const rpcMethod = String(e.rpcMethod ?? '');
          const httpMethod = String(e.httpMethod ?? '');
          const reqPath = String(e.path ?? '');
          const methodCell = toolName
            ? `<strong>${escapeHtml(toolName)}</strong> <span class="text-muted">(${escapeHtml(rpcMethod)})</span>`
            : escapeHtml(rpcMethod || `${httpMethod} ${reqPath}`.trim());
          const detail = String(e.argsSummary || e.note || '—');
          return `<tr>
        <td class="mono">${escapeHtml(String(e.timestamp ?? '').slice(11, 19))}</td>
        <td><span class="pill ${outcomeClass}">${escapeHtml(outcome)}</span></td>
        <td class="mono">${escapeHtml(String(e.statusCode ?? ''))}</td>
        <td class="mono">${escapeHtml(String(e.clientIp ?? ''))}</td>
        <td class="mono">${escapeHtml(String(e.transport ?? ''))}</td>
        <td class="mono">${methodCell}</td>
        <td class="mono audit-detail-cell">${escapeHtml(detail)}</td>
        <td class="mono">${escapeHtml(String(e.durationMs ?? 0))}ms</td>
      </tr>`;
        })
        .join('\n')
    : '<tr><td colspan="8" class="audit-empty-cell">No requests recorded yet.</td></tr>';

  const firstMount = state.mounts[0]?.name ?? '';
  const readOnlyMountCount = state.mounts.filter((m) => m.readOnly).length;
  const runningJobsCount = jobs.filter((j) => j.status === 'running').length;
  const step1Done = isStepDone('folder-mount', state.mounts.length > 0);
  const step2Done = isStepDone('folder-security', secretGuardEnabled);
  const step3Done = isStepDone('folder-presets', state.presets.length > 0);
  const setupDoneCount = (step1Done ? 1 : 0) + (step2Done ? 1 : 0) + (step3Done ? 1 : 0);

  const topbarActionsHtml = `<button type="button" class="btn" id="btn-reopen-setup" data-action="reopen-setup" style="${setupDismissed ? '' : 'display:none;'}">Show Setup Guide</button>`;

  const bodyHtml = `
    <section id="sec-setup" class="card setup-card${setupDismissed ? ' hidden' : ''}">
      <div class="row setup-header">
        <div>
          <span class="summary-left">Getting Started — Setup Guide</span>
          <span id="setup-progress" class="pill" style="margin-left:8px;">${setupDoneCount} / 3</span>
          <div class="muted" style="margin-top:2px;">Mount a workspace, verify security guardrails, and connect your MCP client to <span class="mono">/folder/mcp</span>.</div>
        </div>
        <button type="button" class="btn" id="btn-dismiss-setup" data-action="dismiss-setup" data-tooltip="Hide the Setup Guide (re-open anytime from the header).">Close Setup Guide</button>
      </div>
      <div class="setup-steps">
        <div class="setup-step${step1Done ? ' done' : ''}" data-step-card="folder-mount">
          <div>
            <div class="setup-step-title"><span>1. Mount a Local Folder</span>${step1Done ? '<span class="pill ok">Done</span>' : ''}</div>
            <div class="muted">Use <strong>Pick Folder…</strong> or enter a path below to expose a workspace to MCP tools.</div>
          </div>
          <div class="setup-step-actions">
            <a class="btn" href="#sec-folder-mounts" data-tooltip="Jump to Mounted Folders.">Mount Folder</a>
            <button type="button" class="btn ${step1Done ? '' : 'success'}" data-action="setup-step" data-step-id="folder-mount" data-step-val="${step1Done ? 'pending' : 'done'}" data-tooltip="${step1Done ? 'Mark this setup step as pending.' : 'Mark this setup step as done.'}">${step1Done ? 'Undo' : 'Done'}</button>
          </div>
        </div>
        <div class="setup-step${step2Done ? ' done' : ''}" data-step-card="folder-security">
          <div>
            <div class="setup-step-title"><span>2. Verify Security Posture</span>${step2Done ? '<span class="pill ok">Done</span>' : ''}</div>
            <div class="muted">Keep <strong>Secret Guard</strong> ON to block <span class="mono">.env</span>, <span class="mono">.git</span>, and <span class="mono">.ssh</span>, and toggle per-tool access below.</div>
          </div>
          <div class="setup-step-actions">
            <a class="btn" href="#sec-folder-security" data-tooltip="Jump to Security Settings.">Security Settings</a>
            <button type="button" class="btn ${step2Done ? '' : 'success'}" data-action="setup-step" data-step-id="folder-security" data-step-val="${step2Done ? 'pending' : 'done'}" data-tooltip="${step2Done ? 'Mark this setup step as pending.' : 'Mark this setup step as done.'}">${step2Done ? 'Undo' : 'Done'}</button>
          </div>
        </div>
        <div class="setup-step${step3Done ? ' done' : ''}" data-step-card="folder-presets">
          <div>
            <div class="setup-step-title"><span>3. Add Command Presets</span>${step3Done ? '<span class="pill ok">Done</span>' : ''}</div>
            <div class="muted">Allowlist safe build/test scripts via <strong>Suggest from Mount</strong> instead of enabling unrestricted shell.</div>
          </div>
          <div class="setup-step-actions">
            <a class="btn" href="#sec-folder-presets" data-tooltip="Jump to Command Presets.">Add Presets</a>
            <button type="button" class="btn ${step3Done ? '' : 'success'}" data-action="setup-step" data-step-id="folder-presets" data-step-val="${step3Done ? 'pending' : 'done'}" data-tooltip="${step3Done ? 'Mark this setup step as pending.' : 'Mark this setup step as done.'}">${step3Done ? 'Undo' : 'Done'}</button>
          </div>
        </div>
      </div>
    </section>

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-folder-overview"${secOpen('sec-folder-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            <div class="card overview-card">
              <h2>Security Posture</h2>
              <div class="metric" id="folder-sec-posture">${state.readOnly || state.globalReadOnly ? 'READ-ONLY' : secretGuardEnabled ? 'PROTECTED' : 'CUSTOM'}</div>
              <div class="meta">Secret Guard: ${secretGuardEnabled ? 'ON' : 'OFF'} • Shell: ${state.shellEnabled ? 'ON' : 'OFF'} • Tools: ${availableToolNames.length}</div>
              <div class="controls">
                <button type="button" id="btn-folder-overview-readonly" class="btn${state.readOnly || state.globalReadOnly ? ' warn' : ''}" data-action="toggle-security" data-key="readOnly" data-value="${state.readOnly ? 'false' : 'true'}"${state.globalReadOnly ? ' disabled title="Global Read-Only is ON; turn it OFF on the Shared Dashboard first."' : ' data-tooltip="Toggle Read-Only mode for Local Folder (blocks file writes, presets, and shell tools)."'}>Read-Only: ${state.readOnly || state.globalReadOnly ? 'ON' : 'OFF'}</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Service Status</h2>
              <div class="metric" id="folder-svc-status">${escapeHtml(folderStatusText)}</div>
              <div class="meta">Endpoint: <span class="mono">/folder/mcp</span></div>
              <div class="controls">
                <button type="button" id="btn-folder-toggle" class="btn${folderEnabled ? ' danger' : ''}" data-action="toggle-service" data-service="folder" data-enabled="${folderEnabled ? 'false' : 'true'}" data-tooltip="Enable or disable the Local Folder MCP service.">${folderEnabled ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn" data-action="restart-service" data-service="folder" data-mode="quick" data-tooltip="Reload Local Folder handler without restarting the daemon.">Quick Restart</button>
                <button type="button" class="btn" data-action="restart-service" data-service="folder" data-mode="full" data-tooltip="Fully stop and restart the Local Folder service.">Full Restart</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Mounted Folders</h2>
              <div class="metric" id="folder-mounts-count">${state.mounts.length}</div>
              <div class="meta">${state.mounts.length - readOnlyMountCount} read/write • ${readOnlyMountCount} read-only</div>
            </div>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-telemetry" class="card section">
      <details class="sec-details" data-section-id="sec-folder-telemetry"${secOpen('sec-folder-telemetry')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Telemetry</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0" style="grid-template-columns:repeat(auto-fit, minmax(160px, 1fr));">
            <div>
              <div class="meta">Total Requests</div>
              <div class="metric" id="tel-total-requests">${tel.totalRequests}</div>
            </div>
            <div>
              <div class="meta">Latency (p50 / p95)</div>
              <div class="metric" id="tel-folder-latency">${tel.sampleCount ? `${tel.p50Ms}ms / ${tel.p95Ms}ms` : '—'}</div>
            </div>
            <div>
              <div class="meta">Files Read</div>
              <div class="metric" id="tel-files-read">${tel.filesRead}</div>
            </div>
            <div>
              <div class="meta">Files Written</div>
              <div class="metric" id="tel-files-written">${tel.filesWritten}</div>
            </div>
            <div>
              <div class="meta">Commands Run</div>
              <div class="metric" id="tel-commands-run">${tel.commandsRun}</div>
            </div>
            <div>
              <div class="meta">Snapshots Created</div>
              <div class="metric" id="tel-snapshots-created">${tel.snapshotsCreated}</div>
            </div>
            <div>
              <div class="meta">Snapshots Reverted</div>
              <div class="metric" id="tel-snapshots-reverted">${tel.snapshotsReverted}</div>
            </div>
            <div>
              <div class="meta">Jobs (Running / Total)</div>
              <div class="metric" id="tel-jobs">${runningJobsCount} / ${jobs.length}</div>
            </div>
            <div>
              <div class="meta">Top MCP Tools</div>
              <div id="tel-folder-tools" class="tool-chips">${topToolsHtml}</div>
            </div>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-connector" class="card section">
      <details class="sec-details" data-section-id="sec-folder-connector"${secOpen('sec-folder-connector')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Connection</span>
        </summary>
        <div class="sec-body">
          <div class="split">
            <div>
              <div class="url-row">
                <div class="url-label">Public MCP (HTTP)</div>
                <div class="url-val" id="folder-url-public">${publicUrl ? escapeHtml(maskedPublicUrl) : 'Tunnel inactive (local-only) — <a href="/#sec-tunnel-link">Configure Tunnel</a>'}</div>
                <button type="button" class="btn btn-icon" aria-label="Copy Public MCP URL" id="btn-copy-folder-public" data-action="copy-url" data-url-kind="publicMcp" ${publicUrl ? '' : 'disabled'} data-tooltip="Copy the full Public MCP (HTTP) URL to clipboard.">${COPY_ICON_SVG}</button>
              </div>
              <div class="url-row">
                <div class="url-label">Public SSE (Legacy)</div>
                <div class="url-val" id="folder-url-public-sse">${escapeHtml(maskedPublicSseUrl || '—')}</div>
                <button type="button" class="btn btn-icon" aria-label="Copy Public SSE URL" id="btn-copy-folder-sse" data-action="copy-url" data-url-kind="publicSse" ${publicSseUrl ? '' : 'disabled'} data-tooltip="Copy the full Public SSE (Legacy) URL to clipboard.">${COPY_ICON_SVG}</button>
              </div>
              <div class="url-row">
                <div class="url-label">Local MCP (Loopback)</div>
                <div class="url-val" id="folder-url-local">${escapeHtml(maskedLocalUrl)}</div>
                <button type="button" class="btn btn-icon" aria-label="Copy Local MCP URL" id="btn-copy-folder-local" data-action="copy-url" data-url-kind="localMcp" data-tooltip="Copy the full Local MCP loopback URL to clipboard.">${COPY_ICON_SVG}</button>
              </div>
              <div class="tabs" aria-label="Copy client configuration snippets">
                <button type="button" class="btn" data-action="copy-snippet" data-snippet="web" data-tooltip="Copy setup instructions for Claude Web / ChatGPT.">Claude Web / ChatGPT</button>
                <button type="button" class="btn" data-action="copy-snippet" data-snippet="desktop" data-tooltip="Copy mcpServers JSON snippet for Claude Desktop.">Claude Desktop</button>
                <button type="button" class="btn" data-action="copy-snippet" data-snippet="cursor" data-tooltip="Copy MCP configuration snippet for Antigravity, Cursor, or Windsurf.">Antigravity / Cursor / Windsurf</button>
                <button type="button" class="btn" data-action="copy-snippet" data-snippet="curl" data-tooltip="Copy a cURL command to test this MCP endpoint.">cURL</button>
              </div>
            </div>
            <div class="qr-box">
              <img id="folder-qr-img"${hasTokenInUrl ? '' : ` src="/api/qr?target=${publicUrl ? 'folderPublicMcp' : 'folderLocalMcp'}"`} alt="Local Folder MCP QR Code" style="${hasTokenInUrl ? 'display:none;' : ''}" />
              <div id="folder-qr-placeholder" class="qr-placeholder" role="button" tabindex="0" aria-label="Click to reveal QR code for 30 seconds" data-action="reveal-qr" data-tooltip="Click to reveal the QR code for 30 seconds." style="display:${hasTokenInUrl ? 'flex' : 'none'};">
                Token hidden<br />Click to show (30s)
              </div>
              <div id="folder-qr-caption" class="qr-caption">Scan for Folder MCP URL</div>
            </div>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-folder-mounts" class="card section">
      <details class="sec-details" data-section-id="sec-folder-mounts"${secOpen('sec-folder-mounts')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Mounted Folders (${state.mounts.length})</span>
        </summary>
        <div class="sec-body">
          ${mountsHtml}
          <div class="row mt-10">
            <input type="text" id="manual-mount-path" aria-label="Folder path to mount" placeholder="C:\\Projects\\my-app or /path/to/repo" style="flex:1;min-width:220px;" />
            <label class="pill cursor-pointer"><input type="checkbox" id="manual-mount-ro" class="w-auto" /> Read-Only</label>
            <button type="button" class="btn" data-action="add-mount" data-tooltip="Mount the entered folder path into Local Folder.">Mount Path</button>
            <button type="button" class="btn primary" data-action="pick-folder" data-tooltip="Open the system folder picker dialog to mount a directory.">Pick Folder…</button>
          </div>
        </div>
      </details>
    </div>

    <div id="sec-folder-security" class="card section">
      <details class="sec-details" data-section-id="sec-folder-security"${secOpen('sec-folder-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="settings-grid mb-0">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-folder-readonly">
                    <span class="toggle-title">Read-Only Mode</span>
                    <span class="switch"><input id="set-folder-readonly" type="checkbox" data-action="toggle-security-switch" data-key="readOnly" ${state.readOnly ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Global Read-Only is ON; turn it OFF on the Shared Dashboard first."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">${state.globalReadOnly ? 'Locked ON by Global Read-Only on the Shared Dashboard. ' : ''}Blocks mutating file writes, command presets, and shell tools and hides them from tools/list.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field${secretGuardEnabled ? '' : ' danger-state'}">
                  <label class="toggle-row" for="set-folder-secret-guard">
                    <span class="toggle-title">Secret Guard${secretGuardEnabled ? '' : ' (OFF — Risk)'}</span>
                    <span class="switch"><input id="set-folder-secret-guard" type="checkbox" data-action="toggle-security-switch" data-key="secretGuardEnabled" ${secretGuardEnabled ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Blocks reading .env, keyfiles, and files matching secret patterns to prevent credential leaks.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field${state.shellEnabled ? ' danger-state' : ''}">
                  <label class="toggle-row" for="set-folder-shell">
                    <span class="toggle-title">Shell Execution${state.shellEnabled ? ' (ON — High Risk)' : ''}</span>
                    <span class="switch"><input id="set-folder-shell" type="checkbox" data-action="toggle-security-switch" data-key="shellEnabled" ${state.shellEnabled ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Allows run_command and background jobs inside mounted folders (disabled by default).</div>
                </div>
              </div>
            </div>
          </div>
          ${toolTogglesHtml}
        </div>
      </details>
    </div>

    <div id="sec-folder-presets" class="card section">
      <details class="sec-details" data-section-id="sec-folder-presets"${secOpen('sec-folder-presets')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Command Presets (${state.presets.length})</span>
        </summary>
        <div class="sec-body">
          ${presetsHtml}
          <div class="row mt-10">
            <input type="text" id="preset-name" aria-label="Preset name" placeholder="Preset name (e.g. test)" style="max-width:160px;" />
            <input type="text" id="preset-cmd" aria-label="Preset command" placeholder="Command (e.g. npm test)" style="flex:1;min-width:180px;" />
            <input type="text" id="preset-cwd" aria-label="Optional mount alias" placeholder="Optional mount alias" style="max-width:160px;" />
            <button type="button" class="btn primary" data-action="add-preset" data-tooltip="Add this command preset to the allowlist.">Add Preset</button>
            <button type="button" class="btn" data-action="suggest-presets" data-mount="${escapeHtml(firstMount)}" data-tooltip="Auto-detect scripts (e.g. package.json) from the first mounted folder.">Suggest from Mount</button>
          </div>
          <script type="application/json" id="folder-presets-data">${JSON.stringify(state.presets).replace(/</g, '\\u003c')}</script>
          <script type="application/json" id="folder-urls-data">${JSON.stringify({ publicMcp: publicUrl, publicSse: publicSseUrl, localMcp: localUrl, activeConnectUrl: qrTargetUrl }).replace(/</g, '\\u003c')}</script>
        </div>
      </details>
    </div>

    <div id="sec-folder-jobs" class="card section">
      <details class="sec-details" data-section-id="sec-folder-jobs"${secOpen('sec-folder-jobs')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Background Jobs (${jobs.length})</span>
        </summary>
        <div class="sec-body">
          ${jobsHtml}
        </div>
      </details>
    </div>

    <div id="sec-folder-snapshots" class="card section">
      <details class="sec-details" data-section-id="sec-folder-snapshots"${secOpen('sec-folder-snapshots')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Modified Files</span>
        </summary>
        <div class="sec-body">
          ${snapshotsHtml}
        </div>
      </details>
    </div>

    ${renderTaskAgentSectionHtml({
      serviceId: 'folder',
      sectionId: 'sec-folder-agent',
      enabledLabel: 'Enable Folder Task Agent Tools',
      enabledDesc: 'Exposes folder_run_task and folder_review_diff when an LLM provider is ready.',
      taskAgent: state.taskAgent,
      agentProbe: state.agent,
      collapsed: collapsedSections,
    })}

    <div id="sec-folder-audit" class="card section">
      <details class="sec-details" data-section-id="sec-folder-audit"${secOpen('sec-folder-audit')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Audit Log</span>
        </summary>
        <div class="sec-body">
          <div class="controls audit-controls">
            <input id="search-folder-audit" type="text" aria-label="Search folder audit log" placeholder="Search tool, args, IP..." class="w-auto search-input" />
            <select id="filter-folder-outcome" aria-label="Filter outcome" class="w-auto">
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
            <button type="button" id="btn-clear-folder-audit" class="btn danger" data-action="clear-audit" data-tooltip="Clear all entries from the audit log view.">Clear Log</button>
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
              <tbody id="folder-audit-tbody">${auditRowsHtml}</tbody>
            </table>
          </div>
        </div>
      </details>
    </div>
  `;

  const presetsJson = JSON.stringify(state.presets).replace(/</g, '\\u003c');
  const disabledJson = JSON.stringify(state.disabledTools ?? []).replace(/</g, '\\u003c');
  const activeConnectUrlJson = JSON.stringify(qrTargetUrl).replace(/</g, '\\u003c');
  const auditJson = JSON.stringify(initialAuditEntries).replace(/</g, '\\u003c');

  const scriptHtml = `<script>
    (function () {
      let currentPresets = ${presetsJson};
      let currentDisabledTools = new Set(${disabledJson});
      let auditEntries = ${auditJson};
      const ALLOWED_OUTCOMES = new Set(['allowed', 'denied', 'policy_blocked', 'approval_denied', 'rate_limited', 'paused', 'error']);
      let connectorUrls = {
        publicMcp: ${JSON.stringify(publicUrl).replace(/</g, '\\u003c')},
        publicSse: ${JSON.stringify(publicSseUrl).replace(/</g, '\\u003c')},
        localMcp: ${JSON.stringify(localUrl).replace(/</g, '\\u003c')},
      };
      let activeConnectUrl = ${activeConnectUrlJson};
      let revealToken = false;
      let qrRevealUntil = 0;
      let qrRevealTimer = null;

      function maskUrl(u) {
        if (!u) return '';
        return revealToken ? u : u.replace(/(\\/(?:mcp|sse|messages)\\/)([A-Za-z0-9_-]+)/, '$1••••••••••••••••');
      }

      function renderConnector() {
        const pubEl = document.getElementById('folder-url-public');
        const sseEl = document.getElementById('folder-url-public-sse');
        const locEl = document.getElementById('folder-url-local');
        if (pubEl) {
          if (connectorUrls.publicMcp) pubEl.textContent = maskUrl(connectorUrls.publicMcp);
          else pubEl.innerHTML = 'Tunnel inactive (local-only) — <a href="/#sec-tunnel-link">Configure Tunnel</a>';
        }
        if (sseEl) sseEl.textContent = connectorUrls.publicSse ? maskUrl(connectorUrls.publicSse) : '—';
        if (locEl) locEl.textContent = maskUrl(connectorUrls.localMcp);
        const qrImg = document.getElementById('folder-qr-img');
        const qrPh = document.getElementById('folder-qr-placeholder');
        const hasToken = /\\/(?:mcp|sse)\\/[A-Za-z0-9_-]+$/.test(activeConnectUrl);
        const showQr = !hasToken || revealToken || Date.now() < qrRevealUntil;
        if (qrImg && qrPh) {
          if (!showQr) {
            qrImg.style.display = 'none';
            qrImg.removeAttribute('src');
            qrPh.style.display = 'flex';
          } else {
            const qrTarget = connectorUrls.publicMcp ? 'folderPublicMcp' : 'folderLocalMcp';
            qrImg.src = '/api/qr?target=' + encodeURIComponent(qrTarget) + '&v=' + Date.now();
            qrImg.style.display = 'block';
            qrPh.style.display = 'none';
          }
        }
      }

      function buildSnippet(kind, unmasked) {
        const snippetUrl = unmasked ? activeConnectUrl : maskUrl(activeConnectUrl);
        if (kind === 'desktop') {
          return JSON.stringify(
            {
              mcpServers: {
                'local-folder': {
                  command: 'npx',
                  args: ['-y', 'mcp-remote', snippetUrl],
                },
              },
            },
            null,
            2
          );
        }
        if (kind === 'cursor') {
          return JSON.stringify(
            {
              mcpServers: {
                'local-folder': {
                  type: 'http',
                  url: snippetUrl,
                },
              },
            },
            null,
            2
          );
        }
        if (kind === 'curl') {
          return (
            'curl -s -X POST ' +
            JSON.stringify(snippetUrl) +
            ' -H "Content-Type: application/json" -d ' +
            JSON.stringify('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
          );
        }
        return JSON.stringify({ name: 'Local Folder', url: snippetUrl }, null, 2);
      }
      renderConnector();

      async function refreshFolderView() {
        try {
          const res = await fetch(window.location.pathname, { cache: 'no-store' });
          if (!res.ok) return;
          const html = await res.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');
          const ids = [
            'sec-setup',
            'sec-overview',
            'sec-telemetry',
            'sec-connector',
            'sec-folder-mounts',
            'sec-folder-security',
            'sec-folder-presets',
            'sec-folder-jobs',
            'sec-folder-snapshots',
            'sec-folder-agent',
          ];
          const presetsDataEl = doc.getElementById('folder-presets-data');
          if (presetsDataEl && presetsDataEl.textContent) {
            try {
              currentPresets = JSON.parse(presetsDataEl.textContent);
            } catch {}
          }
          const urlsDataEl = doc.getElementById('folder-urls-data');
          if (urlsDataEl && urlsDataEl.textContent) {
            try {
              const parsedUrls = JSON.parse(urlsDataEl.textContent);
              connectorUrls = {
                publicMcp: parsedUrls.publicMcp || '',
                publicSse: parsedUrls.publicSse || '',
                localMcp: parsedUrls.localMcp || '',
              };
              activeConnectUrl = parsedUrls.activeConnectUrl || '';
            } catch {}
          }
          const activeEl = document.activeElement;
          for (const id of ids) {
            const cur = document.getElementById(id);
            const next = doc.getElementById(id);
            if (!cur || !next) continue;
            if (activeEl && cur.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT')) {
              continue;
            }
            const curDetails = cur.querySelector('details.sec-details');
            const wasOpen = curDetails ? curDetails.open : null;
            cur.replaceWith(next);
            if (wasOpen !== null) {
              const nextDetails = next.querySelector('details.sec-details');
              if (nextDetails) nextDetails.open = wasOpen;
            }
          }
          renderConnector();
          if (typeof window.lmcpInitCollapsibleSections === 'function') {
            window.lmcpInitCollapsibleSections();
          }
          window.dispatchEvent(new CustomEvent('lmcp:view-refreshed'));
        } catch {
          // Ignore transient refresh errors.
        }
      }

      document.addEventListener('click', async (ev) => {
        const el = ev.target instanceof Element ? ev.target.closest('[data-action]') : null;
        if (!el) return;
        const action = el.getAttribute('data-action');
        const disableDuringAction = el instanceof HTMLButtonElement && ['add-mount', 'remove-mount', 'add-preset', 'suggest-presets', 'delete-preset', 'stop-job', 'undo-snapshot', 'toggle-service', 'restart-service', 'rotate-token', 'clear-audit'].includes(action || '');
        if (disableDuringAction) el.disabled = true;
        try {
          if (action === 'setup-step') {
            const stepId = el.getAttribute('data-step-id') || '';
            const nextVal = el.getAttribute('data-step-val') === 'done' ? 'done' : 'pending';
            await window.lmcpPostJson('/api/settings', { dashboardSetupSteps: { [stepId]: nextVal } });
            const card = document.querySelector('[data-step-card="' + CSS.escape(stepId) + '"]');
            if (card) card.classList.toggle('done', nextVal === 'done');
            el.setAttribute('data-step-val', nextVal === 'done' ? 'pending' : 'done');
            el.textContent = nextVal === 'done' ? 'Undo' : 'Done';
            el.className = 'btn' + (nextVal === 'done' ? '' : ' success');
            const prog = document.getElementById('setup-progress');
            if (prog) {
              const allCards = document.querySelectorAll('#sec-setup .setup-step');
              const doneCards = document.querySelectorAll('#sec-setup .setup-step.done');
              prog.textContent = doneCards.length + ' / ' + allCards.length;
            }
          } else if (action === 'dismiss-setup' || action === 'reopen-setup') {
            const dismissed = action === 'dismiss-setup';
            await window.lmcpPostJson('/api/settings', { dashboardSetupDismissed: dismissed });
            const sec = document.getElementById('sec-setup');
            const reopenBtn = document.getElementById('btn-reopen-setup');
            if (sec) sec.classList.toggle('hidden', dismissed);
            if (reopenBtn) reopenBtn.style.display = dismissed ? '' : 'none';
            window.showToast(dismissed ? 'Setup guide dismissed' : 'Setup guide reopened');
          } else if (action === 'reveal-qr') {
            clearTimeout(qrRevealTimer);
            qrRevealUntil = Date.now() + 30000;
            renderConnector();
            const capEl = document.getElementById('folder-qr-caption');
            if (capEl) capEl.textContent = 'Visible for 30s — Scan for Folder MCP URL';
            qrRevealTimer = setTimeout(() => {
              qrRevealUntil = 0;
              renderConnector();
              if (capEl) capEl.textContent = 'Scan for Folder MCP URL';
            }, 30000);
          } else if (action === 'toggle-reveal') {
            revealToken = !revealToken;
            renderConnector();
          } else if (action === 'rotate-token') {
            if (!window.confirm('Rotate connector token? Existing URLs with the old token will stop working.')) return;
            await window.lmcpPostJson('/api/token/rotate', {});
            window.showToast('Connector token rotated');
            await refreshFolderView();
          } else if (action === 'copy-url') {
            const kind = el.getAttribute('data-url-kind') || '';
            const raw = connectorUrls[kind] || '';
            if (!raw) return;
            await navigator.clipboard.writeText(raw);
            window.showToast('Copied URL to clipboard');
          } else if (action === 'copy-text') {
            const text = el.getAttribute('data-copy') || '';
            if (!text) return;
            await navigator.clipboard.writeText(text);
            window.showToast('Copied to clipboard');
          } else if (action === 'copy-snippet') {
            const kind = el.getAttribute('data-snippet') || 'web';
            const label = (el.textContent || 'Client').trim();
            await navigator.clipboard.writeText(buildSnippet(kind, true));
            window.showToast('Copied ' + label + ' snippet to clipboard', { type: 'success' });
          } else if (action === 'pick-folder') {
            const res = await window.lmcpPostJson('/api/folder/mounts/pick', {});
            const cancelled = Boolean(res && (res.result ? res.result.cancelled : res.cancelled));
            if (cancelled) {
              window.showToast('Folder selection cancelled');
            } else {
              window.showToast('Mounted folder');
              await refreshFolderView();
            }
          } else if (action === 'add-mount') {
            const pathInput = document.getElementById('manual-mount-path');
            const roInput = document.getElementById('manual-mount-ro');
            const folderPath = pathInput && 'value' in pathInput ? pathInput.value.trim() : '';
            const readOnly = roInput && 'checked' in roInput ? Boolean(roInput.checked) : false;
            if (!folderPath) throw new Error('Enter a folder path');
            await window.lmcpPostJson('/api/folder/mounts/add', { path: folderPath, readOnly });
            window.showToast('Mounted folder');
            await refreshFolderView();
          } else if (action === 'remove-mount') {
            const name = el.getAttribute('data-name') || '';
            await window.lmcpPostJson('/api/folder/mounts/remove', { name });
            window.showToast('Unmounted ' + name);
            await refreshFolderView();
          } else if (action === 'toggle-security') {
            const key = el.getAttribute('data-key') || '';
            const value = el.getAttribute('data-value') === 'true';
            if (key === 'shellEnabled' && value && !window.confirm('Enable unrestricted shell tool (run_command)?')) {
              return;
            }
            if (key === 'secretGuardEnabled' && !value && !window.confirm('Disable Secret Guard (.env/.git/.ssh protection)?')) {
              return;
            }
            await window.lmcpPostJson('/api/folder/security', { [key]: value });
            window.showToast('Security settings updated');
            await refreshFolderView();
          } else if (action === 'add-preset') {
            const name = ((document.getElementById('preset-name') || {}).value || '').trim();
            const rawCommand = ((document.getElementById('preset-cmd') || {}).value || '').trim();
            const cwd = ((document.getElementById('preset-cwd') || {}).value || '').trim();
            if (!name || !rawCommand) throw new Error('Preset name and command are required');
            if (currentPresets.some((p) => String(p.name || '').trim().toLowerCase() === name.toLowerCase())) {
              throw new Error('Preset "' + name + '" already exists');
            }
            const parts = rawCommand.split(/\\s+/).filter(Boolean);
            const nextItem = {
              id: 'preset_' + Date.now().toString(36),
              name,
              command: parts[0],
              args: parts.slice(1),
              mount: cwd || null,
            };
            const next = [...currentPresets, nextItem];
            await window.lmcpPostJson('/api/folder/presets', { presets: next });
            window.showToast('Preset added');
            await refreshFolderView();
          } else if (action === 'edit-preset') {
            const cell = el.parentElement;
            if (!cell || cell.querySelector('input')) return;
            const idx = Number(el.getAttribute('data-index'));
            const field = el.getAttribute('data-field') || '';
            const preset = currentPresets[idx];
            if (!preset || (field !== 'name' && field !== 'command')) return;
            const originalText = field === 'name'
              ? String(preset.name || '')
              : [preset.command, ...(preset.args || [])].join(' ');
            const input = document.createElement('input');
            input.type = 'text';
            input.value = originalText;
            input.className = 'mono';
            input.setAttribute('aria-label', 'Edit preset ' + field);
            el.style.display = 'none';
            cell.appendChild(input);
            input.focus();
            input.select();
            let finished = false;
            const restore = () => {
              if (input.parentNode) input.remove();
              el.style.display = '';
              el.textContent = originalText;
              el.focus();
            };
            const commit = async () => {
              if (finished) return;
              finished = true;
              const nextVal = input.value.trim();
              if (!nextVal || nextVal === originalText.trim()) {
                restore();
                return;
              }
              if (
                field === 'name' &&
                currentPresets.some((p, i) => i !== idx && String(p.name || '').trim().toLowerCase() === nextVal.toLowerCase())
              ) {
                window.showToast('Error: Preset "' + nextVal + '" already exists', { type: 'error' });
                restore();
                return;
              }
              const updated = currentPresets.map((p, i) => {
                if (i !== idx) return p;
                if (field === 'name') return Object.assign({}, p, { name: nextVal });
                const parts = nextVal.split(/\\s+/).filter(Boolean);
                return Object.assign({}, p, { command: parts[0], args: parts.slice(1) });
              });
              try {
                await window.lmcpPostJson('/api/folder/presets', { presets: updated });
                window.showToast('Preset updated');
                await refreshFolderView();
              } catch (saveErr) {
                window.showToast('Error: ' + saveErr.message, { type: 'error' });
                restore();
              }
            };
            input.addEventListener('blur', commit);
            input.addEventListener('keydown', (kev) => {
              if (kev.key === 'Enter') {
                kev.preventDefault();
                input.blur();
              } else if (kev.key === 'Escape') {
                finished = true;
                restore();
              }
            });
          } else if (action === 'delete-preset') {
            const idx = Number(el.getAttribute('data-index'));
            const next = currentPresets.filter((_, i) => i !== idx);
            await window.lmcpPostJson('/api/folder/presets', { presets: next });
            window.showToast('Preset removed');
            await refreshFolderView();
          } else if (action === 'suggest-presets') {
            const mount = el.getAttribute('data-mount') || '';
            if (!mount) throw new Error('Mount a folder first');
            const res = await fetch('/api/folder/presets/suggest?mount=' + encodeURIComponent(mount));
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
            const suggested = Array.isArray(data.result?.suggestions)
              ? data.result.suggestions
              : Array.isArray(data.presets)
                ? data.presets
                : [];
            if (suggested.length === 0) {
              window.showToast('No presets detected in ' + mount);
              return;
            }
            const existingNames = new Set(currentPresets.map((p) => p.name));
            const merged = [...currentPresets, ...suggested.filter((p) => !existingNames.has(p.name))];
            await window.lmcpPostJson('/api/folder/presets', { presets: merged });
            window.showToast('Added ' + (merged.length - currentPresets.length) + ' suggested presets');
            await refreshFolderView();
          } else if (action === 'stop-job') {
            const jobId = el.getAttribute('data-job-id') || '';
            await window.lmcpPostJson('/api/folder/jobs/' + encodeURIComponent(jobId) + '/stop', {});
            window.showToast('Stopped job ' + jobId);
            await refreshFolderView();
          } else if (action === 'undo-snapshot') {
            const id = el.getAttribute('data-snapshot-id') || '';
            try {
              await window.lmcpPostJson('/api/folder/snapshots/' + encodeURIComponent(id) + '/revert', {});
            } catch (err) {
              if (String(err.message).toLowerCase().includes('modified') && window.confirm(err.message + ' Force revert anyway?')) {
                await window.lmcpPostJson('/api/folder/snapshots/' + encodeURIComponent(id) + '/revert', { force: true });
              } else {
                throw err;
              }
            }
            window.showToast('Reverted file edit');
            await refreshFolderView();
          } else if (action === 'toggle-service') {
            const id = el.getAttribute('data-service') || 'folder';
            const enabled = el.getAttribute('data-enabled') === 'true';
            await window.lmcpPostJson('/api/services/' + encodeURIComponent(id) + '/enable', { enabled });
            window.showToast((enabled ? 'Enabled ' : 'Disabled ') + id);
            await refreshFolderView();
          } else if (action === 'restart-service') {
            const id = el.getAttribute('data-service') || 'folder';
            const mode = el.getAttribute('data-mode') || 'quick';
            await window.lmcpPostJson('/api/services/' + encodeURIComponent(id) + '/restart', { mode });
            window.showToast('Restarted ' + id + ' (' + mode + ')');
            await refreshFolderView();
          } else if (action === 'clear-audit') {
            await window.lmcpPostJson('/api/audit/clear', {});
            auditEntries = [];
            renderFolderAudit();
            window.showToast('Audit view cleared');
          }
        } catch (err) {
          window.showToast('Error: ' + err.message, { type: 'error' });
        } finally {
          if (disableDuringAction) el.disabled = false;
        }
      });

      function renderFolderAudit() {
        const tbody = document.getElementById('folder-audit-tbody');
        if (!tbody) return;
        const filterEl = document.getElementById('filter-folder-outcome');
        const searchEl = document.getElementById('search-folder-audit');
        const filter = filterEl ? filterEl.value : 'all';
        const q = searchEl ? (searchEl.value || '').trim().toLowerCase() : '';
        const rows = auditEntries.filter((e) => {
          if (filter !== 'all' && e.outcome !== filter) return false;
          if (!q) return true;
          const hay = [e.toolName, e.rpcMethod, e.argsSummary, e.note, e.clientIp, e.path].join(' ').toLowerCase();
          return hay.includes(q);
        });
        if (!rows.length) {
          tbody.innerHTML = '<tr><td colspan="8" class="audit-empty-cell">No matching audit entries.</td></tr>';
          return;
        }
        tbody.innerHTML = rows.slice(0, 150).map((e) => {
          const methodCell = e.toolName
            ? '<strong>' + window.escapeHtml(e.toolName) + '</strong> <span class="text-muted">(' + window.escapeHtml(e.rpcMethod || '') + ')</span>'
            : window.escapeHtml(e.rpcMethod || ((e.httpMethod || '') + ' ' + (e.path || '')));
          const detail = e.argsSummary || e.note || '—';
          const outcomeClass = ALLOWED_OUTCOMES.has(e.outcome) ? e.outcome : 'error';
          return '<tr>'
            + '<td class="mono">' + window.escapeHtml(String(e.timestamp || '').slice(11, 19)) + '</td>'
            + '<td><span class="pill ' + outcomeClass + '">' + window.escapeHtml(e.outcome || '') + '</span></td>'
            + '<td class="mono">' + window.escapeHtml(String(e.statusCode ?? '')) + '</td>'
            + '<td class="mono">' + window.escapeHtml(e.clientIp || '') + '</td>'
            + '<td class="mono">' + window.escapeHtml(e.transport || '') + '</td>'
            + '<td class="mono">' + methodCell + '</td>'
            + '<td class="mono audit-detail-cell">' + window.escapeHtml(detail) + '</td>'
            + '<td class="mono">' + window.escapeHtml(String(e.durationMs ?? 0)) + 'ms</td>'
            + '</tr>';
        }).join('');
      }

      document.getElementById('filter-folder-outcome')?.addEventListener('change', renderFolderAudit);
      document.getElementById('search-folder-audit')?.addEventListener('input', renderFolderAudit);

      document.addEventListener('change', async (ev) => {
        const el = ev.target instanceof Element ? ev.target : null;
        if (!el) return;
        const action = el.getAttribute('data-action');
        if (action === 'toggle-security-switch' && el instanceof HTMLInputElement) {
          const key = el.getAttribute('data-key');
          const value = el.checked;
          if (key === 'shellEnabled' && value && !window.confirm('Enable unrestricted shell tool (run_command)?')) {
            el.checked = false;
            return;
          }
          if (key === 'secretGuardEnabled' && !value && !window.confirm('Disable Secret Guard (.env/.git/.ssh protection)?')) {
            el.checked = true;
            return;
          }
          try {
            await window.lmcpPostJson('/api/folder/security', { [key]: value });
            window.showToast('Security settings updated');
            await refreshFolderView();
          } catch (err) {
            el.checked = !value;
            window.showToast('Error: ' + err.message, { type: 'error' });
          }
          return;
        }
        if (action !== 'toggle-tool') return;
        const toolName = el.getAttribute('data-tool') || '';
        const enabled = el instanceof HTMLInputElement ? el.checked : true;
        if (enabled) currentDisabledTools.delete(toolName);
        else currentDisabledTools.add(toolName);
        try {
          await window.lmcpPostJson('/api/folder/security', { disabledTools: Array.from(currentDisabledTools) });
          window.showToast((enabled ? 'Enabled ' : 'Disabled ') + toolName);
        } catch (err) {
          if (el instanceof HTMLInputElement) el.checked = !enabled;
          if (enabled) currentDisabledTools.add(toolName);
          else currentDisabledTools.delete(toolName);
          window.showToast('Error: ' + err.message, { type: 'error' });
        }
      });

      window.addEventListener('lmcp:state', (ev) => {
        const st = ev.detail;
        if (!st || typeof st !== 'object') return;
        const paused = Boolean(st.proxy && st.proxy.paused);
        const svc = Array.isArray(st.services) ? st.services.find((s) => s && s.id === 'folder') : null;
        const enabled = svc ? svc.enabled !== false : true;
        const rawState = svc && svc.state ? String(svc.state).toUpperCase() : 'RUNNING';
        const statusEl = document.getElementById('folder-svc-status');
        if (statusEl) {
          statusEl.textContent = paused ? 'STOPPED' : !enabled ? 'DISABLED' : rawState;
        }
        const toggleBtn = document.getElementById('btn-folder-toggle');
        if (toggleBtn) {
          toggleBtn.textContent = enabled ? 'Disable' : 'Enable';
          toggleBtn.classList.toggle('danger', enabled);
          toggleBtn.setAttribute('data-enabled', enabled ? 'false' : 'true');
        }
        const postureEl = document.getElementById('folder-sec-posture');
        if (postureEl && st.settings) {
          const ro = Boolean(st.settings.readOnlyMode || (svc && svc.readOnly));
          const sg = svc ? svc.secretGuardEnabled !== false : true;
          const sh = svc ? Boolean(svc.shellEnabled) : false;
          postureEl.textContent = ro ? 'READ-ONLY' : sg && !sh ? 'PROTECTED' : 'CUSTOM';
        }
        void refreshFolderView();
      });

      window.addEventListener('lmcp:entry', (ev) => {
        const e = ev.detail;
        if (!e || e.transport !== 'folder') return;
        auditEntries.unshift(e);
        if (auditEntries.length > 150) auditEntries.length = 150;
        renderFolderAudit();
      });

      window.addEventListener('lmcp:cleared', () => {
        auditEntries = [];
        renderFolderAudit();
      });

      document.addEventListener('keydown', (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement)) return;
        if (target.getAttribute('data-action') === 'reveal-qr' && (ev.key === 'Enter' || ev.key === ' ')) {
          ev.preventDefault();
          target.click();
        }
      });

      if (typeof window.lmcpInitCollapsibleSections === 'function') {
        window.lmcpInitCollapsibleSections(${JSON.stringify(collapsedSections).replace(/</g, '\\u003c')});
      }
    })();
  </script>
  ${renderTaskAgentClientScript({
    serviceId: 'folder',
    sectionId: 'sec-folder-agent',
    taskAgent: state.taskAgent,
    agentProbe: state.agent,
  })}`;

  return renderDashboardShell({
    title: 'Local Folder',
    activeId: 'folder',
    navItems,
    topbarActionsHtml,
    bodyHtml,
    scriptHtml,
    paused: isPaused,
  });
}
