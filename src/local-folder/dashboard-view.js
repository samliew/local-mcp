// @ts-check
import { renderLocalTimestampAttrs } from '../shared/dashboard-datetime.js';
import { renderTableWrapHtml, renderSwitchHtml } from '../shared/dashboard-icons.js';
import { buildServiceNavItems, escapeHtml, renderDashboardShell } from '../shared/dashboard-shell.js';
import { renderPresetWizardClientJs, renderPresetWizardModalHtml } from '../shared/preset-wizard-view.js';
import {
  formatPresetCommandLine,
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderExtraToolsCardHtml,
  renderOpenApiToggleHtml,
  renderPresetEditorClientJs,
  renderPresetRunFeedbackHtml,
  renderReopenSetupButton,
  renderSecurityPostureCardHtml,
  renderServiceClientScript,
  renderServiceStatusCardHtml,
  renderSetupSection,
  renderTaskAgentClientScript,
  renderTaskAgentSectionHtml,
  renderTelemetrySection,
  renderTelemetrySparklineHtml,
  renderToolTogglesHtml,
  renderToolsetProfileControlHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import { resolvePageSetupDismissed } from '../shared/settings-store.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from '../shared/tool-descriptions.js';

/**
 * Renders the `Local Folder` dashboard view (`/folder`).
 *
 * @param {{
 *   services: import('../shared/service-plugin.js').ServiceHealthStatus[],
 *   mounts: import('./mount-manager.js').FolderMount[],
 *   snapshots: import('./snapshot-store.js').FileSnapshotRecord[],
 *   presets: import('./tools/preset-shell-tools.js').CommandPreset[],
 *   readOnly: boolean,
 *   advancedMode?: boolean,
 *   globalReadOnly?: boolean,
 *   isSameMachine?: boolean, isLoopback?: boolean,
 *   secretGuardEnabled?: boolean,
 *   requireWriteApproval?: boolean,
 *   shellEnabled: boolean,
 *   enableOpenApi?: boolean,
 *   disabledTools?: string[],
 *   availableTools?: Array<string | { name: string }>,
 *   registeredTools?: Array<{ name: string, category?: string }>,
 *   extraTools?: Array<{ name: string, title?: string, category?: string, active?: boolean, injected?: boolean, reason?: string }>,
 *   jobs?: Array<{ id: string, command: string, cwd: string, status: string, startedAt?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   settings?: { dashboardSetupDismissed?: boolean,
 *     dashboardAdvancedMode?: boolean, dashboardSetupDismissedPages?: Record<string, boolean>, dashboardCollapsedSections?: Record<string, boolean>, dashboardSetupSteps?: Record<string, 'pending' | 'done' | 'skipped'> },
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
 *   semanticSearch?: import('../shared/settings-store.js').FolderSemanticSearchSettings,
 *   semanticIndex?: { mounts: Array<{ mount: string, fileCount: number, chunkCount: number, embeddedChunks: number, vectorDims: number, contentBytes: number, overflowed: boolean, lastUpdatedAt: string | null }> } | null,
 * }} state
 * @returns {string}
 */
export function renderFolderDashboardView(state) {
  const navItems = buildServiceNavItems(state.services, Boolean(state.proxy?.paused));

  const secretGuardEnabled = state.secretGuardEnabled !== false;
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
  const effectiveReadOnly = Boolean(state.readOnly || state.globalReadOnly);
  /** @type {Record<string, string>} */
  const folderBlockedReasons = {};
  for (const t of toolCatalog) {
    if (!state.shellEnabled && t.category === 'shell') {
      folderBlockedReasons[t.name] = 'Blocked because Shell Execution is OFF.';
    } else if (effectiveReadOnly && writeToolCategories.has(t.category)) {
      folderBlockedReasons[t.name] = state.globalReadOnly
        ? 'Blocked by Global Read-Only Mode on the Shared Dashboard.'
        : 'Blocked by Read-Only Mode on Local Folder.';
    }
  }
  const blockedFolderTools = Object.keys(folderBlockedReasons);
  const jobs = state.jobs ?? [];
  const folderService = state.services.find((s) => s.id === 'folder');
  const serviceState = folderService?.state ?? 'running';
  const folderEnabled = folderService?.enabled !== false;
  const isPaused = Boolean(state.proxy?.paused);
  const folderStatusText = isPaused ? 'STOPPED' : !folderEnabled ? 'DISABLED' : serviceState.toUpperCase();
  const missingMounts = folderService?.details?.missingMounts;
  const folderHasIssue = Boolean(
    folderEnabled &&
    (serviceState !== 'running' ||
      folderService?.lastError ||
      (Array.isArray(missingMounts) && missingMounts.length > 0) ||
      (typeof missingMounts === 'number' && missingMounts > 0))
  );
  const setupDismissed = resolvePageSetupDismissed(state.settings, 'folder');
  const setupStepStates = state.settings?.dashboardSetupSteps ?? {};
  const collapsedSections = state.settings?.dashboardCollapsedSections ?? {};
  const semSettings = state.semanticSearch ?? {
    embeddingsMode: 'none',
    embeddingModel: '',
    embeddingProvider: '',
    indexOfficeDocs: true,
    maxFilesPerMount: 20000,
    maxContentMbPerMount: 50,
    maxVectorChunksPerMount: 10000,
  };
  const semMounts = state.semanticIndex?.mounts ?? [];
  const semRowsHtml =
    semMounts.length > 0
      ? `<div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Semantic Index Mounts"><table aria-label="Semantic Index Mounts"><thead><tr><th scope="col">Mount</th><th scope="col">Files</th><th scope="col">Chunks</th><th scope="col">Vectors</th><th scope="col">Updated</th></tr></thead><tbody>${semMounts
          .map((m) => {
            const semTs = renderLocalTimestampAttrs(m.lastUpdatedAt, { mode: 'datetime', emptyText: 'Not indexed' });
            return `<tr><td><code>${escapeHtml(m.mount)}</code></td><td>${m.fileCount}</td><td>${m.chunkCount}</td><td>${m.embeddedChunks}${m.vectorDims ? ` (${m.vectorDims}d)` : ''}</td><td${semTs.attrs ? ` ${semTs.attrs}` : ''}>${escapeHtml(semTs.text)}</td></tr>`;
          })
          .join('')}</tbody></table></div>`
      : '<p class="muted">No mounts indexed yet. Mount a folder and run a search or click Rebuild Index.</p>';
  const showProviderPrivacyNotice = semSettings.embeddingsMode === 'provider';
  /** @param {string} secId */
  const secOpen = (secId) => sectionOpenAttr(collapsedSections, secId);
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

  const mountsHtml = renderTableWrapHtml({
    label: 'Mounted Folders',
    tableHtml: `<table aria-label="Mounted Folders">
          <thead><tr><th scope="col" class="col-name">Workspace Alias</th><th scope="col" class="col-xl">Local Path</th><th scope="col" class="nowrap">Mode</th><th scope="col" class="nowrap">Remote AI</th><th scope="col" class="text-right nowrap">Actions</th></tr></thead>
          <tbody>
            ${
              state.mounts.length === 0
                ? renderEmptyTableRowHtml(
                    5,
                    'No folders mounted yet. Click Browse… or enter a path below to mount a folder.'
                  )
                : state.mounts
                    .map(
                      (m) => `<tr>
                  <td class="mono col-name">${escapeHtml(m.name)}</td>
                  <td class="mono mono-path">${escapeHtml(m.rootPath)}</td>
                  <td class="nowrap">${m.readOnly ? '<span class="pill warn" data-tooltip="Mounted read-only; write and edit tools are blocked.">READ-ONLY</span>' : '<span class="pill ok" data-tooltip="Read and write file operations are allowed in this mount.">READ/WRITE</span>'}</td>
                  <td class="nowrap">
                    <button type="button" class="btn btn-sm" data-action="toggle-mount-remote" data-name="${escapeHtml(m.name)}" data-allow="${m.allowRemoteMcp !== true ? 'true' : 'false'}" aria-pressed="${m.allowRemoteMcp === true ? 'true' : 'false'}" aria-label="Allow remote AI clients for ${escapeHtml(m.name)}" data-tooltip="${m.allowRemoteMcp !== true ? 'Restricted to local loopback AI clients only. Click to allow remote AI.' : 'Accessible to remote AI clients. Click to restrict to local only.'}">
                      ${m.allowRemoteMcp !== true ? '<span class="pill warn">Local-only</span>' : '<span class="pill ok">Allowed</span>'}
                    </button>
                  </td>
                  <td class="text-right nowrap"><div class="row-actions"><button type="button" class="btn btn-sm danger" data-action="remove-mount" data-name="${escapeHtml(m.name)}">Unmount</button></div></td>
                </tr>`
                    )
                    .join('\n')
            }
          </tbody>
        </table>`,
  });

  const presetsHtml = renderTableWrapHtml({
    label: 'Command Presets',
    tableHtml: `<table aria-label="Command Presets">
          <thead><tr><th scope="col" class="col-name">Name</th><th scope="col" class="col-lg">Command</th><th scope="col" class="col-md">CWD</th><th scope="col" class="text-right nowrap">Actions</th></tr></thead>
          <tbody>
            ${
              state.presets.length === 0
                ? renderEmptyTableRowHtml(
                    4,
                    'No command presets configured. Add a safe preset or click Suggest to detect scripts.'
                  )
                : state.presets
                    .map(
                      (p, idx) => `<tr>
                  <td class="mono col-name"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="name" title="Click to edit">${escapeHtml(p.name)}</button></td>
                  <td class="mono"><button type="button" class="preset-editable" data-action="edit-preset" data-index="${idx}" data-field="command" title="Click to edit">${escapeHtml(formatPresetCommandLine(p.command, p.args ?? []))}</button>${Array.isArray(p.steps) && p.steps.length > 1 ? ` <span class="pill">${p.steps.length} steps</span>` : ''}</td>
                  <td class="mono">${escapeHtml(p.mount ?? '(any mount)')}</td>
                  <td class="text-right nowrap"><div class="row-actions"><button type="button" class="btn btn-sm" data-action="run-preset" data-index="${idx}" data-tooltip="Run this command preset.">Run</button><button type="button" class="btn btn-sm" data-action="edit-preset-wizard" data-index="${idx}" data-tooltip="Open this preset in the Guided Wizard.">Edit</button><button type="button" class="btn btn-sm danger" data-action="delete-preset" data-index="${idx}">Remove</button></div></td>
                </tr>`
                    )
                    .join('\n')
            }
          </tbody>
        </table>`,
  });

  const jobsHtml = renderTableWrapHtml({
    label: 'Background Jobs',
    tableHtml: `<table aria-label="Background Jobs">
          <thead><tr><th scope="col" class="col-id">Job ID</th><th scope="col" class="col-lg">Command</th><th scope="col" class="nowrap">Status</th><th scope="col" class="text-right nowrap">Actions</th></tr></thead>
          <tbody>
            ${
              jobs.length === 0
                ? renderEmptyTableRowHtml(4, 'No active or recent background jobs.')
                : jobs
                    .map(
                      (j) => `<tr>
                  <td class="mono col-id">${escapeHtml(j.id)}</td>
                  <td class="mono">${escapeHtml(j.command)}</td>
                  <td class="nowrap"><span class="pill ${j.status === 'running' ? 'info' : 'ok'}">${escapeHtml(j.status)}</span></td>
                  <td class="text-right nowrap"><div class="row-actions">${
                    j.status === 'running'
                      ? `<button type="button" class="btn btn-sm danger" data-action="stop-job" data-job-id="${escapeHtml(j.id)}">Stop</button>`
                      : '<span class="muted">—</span>'
                  }</div></td>
                </tr>`
                    )
                    .join('\n')
            }
          </tbody>
        </table>`,
  });

  const snapshotsHtml = renderTableWrapHtml({
    label: 'Modified Files',
    tableHtml: `<table aria-label="Modified Files">
          <thead><tr><th scope="col" class="nowrap">Time</th><th scope="col" class="col-md">Tool</th><th scope="col" class="col-lg">File</th><th scope="col" class="text-right nowrap">Actions</th></tr></thead>
          <tbody>
            ${
              state.snapshots.length === 0
                ? renderEmptyTableRowHtml(4, 'No file edits recorded yet.')
                : state.snapshots
                    .map((s) => {
                      const snapTs = renderLocalTimestampAttrs(s.timestamp, { mode: 'datetime', emptyText: '—' });
                      return `<tr>
                  <td class="muted nowrap"${snapTs.attrs ? ` ${snapTs.attrs}` : ''}>${escapeHtml(snapTs.text)}</td>
                  <td class="mono">${escapeHtml(s.tool)}</td>
                  <td class="mono mono-path">${escapeHtml(s.mountName)}/${escapeHtml(s.relPath)}</td>
                  <td class="text-right nowrap"><div class="row-actions">
                    ${s.reverted ? '<span class="pill">Reverted</span>' : ''}
                    <button type="button" class="btn btn-sm" data-action="view-snapshot-diff" data-snapshot-id="${escapeHtml(s.id)}" data-tooltip="Inspect side-by-side or unified diff for this edit.">View diff</button>
                  </div></td>
                </tr>`;
                    })
                    .join('\n')
            }
          </tbody>
        </table>`,
  });

  const toolTogglesHtml =
    toolCatalog.length === 0
      ? ''
      : `${renderToolsetProfileControlHtml({ serviceId: 'folder', currentProfile: /** @type {any} */ (state).toolsetProfile || /** @type {any} */ (state.settings)?.services?.folder?.toolsetProfile, disabled: Boolean(state.readOnly || state.globalReadOnly) })}\n` +
        renderToolTogglesHtml(toolCatalog, state.disabledTools ?? [], false, blockedFolderTools, toolGroupsMeta, {
          globalReadOnly: Boolean(state.globalReadOnly),
          blockedReasons: folderBlockedReasons,
          descriptions: TOOL_LAYMAN_DESCRIPTIONS,
        });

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
            'Use <strong>Browse…</strong> or enter a path in <strong>Mounted Folders</strong> to make a folder available to AI services.',
          href: '#sec-folder-mounts',
          linkLabel: 'Mount Folder',
          linkTooltip: 'Jump to Mounted Folders.',
          autoDone: state.mounts.length > 0,
        },
        {
          id: 'folder-security',
          title: '2. Review Security & Presets',
          descriptionHtml:
            '<strong>Read-Only Mode</strong> starts ON by default; keep <strong>Secret Guard</strong> ON, add <strong>Command Presets</strong> via <strong>Suggest</strong>, and note 1-Click Undo in <strong>Modified Files</strong>.',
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
            ${renderSecurityPostureCardHtml({
              readOnly: effectiveReadOnly,
              serviceReadOnly: Boolean(state.readOnly),
              globalReadOnly: Boolean(state.globalReadOnly),
              statusLabel: effectiveReadOnly ? 'READ-ONLY' : secretGuardEnabled ? 'PROTECTED' : 'STANDARD',
              statusClass: effectiveReadOnly ? 'status-warn' : secretGuardEnabled ? 'status-ok' : 'status-info',
              detailText: `Secret Guard: ${secretGuardEnabled ? 'ON' : 'OFF'} • Shell: ${state.shellEnabled ? 'ON' : 'OFF'} • Tools: ${availableToolNames.length}`,
              metricId: 'folder-sec-posture',
              toggleBtnId: 'btn-folder-overview-readonly',
              toggleTooltip: 'Toggle Read-Only mode for Local Folder (blocks file writes, presets, and shell tools).',
            })}
            ${renderServiceStatusCardHtml({
              serviceId: 'folder',
              serviceLabel: 'Local Folder',
              statusLabel: folderStatusText,
              statusClass:
                folderStatusText === 'RUNNING' ? 'status-ok' : folderStatusText === 'DISABLED' ? '' : 'status-err',
              running: folderStatusText === 'RUNNING',
              enabled: folderEnabled,
              hasIssue: folderHasIssue,
              metricId: 'folder-svc-status',
              toggleBtnId: 'btn-folder-toggle',
              repairLabel: 'Repair',
              reloadTooltip: 'Reload Local Folder handler without restarting the daemon.',
              restartTooltip: 'Fully stop and restart the Local Folder service.',
              repairTooltip: 'Run diagnostics and auto-repair for Local Folder mounts and watchers.',
            })}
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

    ${renderTelemetrySection({
      containerId: 'sec-telemetry',
      sectionId: 'sec-folder-telemetry',
      totalRequestsId: 'tel-total-requests',
      latencyId: 'tel-folder-latency',
      topToolsId: 'tel-folder-tools',
      collapsedMap: collapsedSections,
      totalRequests: tel.totalRequests,
      sampleCount: tel.sampleCount,
      p50Ms: tel.p50Ms,
      p95Ms: tel.p95Ms,
      metrics: [
        { label: 'Files Read', value: tel.filesRead, id: 'tel-files-read' },
        { label: 'Files Written', value: tel.filesWritten, id: 'tel-files-written' },
        { label: 'Commands Run', value: tel.commandsRun, id: 'tel-commands-run' },
        { label: 'Snapshots Created', value: tel.snapshotsCreated, id: 'tel-snapshots-created' },
        { label: 'Snapshots Reverted', value: tel.snapshotsReverted, id: 'tel-snapshots-reverted' },
        { label: 'Jobs (Running / Total)', value: `${runningJobsCount} / ${jobs.length}`, id: 'tel-jobs' },
      ],
      topTools: tel.topTools,
    })}
    ${renderTelemetrySparklineHtml({
      id: 'folder-tool-latency',
      title: 'Tool Latency',
      unit: ' ms',
      values: (Array.isArray(state.audit) ? state.audit : [])
        .map((a) => Number(/** @type {any} */ (a)?.durationMs))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .slice(-30),
    })}

    <div id="sec-folder-mounts" class="card section">
      <details class="sec-details" data-section-id="sec-folder-mounts"${secOpen('sec-folder-mounts')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Mounted Folders (${state.mounts.length})</span>
        </summary>
        <div class="sec-body">
          ${mountsHtml}
          <form class="row mt-10" id="folder-mount-form" novalidate>
            <input type="text" id="manual-mount-path" class="search-input" aria-label="Folder path to mount" placeholder="C:\\Projects\\my-app or /path/to/repo" />
            <label for="manual-mount-ro" class="inline-toggle">${renderSwitchHtml({ size: 'sm', id: 'manual-mount-ro' })}<span>Read-Only</span></label>
            <button type="button" class="btn" data-action="add-mount" data-tooltip="Mount the entered folder path into Local Folder.">Mount</button>
            ${state.isLoopback === false || state.isSameMachine === false ? '' : '<button type="button" class="btn primary" data-action="pick-folder" data-tooltip="Open the system folder picker dialog to mount a directory.">Browse…</button>'}
          </form>
        </div>
      </details>
    </div>


    <div id="sec-folder-search-index" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-folder-search-index"${secOpen('sec-folder-search-index')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Search Index (Hybrid Keyword &amp; Semantic)</span>
        </summary>
        <div class="sec-body">
          ${semRowsHtml}
          <div class="settings-grid mt-10">
            <div class="field">
              <label for="folder-embeddings-mode">Embeddings Mode</label>
              <select id="folder-embeddings-mode" data-action="save-semantic-settings">
                <option value="none"${semSettings.embeddingsMode === 'none' ? ' selected' : ''}>BM25 Keyword Only (Zero Download)</option>
                <option value="provider"${semSettings.embeddingsMode === 'provider' ? ' selected' : ''}>Provider Embeddings (Ollama / OpenAI)</option>
                <option value="local"${semSettings.embeddingsMode === 'local' ? ' selected' : ''}>Local ONNX (@huggingface/transformers)</option>
              </select>
            </div>
            <div class="field">
              <label for="folder-embedding-model">Embedding Model (optional)</label>
              <input type="text" id="folder-embedding-model" value="${escapeHtml(semSettings.embeddingModel || '')}" placeholder="nomic-embed-text or Xenova/bge-small-en-v1.5" data-action="save-semantic-settings" />
            </div>
          </div>
          ${
            showProviderPrivacyNotice
              ? '<p class="muted mt-10" id="folder-embeddings-privacy-notice">Privacy notice: when Provider Embeddings targets a non-loopback endpoint (e.g., OpenAI or OpenRouter), indexed file chunks are sent to that remote provider for vectorisation.</p>'
              : ''
          }
          <div class="row mt-10">
            <button type="button" class="btn" id="btn-folder-index-rebuild" data-action="rebuild-folder-index" data-tooltip="Rebuild the BM25 and optional vector search index for all mounted folders.">Reindex</button>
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
                    ${renderSwitchHtml({ id: 'set-folder-readonly', attrs: `data-action="toggle-security-switch" data-key="readOnly" ${state.readOnly || state.globalReadOnly ? 'checked' : ''} ${state.globalReadOnly ? ' disabled title="Global Read-Only is ON; turn it OFF on the Shared Dashboard first."' : ''}` })}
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
                    ${renderSwitchHtml({ id: 'set-folder-secret-guard', attrs: `data-action="toggle-security-switch" data-key="secretGuardEnabled" ${secretGuardEnabled ? 'checked' : ''}` })}
                  </label>
                  <div class="field-desc">Blocks reading .env files, private keys, and other sensitive files.</div>
                </div>
                <div class="toggle-field${state.requireWriteApproval ? '' : ' danger-state'}">
                  <label class="toggle-row" for="set-folder-write-approval">
                    <span class="toggle-title">Require Approval for File Writes</span>
                    ${renderSwitchHtml({ id: 'set-folder-write-approval', attrs: `data-action="toggle-security-switch" data-key="requireWriteApproval" ${state.requireWriteApproval ? 'checked' : ''}` })}
                  </label>
                  <div class="field-desc">Prompts in the dashboard with a side-by-side diff preview before applying write_file, edit_file, or apply_patch.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field${state.shellEnabled ? ' danger-state' : ''}">
                  <label class="toggle-row" for="set-folder-shell">
                    <span class="toggle-title">Shell Execution${state.shellEnabled ? ' (ON — High Risk)' : ''}</span>
                    ${renderSwitchHtml({ id: 'set-folder-shell', attrs: `data-action="toggle-security-switch" data-key="shellEnabled" ${state.shellEnabled ? 'checked' : ''}` })}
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

    <div id="sec-folder-presets" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-folder-presets"${secOpen('sec-folder-presets')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Command Presets (${state.presets.length})</span>
        </summary>
        <div class="sec-body">
          ${presetsHtml}
          ${renderPresetRunFeedbackHtml()}
          <form class="row mt-10" id="folder-preset-form" novalidate>
            <input type="text" id="preset-name" aria-label="Preset name" placeholder="Preset name (e.g. test)" class="max-w-160" />
            <input type="text" id="preset-cmd" class="search-input" aria-label="Preset command" placeholder="Command (e.g. npm test)" />
            <input type="text" id="preset-cwd" aria-label="Optional mount alias" placeholder="Optional mount alias" class="max-w-160" />
            <button type="button" class="btn" data-action="add-preset" data-tooltip="Add this command preset to the allowlist.">Add</button>
            <button type="button" class="btn primary" data-action="open-preset-wizard" data-tooltip="Open the step-by-step Guided Command Preset Wizard (supports multi-line sequences and testing).">Guided Wizard</button>
            <button type="button" class="btn btn-sm" data-action="suggest-presets" data-mount="${escapeHtml(firstMount)}" data-tooltip="Auto-detect scripts (e.g. package.json) from the first mounted folder.">Suggest</button>
          </form>
          ${renderPresetWizardModalHtml({ modalId: 'folder-preset-wizard', mode: 'folder', mounts: state.mounts })}
          <script type="application/json" id="folder-presets-data">${JSON.stringify(state.presets).replace(/</g, '\\u003c')}</script>
        </div>
      </details>
    </div>

    <div id="sec-folder-jobs" class="card section" data-advanced-only="true">
      <details class="sec-details" data-section-id="sec-folder-jobs"${secOpen('sec-folder-jobs')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Background Jobs (${jobs.length})</span>
        </summary>
        <div class="sec-body">
          ${jobsHtml}
        </div>
      </details>
    </div>

    <div id="sec-folder-snapshots" class="card section" data-advanced-only="true">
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
    })}
  `;

  const scriptHtml = `${renderServiceClientScript({
    serviceId: 'folder',
    serviceLabel: 'Local Folder',
    snippetServerName: 'local-folder',
    settingsEndpoint: '/api/folder/security',
    disabledTools: state.disabledTools ?? [],
    auditEntries: initialAuditEntries,
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-folder-telemetry',
      'sec-folder-mounts',
      'sec-folder-search-index',
      'sec-folder-security',
      'sec-folder-presets',
      'sec-folder-jobs',
      'sec-folder-snapshots',
      'sec-folder-agent',
      'sec-folder-audit',
    ],
    helperJs: `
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
            details: 'AI services will be able to read .env files, private keys, and other sensitive files.',
            confirmLabel: 'Disable Guard',
            cancelLabel: 'Cancel',
            danger: true,
          });
        }
        return true;
      }

      ${renderPresetEditorClientJs({
        presetsDataElId: 'folder-presets-data',
        presetsEndpoint: '/api/folder/presets',
        runEndpoint: '/api/folder/presets/run',
        refreshFnName: 'refreshView',
        includeMount: true,
        presetsSectionId: 'sec-folder-presets',
      })}
      ${renderPresetWizardClientJs({
        modalId: 'folder-preset-wizard',
        presetsDataElId: 'folder-presets-data',
        presetsEndpoint: '/api/folder/presets',
        testEndpoint: '/api/folder/presets/test',
        refreshFnName: 'refreshView',
        presetsSectionId: 'sec-folder-presets',
        mode: 'folder',
      })}

      if (typeof window.lmcpInitCollapsibleSections === 'function') {
        window.lmcpInitCollapsibleSections(${JSON.stringify(collapsedSections).replace(/</g, '\\u003c')});
      }
      document.addEventListener('submit', (ev) => {
        const form = ev.target;
        if (!(form instanceof HTMLFormElement)) return;
        if (form.id === 'folder-mount-form') {
          ev.preventDefault();
          const btn = form.querySelector('[data-action="add-mount"]');
          if (btn instanceof HTMLButtonElement && !btn.disabled) btn.click();
        } else if (form.id === 'folder-preset-form') {
          ev.preventDefault();
          const btn = form.querySelector('[data-action="add-preset"]');
          if (btn instanceof HTMLButtonElement && !btn.disabled) btn.click();
        }
      });
    `,
    extraChangeJs: `
      if (action === 'toggle-security-switch' && target instanceof HTMLInputElement) {
        const key = target.getAttribute('data-key') || '';
        const value = target.checked;
        const fieldEl = target.closest('.toggle-field');
        const titleEl = fieldEl ? fieldEl.querySelector('.toggle-title') : null;
        const syncVisual = (checked) => {
          if (!fieldEl) return;
          if (key === 'secretGuardEnabled' || key === 'requireWriteApproval') {
            fieldEl.classList.toggle('danger-state', !checked);
          } else if (key === 'shellEnabled') {
            fieldEl.classList.toggle('danger-state', checked);
          }
          if (titleEl) {
            if (key === 'secretGuardEnabled') {
              titleEl.textContent = checked ? 'Secret Guard' : 'Secret Guard (OFF — Risk)';
            } else if (key === 'shellEnabled') {
              titleEl.textContent = checked ? 'Shell Execution (ON — High Risk)' : 'Shell Execution';
            }
          }
        };
        void window.lmcpRunConfirmToggle({
          el: target,
          nextVal: value,
          confirm: () => confirmFolderSecurityChange(key, value),
          syncVisual,
          beforePost: () =>
            key === 'readOnly' && typeof window.lmcpSyncReadOnlyCard === 'function'
              ? window.lmcpSyncReadOnlyCard(value)
              : null,
          url: '/api/folder/security',
          payload: { [key]: value },
          successMessage: 'Security settings updated',
          afterSave: () => refreshView(),
        });
        return;
      }
      if (action === 'save-semantic-settings') {
        const modeEl = document.getElementById('folder-embeddings-mode');
        const modelEl = document.getElementById('folder-embedding-model');
        const prevMode =
          modeEl instanceof HTMLSelectElement
            ? modeEl.dataset.prevValue !== undefined
              ? modeEl.dataset.prevValue
              : (() => {
                  const defOpt = Array.from(modeEl.options).find((o) => o.defaultSelected);
                  return defOpt ? defOpt.value : modeEl.value;
                })()
            : 'none';
        const prevModel =
          modelEl instanceof HTMLInputElement
            ? modelEl.dataset.prevValue !== undefined
              ? modelEl.dataset.prevValue
              : modelEl.defaultValue
            : '';
        const embeddingsMode = modeEl && 'value' in modeEl ? String(modeEl.value) : 'none';
        const embeddingModel = modelEl && 'value' in modelEl ? String(modelEl.value).trim() : '';
        void (async () => {
          const prevModeDisabled = modeEl instanceof HTMLSelectElement ? Boolean(modeEl.disabled) : false;
          const prevModelDisabled = modelEl instanceof HTMLInputElement ? Boolean(modelEl.disabled) : false;
          if (modeEl instanceof HTMLSelectElement) modeEl.disabled = true;
          if (modelEl instanceof HTMLInputElement) modelEl.disabled = true;
          try {
            await window.lmcpPostJson('/api/folder/security', {
              semanticSearch: { embeddingsMode, embeddingModel },
            });
            if (modeEl instanceof HTMLSelectElement) modeEl.dataset.prevValue = embeddingsMode;
            if (modelEl instanceof HTMLInputElement) {
              modelEl.dataset.prevValue = embeddingModel;
              modelEl.defaultValue = embeddingModel;
            }
            window.showToast('Search index settings updated.', { type: 'success' });
            await refreshView();
          } catch (err) {
            if (modeEl instanceof HTMLSelectElement) modeEl.value = prevMode;
            if (modelEl instanceof HTMLInputElement) modelEl.value = prevModel;
            window.showToast('Failed to save search settings: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          } finally {
            if (modeEl instanceof HTMLSelectElement) modeEl.disabled = prevModeDisabled;
            if (modelEl instanceof HTMLInputElement) modelEl.disabled = prevModelDisabled;
          }
        })();
        return;
      }
    `,
    extraActionsJs: `
      if (await handlePresetAction(action, btn)) return;
      const disableDuring = btn instanceof HTMLButtonElement && ['pick-folder', 'add-mount', 'remove-mount', 'suggest-presets', 'stop-job'].includes(action || '');
      if (disableDuring) btn.disabled = true;
      try {
        if (action === 'pick-folder') {
          const res = await window.lmcpPostJson('/api/folder/mounts/pick', {});
          const cancelled = Boolean(res && (res.result ? res.result.cancelled : res.cancelled));
          if (cancelled) {
            window.showToast('Folder selection cancelled');
          } else {
            window.showToast('Mounted folder');
            await refreshView();
          }
        } else if (action === 'rebuild-folder-index') {
          if (btn instanceof HTMLButtonElement) btn.disabled = true;
          try {
            window.showToast('Rebuilding search index…');
            await window.lmcpPostJson('/api/folder/index/rebuild', {});
            window.showToast('Search index rebuilt.', { type: 'success' });
            await refreshView();
          } catch (err) {
            window.showToast('Failed to rebuild index: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          } finally {
            if (btn instanceof HTMLButtonElement) btn.disabled = false;
          }
          return;
        }
        if (action === 'add-mount') {
          const pathInput = document.getElementById('manual-mount-path');
          const roInput = document.getElementById('manual-mount-ro');
          const folderPath = pathInput && 'value' in pathInput ? pathInput.value.trim() : '';
          const readOnly = roInput && 'checked' in roInput ? Boolean(roInput.checked) : false;
          if (!folderPath) {
            if (pathInput instanceof HTMLElement) pathInput.focus();
            throw new Error('Enter a folder path');
          }
          await window.lmcpPostJson('/api/folder/mounts/add', { path: folderPath, readOnly });
          if (pathInput instanceof HTMLInputElement) pathInput.value = '';
          window.showToast('Mounted folder');
          await refreshView();
        } else if (action === 'remove-mount') {
          const name = btn.getAttribute('data-name') || '';
          const confirmed = await window.lmcpConfirm({
            title: 'Unmount Folder',
            message: 'Unmount folder "' + name + '" from Local Folder?',
            details: 'AI services will no longer be able to access files in this folder until it is added again.',
            confirmLabel: 'Unmount',
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (!confirmed) return;
          const row = btn.closest('tr');
          if (row) row.hidden = true;
          try {
            await window.lmcpPostJson('/api/folder/mounts/remove', { name });
          } catch (err) {
            if (row) row.hidden = false;
            throw err;
          }
          window.showToast('Unmounted ' + name);
          await refreshView();
        } else if (action === 'toggle-mount-remote') {
          const name = btn.getAttribute('data-name') || '';
          const allowRemoteMcp = btn.getAttribute('data-allow') === 'true';
          const pill = btn.querySelector('.pill');
          const prevAllow = btn.getAttribute('data-allow') || '';
          const prevPressed = btn.getAttribute('aria-pressed') || 'false';
          const prevPillClass = pill ? pill.className : null;
          const prevPillText = pill ? pill.textContent : null;
          btn.setAttribute('data-allow', allowRemoteMcp ? 'false' : 'true');
          btn.setAttribute('aria-pressed', allowRemoteMcp ? 'true' : 'false');
          if (pill) {
            pill.className = allowRemoteMcp ? 'pill ok' : 'pill warn';
            pill.textContent = allowRemoteMcp ? 'Allowed' : 'Local-only';
          }
          await window.lmcpWithButtonLock(btn, async () => {
            try {
              await window.lmcpPostJson('/api/folder/mounts/remote', { name, allowRemoteMcp });
            } catch (err) {
              btn.setAttribute('data-allow', prevAllow);
              btn.setAttribute('aria-pressed', prevPressed);
              if (pill && prevPillClass !== null && prevPillText !== null) {
                pill.className = prevPillClass;
                pill.textContent = prevPillText;
              }
              throw err;
            }
          });
          window.showToast(allowRemoteMcp ? 'Enabled Remote AI for ' + name : 'Set ' + name + ' to Local-only');
          await refreshView();
        } else if (action === 'suggest-presets') {
          const mount = btn.getAttribute('data-mount') || '';
          if (!mount) throw new Error('Mount a folder first');
          const fetchOpts = {};
          if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            fetchOpts.signal = AbortSignal.timeout(10000);
          }
          const res = await fetch('/api/folder/presets/suggest?mount=' + encodeURIComponent(mount), fetchOpts);
          const data = await res.json().catch(() => null);
          if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
          if (!data || typeof data !== 'object') throw new Error('Invalid response from suggest presets endpoint');
          const suggested = Array.isArray(data.result?.suggestions)
            ? data.result.suggestions
            : Array.isArray(data.presets)
              ? data.presets
              : [];
          if (suggested.length === 0) {
            window.showToast('No presets detected in ' + mount);
            return;
          }
          const currentPresets = readCurrentPresets();
          const existingNames = new Set(currentPresets.map((p) => p.name));
          const merged = [...currentPresets, ...suggested.filter((p) => !existingNames.has(p.name))];
          const addedCount = merged.length - currentPresets.length;
          if (addedCount === 0) {
            window.showToast('No new presets detected in ' + mount);
            return;
          }
          await window.lmcpPostJson('/api/folder/presets', { presets: merged });
          window.showToast('Added ' + addedCount + ' suggested preset' + (addedCount === 1 ? '' : 's'));
          await refreshView(['sec-folder-presets']);
        } else if (action === 'stop-job') {
          const jobId = btn.getAttribute('data-job-id') || '';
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
          await refreshView();
        } else if (action === 'view-snapshot-diff') {
          const id = btn.getAttribute('data-snapshot-id') || '';
          const fetchOpts = { credentials: 'same-origin' };
          if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            fetchOpts.signal = AbortSignal.timeout(10000);
          }
          const res = await fetch('/api/folder/snapshots/diff?id=' + encodeURIComponent(id), fetchOpts);
          const data = await res.json().catch(() => null);
          if (!res.ok) throw new Error((data && data.error) || 'Failed to load snapshot diff');
          if (!data || typeof data !== 'object') throw new Error('Invalid snapshot diff response');
          if (typeof window.lmcpOpenApprovalPreview === 'function') {
            window.lmcpOpenApprovalPreview({
              id: 'snapshot-' + id,
              toolName: 'snapshot_diff',
              readOnly: true,
              preview: {
                kind: 'diff',
                title: 'Snapshot Diff — ' + (data.label || id),
                filePath: data.label || id,
                unifiedDiff: data.diff || '',
                html: data.html || '',
                mode: data.mode || 'split',
              },
            });
          }
        }
      } catch (err) {
        window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
      } finally {
        if (disableDuring) btn.disabled = false;
      }
    `,
  })}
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
    advancedMode: Boolean(state.advancedMode ?? state.settings?.dashboardAdvancedMode),
  });
}
