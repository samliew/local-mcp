// @ts-check
import { renderLocalTimestampAttrs } from '../shared/dashboard-datetime.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderExtraToolsCardHtml,
  renderOpenApiToggleHtml,
  renderReopenSetupButton,
  renderSetupSection,
  renderTaskAgentClientScript,
  renderTaskAgentSectionHtml,
} from '../shared/service-dashboard-helpers.js';
import { resolvePageSetupDismissed } from '../shared/settings-store.js';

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
 *   enableOpenApi?: boolean,
 *   disabledTools?: string[],
 *   availableTools?: Array<string | { name: string }>,
 *   registeredTools?: Array<{ name: string, category?: string }>,
 *   extraTools?: Array<{ name: string, title?: string, category?: string, active?: boolean, injected?: boolean, reason?: string }>,
 *   jobs?: Array<{ id: string, command: string, cwd: string, status: string, startedAt?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   settings?: { dashboardSetupDismissed?: boolean, dashboardSetupDismissedPages?: Record<string, boolean>, dashboardCollapsedSections?: Record<string, boolean>, dashboardSetupSteps?: Record<string, 'pending' | 'done' | 'skipped'> },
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
 *   urls?: { localUrl?: string, publicUrl?: string, localMcp?: string, publicMcp?: string | null, publicSse?: string | null, oauthUrl?: string, tokenUrl?: string, openApiUrl?: string | null },
 *   linkMode?: 'oauth' | 'token',
 *   proxy?: { paused?: boolean },
 *   taskAgent?: import('../shared/settings-store.js').TaskAgentSettings,
 *   agent?: import('../shared/llm-providers.js').ProviderProbeSummary | null,
 * }} state
 * @returns {string}
 */
export function renderFolderDashboardView(state) {
  const navItems = buildServiceNavItems(state.services, Boolean(state.proxy?.paused));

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
    'folder_run_preset',
    'folder_create_preset',
    'folder_run_checks',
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
  const setupDismissed = resolvePageSetupDismissed(state.settings, 'folder');
  const setupStepStates = state.settings?.dashboardSetupSteps ?? {};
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

  const mountsHtml =
    state.mounts.length === 0
      ? '<p class="muted">No folders mounted yet. Click <strong>Pick Folder…</strong> or enter a path below.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th class="col-md">Workspace Alias</th><th class="col-xl">Local Path</th><th class="nowrap">Mode</th><th class="text-right nowrap">Actions</th></tr></thead>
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
          <thead><tr><th class="col-md">Name</th><th class="col-lg">Command</th><th class="col-md">CWD</th><th class="text-right nowrap">Actions</th></tr></thead>
          <tbody>
            ${state.presets
              .map(
                (p, idx) => `<tr>
                  <td class="mono"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="name" title="Click to edit">${escapeHtml(p.name)}</button></td>
                  <td class="mono"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="command" title="Click to edit">${escapeHtml([p.command, ...(p.args ?? [])].join(' '))}</button></td>
                  <td class="mono">${escapeHtml(p.mount ?? '(any mount)')}</td>
                  <td class="text-right nowrap"><button type="button" class="btn primary" data-action="run-preset" data-index="${idx}" data-tooltip="Run this command preset.">Run</button> <button type="button" class="btn danger" data-action="delete-preset" data-index="${idx}">Remove</button></td>
                </tr>`
              )
              .join('\n')}
          </tbody>
        </table></div>`;

  const jobsHtml =
    jobs.length === 0
      ? '<p class="muted">No active or recent background jobs.</p>'
      : `<div class="table-wrap"><table>
          <thead><tr><th class="col-md">Job ID</th><th class="col-lg">Command</th><th class="nowrap">Status</th><th class="nowrap">Actions</th></tr></thead>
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
          <thead><tr><th class="nowrap">Time</th><th class="col-md">Tool</th><th class="col-lg">File</th><th class="nowrap">Undo</th></tr></thead>
          <tbody>
            ${state.snapshots
              .map((s) => {
                const snapTs = renderLocalTimestampAttrs(s.timestamp, { mode: 'datetime', emptyText: '—' });
                return `<tr>
                  <td class="muted nowrap"${snapTs.attrs ? ` ${snapTs.attrs}` : ''}>${escapeHtml(snapTs.text)}</td>
                  <td class="mono">${escapeHtml(s.tool)}</td>
                  <td class="mono">${escapeHtml(s.mountName)}/${escapeHtml(s.relPath)}</td>
                  <td>
                    ${
                      s.reverted
                        ? '<span class="pill">Reverted</span>'
                        : `<button type="button" class="btn" data-action="undo-snapshot" data-snapshot-id="${escapeHtml(s.id)}" data-tooltip="Revert this file to its pre-edit snapshot.">Undo</button>`
                    }
                  </td>
                </tr>`;
              })
              .join('\n')}
          </tbody>
        </table></div>`;

  const toolTogglesHtml =
    toolGroups.length === 0
      ? ''
      : `<div style="margin-top:12px;">
          <div class="subpanel-title">Per-Tool Access</div>
          <div class="field-desc">Turn individual tools on or off without restarting the service.</div>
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
                        <span class="switch switch-sm"><input type="checkbox" class="w-auto" data-action="toggle-tool" data-tool="${escapeHtml(t.name)}" ${enabled && !blocked ? 'checked' : ''} ${blocked ? 'disabled' : ''} /><span class="slider"></span></span>
                        <span class="mono">${escapeHtml(t.name)}</span>
                      </label>`;
                    })
                    .join('\n')}
                </div>
              </div>`
            )
            .join('\n')}
        </div>`;

  const initialAuditEntries = (state.audit ?? []).slice(0, 150);

  const firstMount = state.mounts[0]?.name ?? '';
  const readOnlyMountCount = state.mounts.filter((m) => m.readOnly).length;
  const runningJobsCount = jobs.filter((j) => j.status === 'running').length;

  const topbarActionsHtml = renderReopenSetupButton(setupDismissed, 'folder');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'folder',
      subtitle:
        'Choose allowed folders, review security settings &amp; command presets, and connect your AI services via <span class="mono">/mcp</span>.',
      setupDismissed,
      setupSteps: setupStepStates,
      steps: [
        {
          id: 'folder-mount',
          title: '1. Mount a Local Folder',
          descriptionHtml:
            'Use <strong>Pick Folder…</strong> or enter a path in <strong>Mounted Folders</strong> to make a folder available to AI services.',
          href: '#sec-folder-mounts',
          linkLabel: 'Mount Folder',
          linkTooltip: 'Jump to Mounted Folders.',
          autoDone: state.mounts.length > 0,
        },
        {
          id: 'folder-security',
          title: '2. Review Security & Presets',
          descriptionHtml:
            '<strong>Read-Only Mode</strong> starts ON by default; keep <strong>Secret Guard</strong> ON, add <strong>Command Presets</strong> via <strong>Suggest from Mount</strong>, and note 1-Click Undo in <strong>Modified Files</strong>.',
          links: [
            { href: '#sec-folder-security', label: 'Security Settings', tooltip: 'Jump to Security Settings.' },
            { href: '#sec-folder-presets', label: 'Presets', tooltip: 'Jump to Command Presets.' },
          ],
          autoDone: state.presets.length > 0,
        },
        {
          id: 'folder-connect',
          title: '3. Connect AI Services',
          descriptionHtml:
            'Copy the shared <span class="mono">/mcp</span> link from <strong>Connection</strong> on Shared into your AI services.',
          href: '/#sec-shared-connector',
          linkLabel: 'Connection',
          linkTooltip: 'Open Connection links and setup snippets on Shared.',
          autoDone: tel.totalRequests > 0,
        },
      ],
    })}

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
              <div class="controls">
                <button type="button" id="btn-folder-toggle" class="btn${folderEnabled ? ' danger' : ''}" data-action="toggle-service" data-service="folder" data-enabled="${folderEnabled ? 'false' : 'true'}" data-tooltip="Enable or disable the Local Folder MCP service.">${folderEnabled ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn" data-action="restart-service" data-service="folder" data-mode="quick" data-tooltip="Reload Local Folder handler without restarting the daemon.">Quick Restart</button>
                <button type="button" class="btn danger" data-action="restart-service" data-service="folder" data-mode="full" data-tooltip="Fully stop and restart the Local Folder service.">Full Restart</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Mounted Folders</h2>
              <div class="metric" id="folder-mounts-count">${state.mounts.length}</div>
              <div class="meta">${state.mounts.length - readOnlyMountCount} read/write • ${readOnlyMountCount} read-only</div>
            </div>
            ${renderExtraToolsCardHtml(state.extraTools)}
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
              <div class="meta">Response Time (Median / p95)</div>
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
              <div class="meta">Most Used Tools</div>
              <div id="tel-folder-tools" class="tool-chips">${topToolsHtml}</div>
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
            <label class="inline-toggle"><span class="switch switch-sm"><input type="checkbox" id="manual-mount-ro" /><span class="slider"></span></span><span>Read-Only</span></label>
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
                    <span class="switch"><input id="set-folder-readonly" type="checkbox" data-action="toggle-security-switch" data-key="readOnly" ${state.readOnly || state.globalReadOnly ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Global Read-Only is ON; turn it OFF on the Shared Dashboard first."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">${state.globalReadOnly ? 'Locked ON by Global Read-Only on the Shared Dashboard. ' : ''}Blocks creating, editing, or deleting files and running commands.</div>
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
                  <div class="field-desc">Blocks reading .env files, private keys, and other sensitive files.</div>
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
                  <div class="field-desc">Allows running shell commands and background jobs inside allowed folders.</div>
                </div>
              </div>
            </div>
          </div>
          ${renderOpenApiToggleHtml({
            serviceId: 'folder',
            enableOpenApi: Boolean(state.enableOpenApi),
            openApiUrl: state.urls?.openApiUrl ?? null,
            useAutosaveKey: false,
          })}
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
      enabledDesc: 'Enables folder_run_task and folder_review_diff when an AI provider is ready.',
      taskAgent: state.taskAgent,
      agentProbe: state.agent,
      collapsed: collapsedSections,
    })}

    ${renderAuditSection({
      serviceId: 'folder',
      sectionId: 'sec-folder-audit',
      collapsedMap: collapsedSections,
      auditEntries: initialAuditEntries,
      clearBtnId: 'btn-clear-folder-audit',
      omitDataScript: true,
    })}
  `;

  const presetsJson = JSON.stringify(state.presets).replace(/</g, '\\u003c');
  const disabledJson = JSON.stringify(state.disabledTools ?? []).replace(/</g, '\\u003c');
  const auditJson = JSON.stringify(initialAuditEntries).replace(/</g, '\\u003c');

  const scriptHtml = `<script>
    (function () {
      let currentPresets = ${presetsJson};
      let currentDisabledTools = new Set(${disabledJson});
      let auditEntries = ${auditJson};
      const ALLOWED_OUTCOMES = new Set(['allowed', 'denied', 'policy_blocked', 'approval_denied', 'rate_limited', 'paused', 'error']);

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
          if (typeof window.lmcpInitCollapsibleSections === 'function') {
            window.lmcpInitCollapsibleSections();
          }
          window.dispatchEvent(new CustomEvent('lmcp:view-refreshed'));
        } catch {
          // Ignore transient refresh errors.
        }
      }

      async function confirmFolderSecurityChange(key, value) {
        if (key === 'shellEnabled' && value) {
          return window.lmcpConfirm({
            title: 'Enable Shell Execution',
            message: 'Enable shell command execution for Local Folder?',
            details: 'Allows AI services to run shell commands inside allowed folders.',
            confirmLabel: 'Enable Shell',
            cancelLabel: 'Cancel',
            danger: true,
          });
        }
        if (key === 'secretGuardEnabled' && !value) {
          return window.lmcpConfirm({
            title: 'Disable Secret Guard',
            message: 'Disable Secret Guard protection for Local Folder?',
            details: 'AI services will be able to read and search sensitive files such as .env, .git, and .ssh.',
            confirmLabel: 'Disable Guard',
            cancelLabel: 'Cancel',
            danger: true,
          });
        }
        return true;
      }

      document.addEventListener('click', async (ev) => {
        const el = ev.target instanceof Element ? ev.target.closest('[data-action]') : null;
        if (!el) return;
        const action = el.getAttribute('data-action');
        const disableDuringAction = el instanceof HTMLButtonElement && ['add-mount', 'remove-mount', 'add-preset', 'run-preset', 'suggest-presets', 'delete-preset', 'stop-job', 'undo-snapshot', 'toggle-service', 'restart-service', 'rotate-token', 'clear-audit'].includes(action || '');
        if (disableDuringAction) el.disabled = true;
        try {
          if (action === 'setup-step') {
            const stepId = el.getAttribute('data-step-id') || '';
            const nextVal = el.getAttribute('data-step-val') === 'done' ? 'done' : 'pending';
            await window.lmcpPostJson('/api/settings', { dashboardSetupSteps: { [stepId]: nextVal } });
            const card = document.querySelector('[data-step-card="' + CSS.escape(stepId) + '"]');
            if (card) {
              card.classList.toggle('done', nextVal === 'done');
              const titleEl = card.querySelector('.setup-step-title');
              if (titleEl) {
                let pill = titleEl.querySelector('.pill.ok');
                if (nextVal === 'done' && !pill) {
                  pill = document.createElement('span');
                  pill.className = 'pill ok';
                  pill.textContent = 'Done';
                  titleEl.appendChild(pill);
                } else if (nextVal !== 'done' && pill) {
                  pill.remove();
                }
              }
            }
            el.setAttribute('data-step-val', nextVal === 'done' ? 'pending' : 'done');
            el.textContent = nextVal === 'done' ? 'Undo' : 'Done';
            el.className = 'btn ' + (nextVal === 'done' ? '' : 'success');
            const prog = document.getElementById('setup-progress');
            if (prog) {
              const allCards = document.querySelectorAll('#sec-setup .setup-step');
              const doneCards = document.querySelectorAll('#sec-setup .setup-step.done');
              prog.textContent = doneCards.length + ' / ' + allCards.length;
            }
          } else if (action === 'dismiss-setup' || action === 'reopen-setup') {
            const dismissed = action === 'dismiss-setup';
            await window.lmcpPostJson('/api/settings', { dashboardSetupDismissedPages: { folder: dismissed } });
            const sec = document.getElementById('sec-setup');
            const reopenBtn = document.getElementById('btn-reopen-setup');
            if (sec) sec.classList.toggle('hidden', dismissed);
            if (reopenBtn) reopenBtn.style.display = dismissed ? '' : 'none';
            window.showToast(dismissed ? 'Setup Guide hidden (re-open anytime from header)' : 'Setup Guide reopened');
          } else if (action === 'copy-text') {
            const text = el.getAttribute('data-copy') || '';
            if (!text) return;
            await window.lmcpCopyWithToast(text);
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
            const confirmed = await window.lmcpConfirm({
              title: 'Unmount Folder',
              message: 'Unmount folder "' + name + '" from Local Folder?',
              details: 'AI services will no longer be able to access files in this folder until it is added again.',
              confirmLabel: 'Unmount',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!confirmed) return;
            await window.lmcpPostJson('/api/folder/mounts/remove', { name });
            window.showToast('Unmounted ' + name);
            await refreshFolderView();
          } else if (action === 'toggle-security') {
            const key = el.getAttribute('data-key') || '';
            const value = el.getAttribute('data-value') === 'true';
            if (!(await confirmFolderSecurityChange(key, value))) return;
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
          } else if (action === 'run-preset') {
            const idx = Number(el.getAttribute('data-index'));
            const preset = currentPresets[idx];
            if (!preset) return;
            const presetName = preset.name || ('#' + (idx + 1));
            const cmdLine = [preset.command, ...(preset.args || [])].join(' ');
            const confirmed = await window.lmcpConfirm({
              title: 'Run Command Preset',
              message: 'Run command preset "' + presetName + '"?',
              details: cmdLine + (preset.mount ? ' (mount: ' + preset.mount + ')' : ''),
              confirmLabel: 'Run',
              cancelLabel: 'Cancel',
            });
            if (!confirmed) return;
            const res = await window.lmcpPostJson('/api/folder/presets/run', {
              presetId: preset.id || preset.name,
              mount: preset.mount || undefined,
            });
            const out = String(res.result?.stdout || res.result?.stderr || '').trim().split(/\\r?\\n/).slice(-1)[0] || '';
            window.showToast('Ran preset "' + presetName + '"' + (out ? ': ' + out.slice(0, 120) : ''), { type: 'success' });
            await refreshFolderView();
          } else if (action === 'delete-preset') {
            const idx = Number(el.getAttribute('data-index'));
            const presetName = currentPresets[idx]?.name || ('#' + (idx + 1));
            const confirmed = await window.lmcpConfirm({
              title: 'Remove Command Preset',
              message: 'Remove command preset "' + presetName + '"?',
              confirmLabel: 'Remove',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!confirmed) return;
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
            const confirmed = await window.lmcpConfirm({
              title: 'Stop Background Job',
              message: 'Terminate running background job "' + jobId + '"?',
              confirmLabel: 'Stop Job',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!confirmed) return;
            await window.lmcpPostJson('/api/folder/jobs/' + encodeURIComponent(jobId) + '/stop', {});
            window.showToast('Stopped job ' + jobId);
            await refreshFolderView();
          } else if (action === 'undo-snapshot') {
            const id = el.getAttribute('data-snapshot-id') || '';
            try {
              await window.lmcpPostJson('/api/folder/snapshots/' + encodeURIComponent(id) + '/revert', {});
            } catch (err) {
              if (String(err.message).toLowerCase().includes('modified')) {
                const confirmed = await window.lmcpConfirm({
                  title: 'Force Revert Snapshot',
                  message: String(err.message),
                  details: 'Forcing this revert will overwrite any local edits made to the file since the snapshot was taken.',
                  confirmLabel: 'Force Revert',
                  cancelLabel: 'Cancel',
                  danger: true,
                });
                if (confirmed) {
                  await window.lmcpPostJson('/api/folder/snapshots/' + encodeURIComponent(id) + '/revert', { force: true });
                } else {
                  throw err;
                }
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
            const confirmed = await window.lmcpConfirm({
              title: 'Clear Audit Log',
              message: 'Clear all entries from the audit log view?',
              confirmLabel: 'Clear Log',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!confirmed) return;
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
          const hay = [e.toolName, e.rpcMethod, e.argsSummary, e.argsPayload, e.note, e.clientIp, e.path].join(' ').toLowerCase();
          return hay.includes(q);
        });
        if (typeof window.lmcpRenderAuditRows === 'function') {
          window.lmcpRenderAuditRows(tbody, rows, 'No matching audit entries.');
        }
      }
      if (typeof window.lmcpRegisterAuditEntries === 'function') {
        window.lmcpRegisterAuditEntries(document.getElementById('folder-audit-tbody'), auditEntries);
      }

      document.getElementById('filter-folder-outcome')?.addEventListener('change', renderFolderAudit);
      document.getElementById('search-folder-audit')?.addEventListener('input', renderFolderAudit);

      document.addEventListener('change', async (ev) => {
        const el = ev.target instanceof Element ? ev.target : null;
        if (!el) return;
        const action = el.getAttribute('data-action');
        if (action === 'toggle-security-switch' && el instanceof HTMLInputElement) {
          const key = el.getAttribute('data-key') || '';
          const value = el.checked;
          if (!(await confirmFolderSecurityChange(key, value))) {
            el.checked = !value;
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
          const pill = el.closest('.pill');
          if (pill) pill.classList.toggle('disabled', !enabled);
          window.showToast((enabled ? 'Enabled ' : 'Disabled ') + toolName);
          await refreshFolderView();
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
          const det = svc && svc.details && typeof svc.details === 'object' ? svc.details : {};
          const ro = Boolean(st.settings.readOnlyMode || det.readOnly);
          const sg = det.secretGuardEnabled !== false;
          postureEl.textContent = ro ? 'READ-ONLY' : sg ? 'PROTECTED' : 'CUSTOM';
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
