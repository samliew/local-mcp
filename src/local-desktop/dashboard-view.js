// @ts-check
import { renderLocalTimestampAttrs } from '../shared/dashboard-datetime.js';
import { ICONS, renderSwitchHtml } from '../shared/dashboard-icons.js';
import {
  buildServiceNavItems,
  COPY_ICON_SVG,
  escapeHtml,
  REFRESH_ICON_SVG,
  renderDashboardShell,
} from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderEmptyTableRowHtml,
  renderExtraToolsCardHtml,
  renderLogLinesHtml,
  renderLogViewerClientScript,
  renderOpenApiToggleHtml,
  renderToolsetProfileControlHtml,
  renderReopenSetupButton,
  renderScreenshotGalleryClientScript,
  renderScreenshotGallerySectionHtml,
  renderSecurityPostureCardHtml,
  renderServiceClientScript,
  renderServiceStatusCardHtml,
  renderSetupSection,
  renderTaskAgentClientScript,
  renderTaskAgentSectionHtml,
  renderTelemetrySection,
  renderTelemetrySparklineHtml,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import {
  DEFAULT_MESHCENTRAL_SETTINGS,
  mergeMeshCentralSettings,
  resolvePageSetupDismissed,
} from '../shared/settings-store.js';
import { TOOL_LAYMAN_DESCRIPTIONS } from '../shared/tool-descriptions.js';

/**
 * Renders the client-side MeshCentral remote desktop widgets script:
 * Active Remote Sessions live table, Target Device dropdown hydration across `lmcp:view-refreshed`,
 * and remote power / server toggle `change` listeners.
 *
 * @param {{
 *   port: number,
 *   agentEnrolled: boolean,
 *   defaultNodeId: string,
 * }} opts
 * @returns {string}
 */
function renderDesktopWidgetsScript(opts) {
  const initialJson = JSON.stringify({
    port: opts.port,
    agentEnrolled: opts.agentEnrolled,
    defaultNodeId: opts.defaultNodeId,
  }).replace(/</g, '\\u003c');

  return `<script>
    (function () {
      let mcMeta = ${initialJson};
      let lastDevicesSig = '';
      let cachedShares = null;
      let cachedSharesEmptyMessage = 'No active remote desktop share sessions.';

      function esc(v) {
        return typeof window.escapeHtml === 'function'
          ? window.escapeHtml(v)
          : String(v ?? '')
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#39;');
      }

      function syncMcMetaFromDom() {
        const el = document.getElementById('desktop-mc-meta');
        if (!el || !el.textContent) return;
        try {
          const parsed = JSON.parse(el.textContent);
          if (parsed && typeof parsed === 'object') mcMeta = parsed;
        } catch {}
      }

      function renderSharesTable(shares, emptyMessage) {
        const tbody = document.getElementById('mc-shares-tbody');
        const countEl = document.getElementById('mc-shares-count');
        const list = Array.isArray(shares) ? shares : [];
        if (countEl) countEl.textContent = String(list.length);
        if (!tbody) return;
        if (list.length === 0) {
          const msg = emptyMessage || cachedSharesEmptyMessage || 'No active remote desktop share sessions.';
          tbody.innerHTML =
            window.lmcpEmptyTableRow(6, msg);
          return;
        }
        tbody.innerHTML = list
          .map((s) => {
            const shareId = String(s.shareId || '');
            const guest = String(s.name || 'Guest');
            const access = String(s.type || 'Desktop');
            const consent = String(s.consent || 'notify');
            let expiresCellHtml;
            if (s.expiresAt) {
              const fmt =
                typeof window.lmcpFormatLocalDateTime === 'function'
                  ? window.lmcpFormatLocalDateTime(s.expiresAt, { mode: 'datetime', emptyText: '—' })
                  : { text: String(s.expiresAt), full: String(s.expiresAt) };
              expiresCellHtml =
                '<td class="mono nowrap" data-local-ts="' +
                esc(s.expiresAt) +
                '" data-local-ts-mode="datetime" data-tooltip="' +
                esc(fmt.full) +
                '">' +
                esc(fmt.text) +
                '</td>';
            } else {
              const fallback = typeof s.durationMinutes === 'number' ? s.durationMinutes + ' min' : '—';
              expiresCellHtml = '<td class="mono nowrap">' + esc(fallback) + '</td>';
            }
            return (
              '<tr>' +
              '<td>' + esc(guest) + '</td>' +
              '<td class="mono nowrap">' + esc(shareId) + '</td>' +
              '<td>' + esc(access) + '</td>' +
              '<td>' + esc(consent) + '</td>' +
              expiresCellHtml +
              '<td class="nowrap"><button type="button" class="btn danger" data-action="revoke-remote-share" data-share-id="' +
              esc(shareId) +
              '" data-tooltip="Immediately revoke this remote desktop share link (allowed even in Read-Only mode).">Revoke</button></td>' +
              '</tr>'
            );
          })
          .join('');
      }

      let loadingShares = false;
      async function loadRemoteShares() {
        if (loadingShares) return;
        loadingShares = true;
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ac ? setTimeout(() => ac.abort(), 10000) : null;
        try {
          const r = await fetch('/api/desktop/remote/shares', {
            cache: 'no-store',
            ...(ac ? { signal: ac.signal } : {}),
          });
          const data = await r.json().catch(() => null);
          if (!r.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Failed to load remote sessions: ' + ((data && data.error) || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (!data || typeof data !== 'object') return;
          cachedShares = Array.isArray(data.shares) ? data.shares : [];
          const msg =
            data.ok === false && data.error
              ? 'Unable to load active sessions: ' + String(data.error)
              : data.meshcentralState === 'not_installed'
                ? 'Remote Plugin is not installed.'
                : data.meshcentralState && data.meshcentralState !== 'running'
                  ? 'Remote Plugin is not running.'
                  : 'No active remote desktop share sessions.';
          cachedSharesEmptyMessage = msg;
          renderSharesTable(cachedShares, msg);
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Failed to load remote sessions: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (timer) clearTimeout(timer);
          loadingShares = false;
        }
      }

      function renderTargetDeviceSelect(devices) {
        const sel = document.getElementById('set-mc-target-device');
        if (!(sel instanceof HTMLSelectElement)) return;
        const isHydrated = sel.getAttribute('data-hydrated') === '1';
        const selectedVal = isHydrated ? sel.value : (mcMeta.defaultNodeId || sel.value || '');
        const localDevs = (Array.isArray(devices) ? devices : []).filter((d) => d && d.isLocalHost);
        const sig = JSON.stringify([selectedVal, localDevs.map((d) => [d.nodeId, d.name, d.online])]);
        if (sig === lastDevicesSig && isHydrated && sel.children.length > 0) return;
        lastDevicesSig = sig;

        sel.innerHTML = '';
        const autoOpt = document.createElement('option');
        autoOpt.value = '';
        autoOpt.textContent = 'Auto-match this computer (recommended)';
        sel.appendChild(autoOpt);

        let foundSelected = selectedVal === '';
        for (const d of localDevs) {
          const opt = document.createElement('option');
          opt.value = String(d.nodeId || '');
          const label = (d.name || d.host || 'Local Host') + ' (' + (d.online ? 'Online' : 'Offline') + ')';
          opt.textContent = label;
          if (opt.value === selectedVal) foundSelected = true;
          sel.appendChild(opt);
        }
        if (selectedVal && !foundSelected) {
          const staleOpt = document.createElement('option');
          staleOpt.value = selectedVal;
          staleOpt.textContent = selectedVal + ' (saved — not currently online)';
          sel.appendChild(staleOpt);
        }
        sel.value = selectedVal;
        sel.setAttribute('data-hydrated', '1');
      }

      let loadingDevices = false;
      async function loadRemoteDevices() {
        if (loadingDevices) return;
        loadingDevices = true;
        syncMcMetaFromDom();
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ac ? setTimeout(() => ac.abort(), 10000) : null;
        try {
          const r = await fetch('/api/desktop/remote/devices', {
            cache: 'no-store',
            ...(ac ? { signal: ac.signal } : {}),
          });
          const data = await r.json().catch(() => null);
          if (!r.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Failed to load remote devices: ' + ((data && data.error) || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (data && Array.isArray(data.devices)) {
            renderTargetDeviceSelect(data.devices);
          }
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Failed to load remote devices: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (timer) clearTimeout(timer);
          loadingDevices = false;
        }
      }

      async function showAgentGuidanceModal(title, data) {
        const lines = [];
        if (Array.isArray(data.steps) && data.steps.length > 0) {
          lines.push(...data.steps);
        }
        if (data.manualCommand) {
          lines.push('', data.manualCommand);
        }
        const confirmed = await window.lmcpConfirm({
          title,
          message: String(data.error || 'Pre-installation steps are required on this host.'),
          details: lines.join('\\n'),
          confirmLabel: data.manualCommand ? 'Copy Command' : 'OK',
          cancelLabel: 'Close',
        });
        if (confirmed && data.manualCommand && typeof window.lmcpCopyWithToast === 'function') {
          await window.lmcpCopyWithToast(String(data.manualCommand), {
            successMessage: 'Command copied',
            errorMessage: 'Clipboard blocked; copy the command manually from the modal.',
          });
        }
      }

      window.__lmcpDesktop = {
        getMcMeta: () => {
          syncMcMetaFromDom();
          return mcMeta;
        },
        loadRemoteShares,
        loadRemoteDevices,
        showAgentGuidanceModal,
      };

      document.addEventListener('change', async (ev) => {
        const el = ev.target;
        if (!(el instanceof HTMLInputElement) || el.type !== 'checkbox') return;
        if (el.id === 'set-mc-enabled') {
          const field = el.closest('.toggle-field');
          if (field) field.classList.toggle('danger-state', el.checked);
          return;
        }
        if (el.id === 'set-mc-lan-only') {
          const field = el.closest('.toggle-field');
          if (field) field.classList.toggle('danger-state', !el.checked);
          return;
        }
        if (el.id === 'set-mc-allow-power' || el.id === 'set-mc-allow-destructive-power') {
          const isSleepToggle = el.id === 'set-mc-allow-power';
          const enabling = Boolean(el.checked);
          if (enabling) {
            const confirmed = await window.lmcpConfirm({
              title: isSleepToggle ? 'Enable Remote Power Actions (Sleep)?' : 'Enable Remote Reboot / Shutdown?',
              message: isSleepToggle
                ? 'Allow approved AI services to put this computer to sleep?'
                : 'Allow approved AI services to reboot or shut down this computer?',
              details: isSleepToggle
                ? 'Every sleep request still requires your approval in the dashboard before running.'
                : 'Rebooting or shutting down this computer will disconnect active sessions and background services. Your approval is still required before running.',
              confirmLabel: isSleepToggle ? 'Enable Sleep Actions' : 'Enable Reboot / Shutdown',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!confirmed) {
              el.checked = false;
              return;
            }
          }
          const field = el.closest('.toggle-field');
          const destEl = document.getElementById('set-mc-allow-destructive-power');
          const destField = destEl ? destEl.closest('.toggle-field') : null;
          const prevDestChecked = destEl instanceof HTMLInputElement ? destEl.checked : false;
          const prevDestDisabled = destEl instanceof HTMLInputElement ? destEl.disabled : false;
          const mcPatch = isSleepToggle
            ? enabling
              ? { allowPowerActions: true }
              : { allowPowerActions: false, allowDestructivePower: false }
            : { allowDestructivePower: enabling };
          if (field) field.classList.toggle('danger-state', enabling);
          if (isSleepToggle && destEl instanceof HTMLInputElement) {
            destEl.disabled = !enabling;
            destEl.title = enabling ? '' : 'Enable Allow Remote Power Actions (Sleep) first.';
            if (!enabling) {
              destEl.checked = false;
              if (destField) destField.classList.remove('danger-state');
            }
          }
          const rollbackPowerToggles = () => {
            el.checked = !enabling;
            if (field) field.classList.toggle('danger-state', !enabling);
            if (isSleepToggle && destEl instanceof HTMLInputElement) {
              destEl.checked = prevDestChecked;
              destEl.disabled = prevDestDisabled;
              destEl.title = prevDestDisabled ? 'Enable Allow Remote Power Actions (Sleep) first.' : '';
              if (destField) destField.classList.toggle('danger-state', prevDestChecked);
            }
          };
          try {
            await window.lmcpWithButtonLock(el, async () => {
              try {
                await window.lmcpPostJson('/api/desktop/settings', { meshcentral: mcPatch });
                if (typeof window.showToast === 'function') {
                  window.showToast(
                    isSleepToggle
                      ? enabling
                        ? 'Remote power actions (sleep) enabled'
                        : 'Remote power actions disabled'
                      : enabling
                        ? 'Remote reboot / shutdown enabled'
                        : 'Remote reboot / shutdown disabled',
                    { type: 'success' }
                  );
                }
                window.dispatchEvent(new CustomEvent('lmcp:request-refresh'));
              } catch (err) {
                rollbackPowerToggles();
                if (typeof window.showToast === 'function') {
                  window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
                }
              }
            });
          } finally {
            const sleepEl = document.getElementById('set-mc-allow-power');
            if (!isSleepToggle && sleepEl instanceof HTMLInputElement && !sleepEl.checked) el.disabled = true;
          }
        }
      });

      window.addEventListener('lmcp:view-refreshed', () => {
        lastDevicesSig = '';
        syncMcMetaFromDom();
        void loadRemoteDevices();
        if (Array.isArray(cachedShares)) {
          renderSharesTable(cachedShares, cachedSharesEmptyMessage);
        } else {
          void loadRemoteShares();
        }
      });

      function applyMcStatusPills(snap) {
        if (!snap || typeof snap !== 'object') return;
        const statusPill = document.getElementById('mc-status-pill');
        if (statusPill) {
          const st = snap.installed === false ? 'not_installed' : String(snap.state || 'stopped');
          const cls =
            st === 'running'
              ? 'ok'
              : st === 'crashed'
                ? 'err'
                : st === 'starting' || st === 'restarting' || st === 'not_installed'
                  ? 'warn'
                  : '';
          statusPill.className = 'pill' + (cls ? ' ' + cls : '');
          statusPill.textContent = 'Remote Plugin: ' + st.toUpperCase().replace(/_/g, ' ');
        }
        const agentPill = document.getElementById('mc-agent-pill');
        if (agentPill && ('agentOnline' in snap || 'agentEnrolled' in snap)) {
          const enrolled = snap.installed !== false && Boolean(snap.agentEnrolled);
          const online = snap.installed !== false && Boolean(snap.agentOnline);
          const aCls = online ? 'ok' : enrolled ? 'warn' : '';
          agentPill.className = 'pill' + (aCls ? ' ' + aCls : '');
          agentPill.textContent = online
            ? 'Remote Agent: Online'
            : enrolled
              ? 'Remote Agent: Offline'
              : 'Remote Agent: Not Installed';
        }
      }

      function refreshRemoteStatusSections() {
        if (typeof window.lmcpRefreshSections === 'function') {
          void window.lmcpRefreshSections(['sec-overview', 'sec-desktop-meshcentral']);
        }
      }

      window.addEventListener('lmcp:meshcentral-status', (ev) => {
        const detail = ev instanceof CustomEvent ? ev.detail : null;
        applyMcStatusPills(detail);
        lastDevicesSig = '';
        refreshRemoteStatusSections();
        void loadRemoteDevices();
        void loadRemoteShares();
      });

      window.addEventListener('lmcp:service-repaired', (ev) => {
        const detail = ev instanceof CustomEvent ? ev.detail : null;
        if (detail && detail.serviceId !== 'desktop') return;
        lastDevicesSig = '';
        refreshRemoteStatusSections();
        void loadRemoteDevices();
        void loadRemoteShares();
        void window.lmcpLogViewers?.mc?.load?.();
      });

      window.addEventListener('lmcp:remote-shares-changed', () => {
        void loadRemoteShares();
      });

      window.addEventListener('lmcp:remote-devices-changed', () => {
        lastDevicesSig = '';
        refreshRemoteStatusSections();
        void loadRemoteDevices();
      });

      window.addEventListener('lmcp:reconnected', () => {
        lastDevicesSig = '';
        void loadRemoteDevices();
        void loadRemoteShares();
      });

      void loadRemoteDevices();
      void loadRemoteShares();
    })();
  </script>`;
}

/**
 * Renders the `Local Desktop` dashboard view (`/desktop`).
 *
 * @param {{
 *   services: import('../shared/service-plugin.js').ServiceHealthStatus[],
 *   readOnly: boolean,
 *   globalReadOnly?: boolean,
 *   advancedMode?: boolean,
 *   allowScreenCapture: boolean,
 *   enableOpenApi?: boolean,
 *   allowClipboardWrite: boolean,
 *   allowDesktopInput?: boolean,
 *   hudOverlayEnabled?: boolean,
 *   hudStatus?: { supported: boolean, enabled: boolean, active: boolean, escaped: boolean, error?: string | null },
 *   cornerFailsafeEnabled?: boolean,
 *   escapeKillSwitchEnabled?: boolean,
 *   blockAltF4?: boolean,
 *   maxInputActionsPerMinute?: number,
 *   coDrivePauseOnHuman?: boolean,
 *   coDriveResumeIdleSecs?: number,
 *   coDriveMaxPauseSecs?: number,
 *   allowWaylandInput?: boolean,
 *   allowElevated?: boolean,
 *   elevatedHelper?: { active?: boolean, method?: string, taskInstalled?: boolean, taskAllowElevatedTerminal?: boolean },
 *   isSameMachine?: boolean,
 *   isWindows?: boolean,
 *   inputBackend?: string,
 *   maxImageWidth: number,
 *   imageQuality: number,
 *   disabledTools?: string[],
 *   availableTools?: Array<string | { name: string }>,
 *   registeredTools?: Array<{ name: string, category?: string, readOnlyAllowed?: boolean }>,
 *   extraTools?: Array<{ name: string, title?: string, category?: string, active?: boolean, injected?: boolean, reason?: string }>,
 *   audit?: Array<Record<string, unknown>>,
 *   settings?: {
 *     dashboardSetupDismissed?: boolean,
 *     dashboardAdvancedMode?: boolean,
 *     dashboardSetupDismissedPages?: Record<string, boolean>,
 *     dashboardSetupSteps?: Record<string, 'done' | 'pending' | 'skipped'>,
 *     dashboardCollapsedSections?: Record<string, boolean>,
 *   },
 *   telemetry?: {
 *     totalRequests?: number,
 *     clipboardReads?: number,
 *     inputActions?: number,
 *     clipboardWrites?: number,
 *     screenshotsCaptured?: number,
 *     remoteSessionsCreated?: number,
 *     remoteToastsSent?: number,
 *     sampleCount?: number,
 *     p50Ms?: number,
 *     p95Ms?: number,
 *     topTools?: Array<{ tool: string, count: number }>,
 *   },
 *   urls?: { localMcp?: string, publicMcp?: string | null, publicSse?: string | null, openApiUrl?: string | null },
 *   proxy?: { paused?: boolean },
 *   screenshots?: import('../local-browser/mcp-transform.js').ScreenshotMetadata[],
 *   meshcentral?: import('./meshcentral-manager.js').MeshCentralSnapshot | null,
 *   meshcentralSettings?: Partial<import('../shared/settings-store.js').MeshCentralSettings> | null,
 *   meshcentralCert?: import('../../scripts/setup-meshcentral.mjs').MeshCentralWebCertInfo | null,
 *   meshcentralLogs?: Array<{ timestamp: string, stream: string, text: string }>,
 *   taskAgent?: import('../shared/settings-store.js').TaskAgentSettings,
 *   agent?: import('../shared/llm-providers.js').ProviderProbeSummary | null,
 * }} state
 * @returns {string}
 */
export function renderDesktopDashboardView(state) {
  const navItems = buildServiceNavItems(state.services, Boolean(state.proxy?.paused));

  const collapsed = state.settings?.dashboardCollapsedSections;
  const setupDismissed = resolvePageSetupDismissed(state.settings, 'desktop');
  const setupSteps = state.settings?.dashboardSetupSteps;
  const deskSvc = state.services.find((s) => s.id === 'desktop');
  const deskEnabled = deskSvc ? deskSvc.enabled !== false : true;
  const isPaused = Boolean(state.proxy?.paused);
  const deskStatusText = isPaused
    ? 'STOPPED'
    : !deskEnabled
      ? 'DISABLED'
      : deskSvc
        ? deskSvc.state.toUpperCase()
        : 'RUNNING';
  const effectiveRo = Boolean(state.readOnly || state.globalReadOnly);
  const allRegistered = state.registeredTools ?? [];
  const standardTools = allRegistered.filter((t) => !t.name.startsWith('remote_desktop_'));
  const remoteDesktopTools = allRegistered.filter((t) => t.name.startsWith('remote_desktop_'));
  const availableCount = (state.availableTools ?? allRegistered).length;
  const tel = state.telemetry ?? {};

  const mcSettings = mergeMeshCentralSettings(state.meshcentralSettings ?? {}, DEFAULT_MESHCENTRAL_SETTINGS);
  const mc = state.meshcentral ?? null;
  const mcCert = state.meshcentralCert ?? null;
  const mcInstalled = mc ? mc.installed !== false : true;
  const mcState = !mcSettings.enabled ? 'disabled' : !mcInstalled ? 'not_installed' : (mc?.state ?? 'stopped');
  const canManageMeshAgent = state.isSameMachine !== false;
  const mcStatusText = mcState.toUpperCase().replace(/_/g, ' ');
  const mcStatusPillClass =
    mcState === 'running'
      ? 'ok'
      : mcState === 'crashed'
        ? 'err'
        : mcState === 'starting' || mcState === 'restarting' || mcState === 'not_installed'
          ? 'warn'
          : '';
  const mcPort = mc?.port ?? mcSettings.port;
  const mcAgentEnrolled = mcInstalled && Boolean(mc?.agentEnrolled);
  const mcAgentOnline = mcInstalled && Boolean(mc?.agentOnline);
  const mcAgentLabel = mcAgentOnline
    ? 'Remote Agent: Online'
    : mcAgentEnrolled
      ? 'Remote Agent: Offline'
      : 'Remote Agent: Not Installed';
  const mcAgentPillClass = mcAgentOnline ? 'ok' : mcAgentEnrolled ? 'warn' : '';
  const mcRunning = mcState === 'running';
  const mcTransitional = mcState === 'starting' || mcState === 'restarting';
  const mcHasIssue = Boolean(
    deskEnabled &&
    mcState !== 'not_installed' &&
    !mcTransitional &&
    (mc?.lastError || mcState === 'crashed' || (mcSettings.enabled && (mcState !== 'running' || !mcAgentOnline)))
  );
  const deskHasIssue = Boolean(
    (deskEnabled && ((deskSvc && deskSvc.state !== 'running') || deskSvc?.lastError)) || mcHasIssue
  );
  const launchDisabled = effectiveRo || !mcRunning || !mcAgentOnline;
  const launchTooltip = effectiveRo
    ? 'Disabled while Read-Only mode is active.'
    : mcState === 'not_installed'
      ? 'Remote Plugin is not installed (run npm install).'
      : !mcRunning
        ? 'Remote Plugin is not running.'
        : !mcAgentOnline
          ? 'Remote Agent is not installed or online.'
          : 'Open a Remote Desktop session in a new browser window.';

  const mcCertValidTo = renderLocalTimestampAttrs(mcCert?.validTo, { mode: 'date', emptyText: '' });
  const mcTlsPillHtml = mcCert?.isTailscale
    ? `<span class="pill ok" id="mc-tls-pill" data-tooltip="Trusted Tailscale HTTPS certificate active for remote desktop connections.">TLS: Tailscale</span>`
    : mcCert?.trusted
      ? `<span class="pill ok" id="mc-tls-pill" data-tooltip="Browser-trusted TLS certificate configured for MeshCentral.">TLS: Trusted</span>`
      : mcCert?.exists
        ? `<span class="pill" id="mc-tls-pill" data-tooltip="Self-signed certificate in use; browsers may show a trust warning.">TLS: Self-Signed</span>`
        : '';
  const mcTlsNoteHtml = mcCert?.isTailscale
    ? `Trusted Tailscale HTTPS certificate active for <span class="mono">${escapeHtml(mcCert.commonName || 'ts.net')}</span>${mcCertValidTo.raw ? ` (valid until <span class="mono"${mcCertValidTo.attrs ? ` ${mcCertValidTo.attrs}` : ''}>${escapeHtml(mcCertValidTo.text)}</span>)` : ''}. ${
        mcSettings.externalHost.trim().toLowerCase() === (mcCert.commonName || '').toLowerCase()
          ? 'Connections use this address with no browser certificate warnings.'
          : `Set <strong>External / LAN Host</strong> to <span class="mono">${escapeHtml(mcCert.commonName || '')}</span> to connect with no browser certificate warnings.`
      } Renewed automatically during setup and Remote Agent reinstall.`
    : `Serves the browser viewer over local HTTPS on port <span class="mono">${mcPort}</span>. Accept the one-time browser security warning on your local network, or enable Tailscale HTTPS for a trusted certificate.`;

  const isWin = state.isWindows !== undefined ? Boolean(state.isWindows) : process.platform === 'win32';
  const desktopBlockedReasons = /** @type {Record<string, string>} */ ({});
  if (!state.allowScreenCapture) {
    for (const n of [
      'screen_capture',
      'screen_displays',
      'screen_ocr',
      'desktop_analyze_screen',
      'desktop_watch_screen',
      'desktop_run_task',
    ]) {
      desktopBlockedReasons[n] = 'Blocked because Allow Screen Capture is OFF.';
    }
  }
  if (!state.allowClipboardWrite) {
    desktopBlockedReasons.clipboard_write = 'Blocked because Allow Clipboard Write is OFF.';
  }
  if (!state.allowDesktopInput) {
    for (const n of ['desktop_mouse', 'desktop_keyboard', 'desktop_input_batch', 'desktop_run_task']) {
      desktopBlockedReasons[n] = desktopBlockedReasons[n]
        ? 'Blocked because Allow Screen Capture and Allow Desktop Input are OFF.'
        : 'Blocked because Allow Desktop Input is OFF.';
    }
  }
  const remoteBlockedReasons = /** @type {Record<string, string>} */ ({});
  if (!mcSettings.allowPowerActions) {
    remoteBlockedReasons.remote_desktop_power = 'Blocked because Allow Remote Power Actions (Sleep) is OFF.';
  }

  const mcMetaJson = JSON.stringify({
    port: mcPort,
    agentEnrolled: mcAgentEnrolled,
    defaultNodeId: mcSettings.defaultNodeId,
  }).replace(/</g, '\\u003c');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'desktop',
      subtitle:
        'Configure screen capture and clipboard safety, tune image quality, set up Remote Agent, and connect your AI services.',
      setupDismissed,
      setupSteps,
      steps: [
        {
          id: 'desktop-security',
          title: '1. Review Capture & Read-Only Safety',
          descriptionHtml:
            'Check <strong>Allow Screen Capture</strong> and <strong>Read-Only Mode</strong> (blocks clipboard writes) in Security Settings.',
          href: '#sec-desktop-security',
          linkLabel: 'Security Settings',
          linkTooltip: 'Jump to Security Settings.',
          autoDone: false,
        },
        {
          id: 'desktop-profile',
          title: '2. Tune Screenshot Quality & Task Agent',
          descriptionHtml:
            'Adjust <strong>Max Screenshot Width</strong> and <strong>JPEG Quality</strong>, and optionally configure <strong>Task Agent</strong> vision fallback.',
          links: [
            {
              href: '#sec-desktop-security',
              label: 'Capture Settings',
              tooltip: 'Jump to Security & Capture Settings.',
            },
            { href: '#sec-desktop-agent', label: 'Task Agent', tooltip: 'Jump to Desktop Task Agent.' },
          ],
          autoDone: false,
        },
        {
          id: 'desktop-connect',
          title: '3. Connect AI Services',
          descriptionHtml:
            'Copy the shared <span class="mono">/mcp</span> link from <strong>Connection</strong> on Shared into your AI services.',
          href: '/#sec-shared-connector',
          linkLabel: 'Connection',
          linkTooltip: 'Open Connection links and setup snippets on Shared.',
          autoDone: (tel.totalRequests ?? 0) > 0,
        },
        {
          id: 'desktop-meshagent',
          title: '4. Install Remote Agent',
          descriptionHtml:
            'Install the <strong>Remote Agent</strong> on this computer to enable one-click browser Remote Desktop access.',
          href: '#sec-desktop-meshcentral',
          linkLabel: 'Remote Plugin',
          linkTooltip: 'Jump to Remote Plugin section.',
          extraActionsHtml: canManageMeshAgent
            ? `<button type="button" class="btn" data-action="install-meshagent"${mcState === 'not_installed' ? ' disabled title="Install the Remote Plugin package first (npm install)."' : ' data-tooltip="Download and install the Remote Agent on this computer (requires admin permission)."'}>Install Agent</button>`
            : '',
          autoDone: mcAgentOnline,
        },
      ],
    })}

    <div id="sec-overview" class="card section">
      <details class="sec-details" data-section-id="sec-desktop-overview"${sectionOpenAttr(collapsed, 'sec-desktop-overview')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Overview</span>
        </summary>
        <div class="sec-body">
          <div class="grid mb-0">
            ${renderSecurityPostureCardHtml({
              readOnly: effectiveRo,
              serviceReadOnly: Boolean(state.readOnly),
              globalReadOnly: Boolean(state.globalReadOnly),
              detailText: (() => {
                const rawBackend = String(state.inputBackend || '').toLowerCase();
                const backendLabel =
                  rawBackend.includes('sendinput') || rawBackend.includes('win')
                    ? 'Windows native input'
                    : rawBackend.includes('coregraphics') ||
                        rawBackend.includes('cgevent') ||
                        rawBackend.includes('macos')
                      ? 'macOS CoreGraphics'
                      : rawBackend.includes('wayland') || rawBackend.includes('ydotool')
                        ? 'Linux Wayland'
                        : rawBackend.includes('x11') || rawBackend.includes('xdotool')
                          ? 'Linux X11'
                          : state.inputBackend || '';
                return `Capture: ${state.allowScreenCapture ? 'ON' : 'OFF'} • Input: ${state.allowDesktopInput ? 'ON' : 'OFF'}${backendLabel ? ` (${backendLabel})` : ''}${state.allowElevated && state.elevatedHelper?.method && state.elevatedHelper.method !== 'none' ? ` • ${state.elevatedHelper.method === 'scheduled-task' || state.elevatedHelper.method === 'runas' ? 'Admin mode enabled on-demand' : 'Admin mode active'}` : ''} • Tools: ${availableCount}`;
              })(),
              toggleTooltip: 'Toggle Read-Only mode for Local Desktop (blocks clipboard writes and input).',
              extraHtml: isWin
                ? `<button type="button" class="btn${state.allowElevated ? ' warn' : ''}" data-action="toggle-elevated" data-service="desktop" data-enabled="${state.allowElevated ? 'false' : 'true'}" data-label-prefix="Elevated Access"${effectiveRo ? ' disabled title="Blocked while Read-Only Mode is ON."' : state.isSameMachine === false ? ' title="Loopback only: open this dashboard on localhost to toggle Elevated Access."' : ' data-tooltip="Toggle Elevated (Administrator) Access for desktop input on UAC/Admin windows."'}>Elevated Access: ${state.allowElevated ? 'ON' : 'OFF'}</button>`
                : '',
            })}
            ${renderServiceStatusCardHtml({
              serviceId: 'desktop',
              serviceLabel: 'Local Desktop',
              statusLabel: deskStatusText,
              statusClass:
                deskStatusText === 'RUNNING' ? 'status-ok' : deskStatusText === 'DISABLED' ? '' : 'status-err',
              running: deskStatusText === 'RUNNING',
              enabled: deskEnabled,
              hasIssue: deskHasIssue,
              repairLabel: 'Repair',
              reloadTooltip: 'Reload Local Desktop handler without restarting the daemon.',
              restartTooltip: 'Fully stop and restart the Local Desktop service.',
              repairTooltip: 'Run diagnostics and auto-repair for Local Desktop and Remote Plugin.',
            })}
            <div class="card overview-card${mcStatusPillClass ? ` status-${mcStatusPillClass}` : ''}">
              <h2>Remote Plugin</h2>
              <div class="metric">${escapeHtml(mcStatusText)}</div>
              <div class="meta">${mcState === 'not_installed' ? 'Remote Plugin not installed' : `Port ${mcPort} • ${escapeHtml(mcAgentLabel)}`}</div>
              <div class="controls">
                <button type="button" class="btn" data-action="launch-remote-desktop" aria-label="Open Desktop"${launchDisabled ? ' disabled' : ''} data-tooltip="${escapeHtml(launchTooltip)}">${ICONS.externalLink}<span class="btn-label-hide-sm">Open Desktop</span></button>
                <button type="button" class="btn${mcHasIssue ? ' warn' : ''}" data-action="self-repair-service" data-service="desktop" aria-label="Repair Remote Plugin" data-tooltip="Diagnose and repair Remote Plugin, port conflicts, certificates, and Remote Agent.">${ICONS.wrench}<span class="btn-label-hide-sm">Repair</span></button>
              </div>
            </div>
            ${renderExtraToolsCardHtml(state.extraTools)}
          </div>
        </div>
      </details>
    </div>

    ${renderTelemetrySection({
      sectionId: 'sec-desktop-telemetry',
      collapsedMap: collapsed,
      totalRequests: tel.totalRequests ?? 0,
      sampleCount: tel.sampleCount ?? 0,
      p50Ms: tel.p50Ms ?? 0,
      p95Ms: tel.p95Ms ?? 0,
      metrics: [
        { label: 'Clipboard Reads', value: tel.clipboardReads ?? 0 },
        { label: 'Input Actions', value: tel.inputActions ?? 0 },
        { label: 'Clipboard Writes', value: tel.clipboardWrites ?? 0 },
        { label: 'Screenshots', value: tel.screenshotsCaptured ?? 0 },
        { label: 'Remote Sessions', value: tel.remoteSessionsCreated ?? 0 },
      ],
      topTools: tel.topTools,
    })}
    ${renderTelemetrySparklineHtml({
      id: 'desktop-action-latency',
      title: 'Action Latency',
      unit: ' ms',
      values: (Array.isArray(state.audit) ? state.audit : [])
        .map((a) => Number(/** @type {any} */ (a)?.durationMs))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .slice(-30),
    })}

    ${renderScreenshotGallerySectionHtml({
      serviceId: 'desktop',
      sectionId: 'sec-desktop-screenshots',
      emptyText:
        'No screenshots captured yet. When an AI calls screen_capture, desktop_analyze_screen, or desktop_watch_screen, optimized previews appear here.',
      collapsedMap: collapsed,
      screenshots: state.screenshots ?? [],
    })}

    <div id="sec-desktop-security" class="card section">
      <details class="sec-details" data-section-id="sec-desktop-security"${sectionOpenAttr(collapsed, 'sec-desktop-security')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Security Settings</span>
        </summary>
        <div class="sec-body">
          <div class="row">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-readonly">
                    <span class="toggle-title">Read-Only Mode</span>
                    ${renderSwitchHtml({ id: 'set-desk-readonly', attrs: `data-autosave-key="readOnly" ${effectiveRo ? 'checked' : ''} ${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only."' : ''}` })}
                  </label>
                  <div class="field-desc">Blocks writing to the system clipboard.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-screen">
                    <span class="toggle-title">Allow Screen Capture</span>
                    ${renderSwitchHtml({ id: 'set-desk-screen', attrs: `data-autosave-key="allowScreenCapture" ${state.allowScreenCapture ? 'checked' : ''}` })}
                  </label>
                  <div class="field-desc">Lets AI services take screenshots and read text from your screen.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-clip-write">
                    <span class="toggle-title">Allow Clipboard Write</span>
                    ${renderSwitchHtml({ id: 'set-desk-clip-write', attrs: `data-autosave-key="allowClipboardWrite" ${state.allowClipboardWrite ? 'checked' : ''} ${effectiveRo ? ' disabled title="Blocked while Read-Only Mode is ON."' : ''}` })}
                  </label>
                  <div class="field-desc">Lets AI services update your system clipboard.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-input">
                    <span class="toggle-title">Allow Desktop Input</span>
                    ${renderSwitchHtml({ id: 'set-desk-input', attrs: `data-autosave-key="allowDesktopInput" ${state.allowDesktopInput ? 'checked' : ''} ${effectiveRo ? ' disabled title="Blocked while Read-Only Mode is ON."' : ''}` })}
                  </label>
                  <div class="field-desc">Enables native mouse, keyboard, and batched input tools${state.inputBackend ? ` via ${escapeHtml(state.inputBackend)}` : ''}.</div>
                </div>
              </div>
            </div>
          </div>
          <div class="grid-2col mt-10">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-hud">
                    <span class="toggle-title">Live HUD Overlay${!isWin ? ' <span class="lock-hint">Windows only</span>' : ''}</span>
                    ${renderSwitchHtml({ id: 'set-desk-hud', attrs: `data-autosave-key="hudOverlayEnabled" ${state.hudOverlayEnabled !== false ? 'checked' : ''} ${!isWin ? ' disabled title="Windows only: click-through overlay is only supported on Windows."' : ''}` })}
                  </label>
                  <div class="field-desc">Shows a click-through blue border &amp; "PRESS ESC TO STOP" banner during desktop automation on Windows.${!isWin ? ' Not supported on this platform.' : ''}</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-esc">
                    <span class="toggle-title">ESC Kill-Switch</span>
                    ${renderSwitchHtml({ id: 'set-desk-esc', attrs: `data-autosave-key="escapeKillSwitchEnabled" ${state.escapeKillSwitchEnabled !== false ? 'checked' : ''}` })}
                  </label>
                  <div class="field-desc">Halts automation immediately when Escape is pressed (Windows, macOS, and Linux X11).</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-corner">
                    <span class="toggle-title">Top-Left (0, 0) Failsafe</span>
                    ${renderSwitchHtml({ id: 'set-desk-corner', attrs: `data-autosave-key="cornerFailsafeEnabled" ${state.cornerFailsafeEnabled !== false ? 'checked' : ''}` })}
                  </label>
                  <div class="field-desc">Aborts mouse injection if the cursor sits in the top-left corner.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-altf4">
                    <span class="toggle-title">Block Alt+F4 Hotkey</span>
                    ${renderSwitchHtml({ id: 'set-desk-altf4', attrs: `data-autosave-key="blockAltF4" ${state.blockAltF4 ? 'checked' : ''}` })}
                  </label>
                  <div class="field-desc">Blocks Alt+F4 in addition to Win+L and Ctrl+Alt+Del.</div>
                </div>
              </div>
            </div>
          </div>
          <div class="row mt-10">
            <div class="field">
              <label for="set-desk-width">Max Screenshot Width (px)</label>
              <input id="set-desk-width" type="number" min="320" max="3840" data-autosave-key="maxImageWidth" value="${state.maxImageWidth}" />
              <div class="field-desc">Resizes captured screenshots to this maximum width (320–3840).</div>
            </div>
            <div class="field">
              <label for="set-desk-quality">JPEG Quality (20–100)</label>
              <input id="set-desk-quality" type="number" min="20" max="100" data-autosave-key="imageQuality" value="${state.imageQuality}" />
              <div class="field-desc">Compression quality for JPEG screenshots (20–100).</div>
            </div>
            <div class="field">
              <label for="set-desk-rpm">Max Input Actions / Min</label>
              <input id="set-desk-rpm" type="number" min="10" max="1000" data-autosave-key="maxInputActionsPerMinute" value="${state.maxInputActionsPerMinute ?? 300}" />
              <div class="field-desc">Rolling 60-second safety rate limit for desktop input (10–1000).</div>
            </div>
          </div>
          ${
            state.advancedMode
              ? `<div class="grid-2col mt-10" data-advanced-subpanel="desktop-codrive">
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-codrive-pause">
                    <span class="toggle-title">Co-Driving Pause on Human Input</span>
                    ${renderSwitchHtml({ id: 'set-desk-codrive-pause', attrs: `data-autosave-key="coDrivePauseOnHuman" ${state.coDrivePauseOnHuman !== false ? 'checked' : ''}` })}
                  </label>
                  <div class="field-desc">Pauses automation (Amber HUD) on physical pointer movement and resumes after idle instead of hard-aborting.</div>
                </div>
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-allow-wayland">
                    <span class="toggle-title">Allow Linux Wayland Input (Opt-In)</span>
                    ${renderSwitchHtml({ id: 'set-desk-allow-wayland', attrs: `data-autosave-key="allowWaylandInput" ${state.allowWaylandInput === true ? 'checked' : ''}` })}
                  </label>
                  <div class="field-desc">Enable ydotool / wtype input injection on Linux Wayland sessions (requires /dev/uinput and ydotoold).</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="row">
                <div class="field">
                  <label for="set-desk-codrive-idle">Resume Idle (s)</label>
                  <input id="set-desk-codrive-idle" type="number" min="3" max="60" data-autosave-key="coDriveResumeIdleSecs" value="${state.coDriveResumeIdleSecs ?? 15}" />
                  <div class="field-desc">Seconds of human inactivity before resuming (3–60).</div>
                </div>
                <div class="field">
                  <label for="set-desk-codrive-max">Max Pause (s)</label>
                  <input id="set-desk-codrive-max" type="number" min="15" max="300" data-autosave-key="coDriveMaxPauseSecs" value="${state.coDriveMaxPauseSecs ?? 60}" />
                  <div class="field-desc">Max human pause before yielding to chat (15–300).</div>
                </div>
              </div>
            </div>
          </div>`
              : ''
          }
          ${renderOpenApiToggleHtml({
            serviceId: 'desktop',
            enableOpenApi: Boolean(state.enableOpenApi),
            openApiUrl: state.urls?.openApiUrl ?? null,
            useAutosaveKey: true,
          })}
          ${renderToolsetProfileControlHtml({ serviceId: 'desktop', currentProfile: /** @type {any} */ (state).toolsetProfile || /** @type {any} */ (state.settings)?.services?.desktop?.toolsetProfile, disabled: effectiveRo })}
          ${renderToolTogglesHtml(
            standardTools,
            state.disabledTools ?? [],
            effectiveRo,
            Object.keys(desktopBlockedReasons),
            [
              { key: 'read', label: 'Read' },
              { key: 'write', label: 'Write' },
            ],
            {
              globalReadOnly: Boolean(state.globalReadOnly),
              blockedReasons: desktopBlockedReasons,
              descriptions: TOOL_LAYMAN_DESCRIPTIONS,
            }
          )}
        </div>
      </details>
    </div>

    <div id="sec-desktop-meshcentral" class="card section">
      <details class="sec-details" data-section-id="sec-desktop-meshcentral"${sectionOpenAttr(collapsed, 'sec-desktop-meshcentral')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Remote Plugin</span>
        </summary>
        <div class="sec-body">
          <div class="svc-status-bar">
            <div class="svc-status-badges">
              <span class="pill ${mcStatusPillClass}" id="mc-status-pill" data-tooltip="Local MeshCentral remote desktop plugin server status.">Remote Plugin: ${escapeHtml(mcStatusText)}</span>
              <span class="pill ${mcAgentPillClass}" id="mc-agent-pill" data-tooltip="Status of the host desktop agent connected to MeshCentral.">${escapeHtml(mcAgentLabel)}</span>
              ${mcTlsPillHtml}
              <span class="meta mono">HTTPS :${mcPort}${mcSettings.lanOnly ? ' (LAN)' : ''}</span>
            </div>
            ${
              canManageMeshAgent
                ? `<div class="controls mt-0">
              ${
                mcAgentEnrolled
                  ? `<button type="button" class="btn" data-action="install-meshagent" data-reinstall="true" data-tooltip="Reinstall the Remote Agent on this computer.">Reinstall</button>
                     <button type="button" class="btn danger" data-action="uninstall-meshagent" data-tooltip="Uninstall the Remote Agent from this computer.">Uninstall</button>`
                  : `<button type="button" class="btn" data-action="install-meshagent"${mcState === 'not_installed' ? ' disabled title="Install the Remote Plugin package first (npm install)."' : ' data-tooltip="Download and install the Remote Agent on this computer (requires admin permission)."'}>Install Agent</button>`
              }
            </div>`
                : ''
            }
          </div>

          ${
            mc?.lastError && mcState !== 'not_installed'
              ? `<div class="svc-note svc-note-error" role="alert"><strong>Last Plugin Error:</strong> ${escapeHtml(mc.lastError)}</div>`
              : mcState === 'not_installed'
                ? `<div class="svc-note"><strong>Remote Plugin Not Installed:</strong> Run <span class="mono">npm install</span> to install the Remote Plugin package, then restart Local MCP.</div>`
                : ''
          }

          <div class="svc-note">
            ${mcTlsNoteHtml}
          </div>

          <div class="svc-action-bar">
            <button type="button" class="btn" data-action="launch-remote-desktop" aria-label="Open Desktop"${launchDisabled ? ' disabled' : ''} data-tooltip="${escapeHtml(launchTooltip)}">${ICONS.externalLink}<span class="btn-label-hide-sm">Open Desktop</span></button>
            <button type="button" class="btn danger" data-action="revoke-all-remote-shares" aria-label="Revoke All"${!mcRunning ? ` disabled data-tooltip="${mcState === 'not_installed' ? 'Remote Plugin is not installed.' : 'Remote Plugin is not running.'}"` : ' data-tooltip="Immediately revoke all active remote desktop share links (allowed even in Read-Only mode)."'}>${ICONS.square}<span class="btn-label-hide-sm">Revoke All</span></button>
            <button type="button" class="btn" data-action="restart-meshcentral" aria-label="Restart Remote Plugin"${!mcSettings.enabled || mcState === 'not_installed' ? ` disabled data-tooltip="${mcState === 'not_installed' ? 'Remote Plugin is not installed.' : 'Enable Remote Plugin first.'}"` : ' data-tooltip="Restart the Remote Plugin background process (revokes active shares first)."'}>${ICONS.refreshCcw}<span class="btn-label-hide-sm">Restart</span></button>
            <button type="button" class="btn${mcHasIssue ? ' warn' : ''}" data-action="self-repair-service" data-service="desktop" aria-label="Repair Remote Plugin" data-tooltip="Diagnose and repair Remote Plugin, port conflicts, certificates, and Remote Agent.">${ICONS.wrench}<span class="btn-label-hide-sm">Repair</span></button>
          </div>

          <div id="mc-shares-panel" class="subpanel">
            <div class="svc-subpanel-header">
              <div class="svc-subpanel-title-wrap">
                <div class="subpanel-title">Active Remote Sessions</div>
                <span class="pill" id="mc-shares-count">0</span>
              </div>
              <button type="button" class="btn" aria-label="Refresh active remote sessions" data-action="refresh-remote-shares"${!mcRunning ? ` disabled data-tooltip="${mcState === 'not_installed' ? 'Remote Plugin is not installed.' : 'Remote Plugin is not running.'}"` : ' data-tooltip="Refresh active remote desktop share links for this computer."'}>${REFRESH_ICON_SVG}<span class="btn-label-hide-sm">Refresh</span></button>
            </div>
            <div class="field-desc">Active guest sharing links on this computer (share URLs are never shown). You can revoke sessions even in Read-Only mode.</div>
            <div class="table-wrap svc-table" tabindex="0" role="region" aria-label="Active Remote Sessions">
              <table aria-label="Active Remote Sessions">
                <thead>
                  <tr>
                    <th scope="col" class="col-md">Guest</th>
                    <th scope="col" class="nowrap">Share ID</th>
                    <th scope="col" class="col-md">Access</th>
                    <th scope="col" class="col-sm">Approval</th>
                    <th scope="col" class="col-md">Expires</th>
                    <th scope="col" class="nowrap">Actions</th>
                  </tr>
                </thead>
                <tbody id="mc-shares-tbody" data-idiomorph-ignore="true">
                  ${renderEmptyTableRowHtml(
                    6,
                    mcRunning
                      ? 'Loading active sessions…'
                      : mcState === 'not_installed'
                        ? 'Remote Plugin is not installed.'
                        : 'Remote Plugin is not running.'
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div class="subpanel">
            <div class="subpanel-title">Session Defaults</div>
            <div class="field-desc">Changes apply to new sessions immediately.</div>
            <div class="row mt-10">
              <div class="field">
                <label for="set-mc-duration">Default Session Duration (minutes)</label>
                <input id="set-mc-duration" type="number" min="5" max="480" data-autosave-key="meshcentral.defaultDurationMinutes" value="${mcSettings.defaultDurationMinutes}" />
                <div class="field-desc">How long guest share links stay active before expiring (5–480 minutes, default 60).</div>
              </div>
              <div class="field">
                <label for="set-mc-consent">Connection Approval</label>
                <select id="set-mc-consent" data-autosave-key="meshcentral.consentMode">
                  <option value="notify"${mcSettings.consentMode === 'notify' ? ' selected' : ''}>Notify (desktop banner)</option>
                  <option value="prompt"${mcSettings.consentMode === 'prompt' ? ' selected' : ''}>Prompt (ask before connecting)</option>
                  <option value="none" disabled>None (silent — disabled)</option>
                </select>
                <div class="field-desc">Silent connections without notice are permanently disabled.</div>
              </div>
              <div class="field">
                <label for="set-mc-target-device">Target Device</label>
                <select id="set-mc-target-device" data-autosave-key="meshcentral.defaultNodeId">
                  <option value=""${!mcSettings.defaultNodeId ? ' selected' : ''}>Auto-match this computer (recommended)</option>
                  ${mcSettings.defaultNodeId ? `<option value="${escapeHtml(mcSettings.defaultNodeId)}" selected>${escapeHtml(mcSettings.defaultNodeId)}</option>` : ''}
                </select>
                <div class="field-desc">Pinned to this computer's online Remote Agent.</div>
              </div>
            </div>
            <div class="row mt-10">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-mc-interactive">
                      <span class="toggle-title">Interactive Control</span>
                      ${renderSwitchHtml({ id: 'set-mc-interactive', attrs: `data-autosave-key="meshcentral.interactiveControl" ${mcSettings.interactiveControl ? 'checked' : ''}` })}
                    </label>
                    <div class="field-desc">Allows mouse and keyboard control by default (turn OFF for view-only sessions).</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-mc-files">
                      <span class="toggle-title">Enable File Sharing</span>
                      ${renderSwitchHtml({ id: 'set-mc-files', attrs: `data-autosave-key="meshcentral.allowFileSharing" ${mcSettings.allowFileSharing ? 'checked' : ''}` })}
                    </label>
                    <div class="field-desc">Allows file transfers alongside remote desktop. Terminal access is always disabled for guest shares.</div>
                  </div>
                </div>
              </div>
            </div>
            <div class="row mt-10">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field${mcSettings.allowPowerActions ? ' danger-state' : ''}">
                    <label class="toggle-row" for="set-mc-allow-power">
                      <span class="toggle-title">Allow Remote Power Actions (Sleep)</span>
                      ${renderSwitchHtml({ id: 'set-mc-allow-power', attrs: `data-no-autosave="true" ${mcSettings.allowPowerActions ? 'checked' : ''}` })}
                    </label>
                    <div class="field-desc">Lets AI services request putting this computer to sleep. Requires your approval before running.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field${mcSettings.allowPowerActions && mcSettings.allowDestructivePower ? ' danger-state' : ''}">
                    <label class="toggle-row" for="set-mc-allow-destructive-power">
                      <span class="toggle-title">Allow Reboot / Shutdown</span>
                      ${renderSwitchHtml({ id: 'set-mc-allow-destructive-power', attrs: `data-no-autosave="true" ${mcSettings.allowPowerActions && mcSettings.allowDestructivePower ? 'checked' : ''} ${!mcSettings.allowPowerActions ? ' disabled title="Enable Allow Remote Power Actions (Sleep) first."' : ''}` })}
                    </label>
                    <div class="field-desc">Lets AI services request restarting or shutting down this computer. Requires your approval before running.</div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="subpanel">
            <div class="subpanel-title">Plugin Settings</div>
            <div class="field-desc">Applied when you click <strong>Save &amp; Restart</strong>.</div>
            <div class="row mt-10">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field${mcSettings.enabled ? ' danger-state' : ''}">
                    <label class="toggle-row" for="set-mc-enabled">
                      <span class="toggle-title">Enable Remote Plugin</span>
                      ${renderSwitchHtml({ id: 'set-mc-enabled', attrs: `data-no-autosave="true" data-mc-server-field="enabled" ${mcSettings.enabled ? 'checked' : ''}` })}
                    </label>
                    <div class="field-desc">Starts the Remote Plugin in the background when Local MCP starts.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field${mcSettings.lanOnly ? '' : ' danger-state'}">
                    <label class="toggle-row" for="set-mc-lan-only">
                      <span class="toggle-title">LAN-Only Mode</span>
                      ${renderSwitchHtml({ id: 'set-mc-lan-only', attrs: `data-no-autosave="true" data-mc-server-field="lanOnly" ${mcSettings.lanOnly ? 'checked' : ''}` })}
                    </label>
                    <div class="field-desc">Keeps the Remote Plugin on your local network only.</div>
                  </div>
                </div>
              </div>
            </div>
            <div class="row mt-10">
              <div class="field">
                <label for="set-mc-port">HTTPS Port (1024–65535)</label>
                <input id="set-mc-port" type="number" min="1024" max="65535" data-no-autosave="true" data-mc-server-field="port" value="${mcSettings.port}" />
                <div class="field-desc">Default 4430. Changing the port requires reinstalling the Remote Agent.</div>
              </div>
              <div class="field">
                <label for="set-mc-external-host">External / LAN Host (Optional)</label>
                <input id="set-mc-external-host" type="text" data-no-autosave="true" data-mc-server-field="externalHost" placeholder="e.g. 192.168.1.50 or host.tailnet.ts.net" value="${escapeHtml(mcSettings.externalHost)}" />
                <div class="field-desc">Optional local network IP or Tailscale hostname.</div>
              </div>
            </div>
            <div class="controls mt-10">
              <button type="button" class="btn primary" data-action="save-meshcentral-server" data-tooltip="Save Remote Plugin settings and restart.">Save &amp; Restart</button>
            </div>
          </div>

          <div id="mc-logs-panel" class="subpanel">
            <div class="svc-subpanel-header">
              <div class="svc-subpanel-title-wrap">
                <div class="subpanel-title">Plugin Logs</div>
                <span class="pill" id="mc-logs-count">${Array.isArray(state.meshcentralLogs) ? state.meshcentralLogs.length : 0}</span>
              </div>
              <div class="controls mt-0">
                <select id="mc-logs-stream" class="w-auto" aria-label="Filter plugin log stream" data-no-autosave="true">
                  <option value="all">All streams</option>
                  <option value="stdout">stdout</option>
                  <option value="stderr">stderr</option>
                  <option value="system">system</option>
                </select>
                <button type="button" class="btn" aria-label="Refresh plugin logs" data-action="refresh-mc-logs" data-tooltip="Reload recent Remote Plugin logs.">${REFRESH_ICON_SVG}<span class="btn-label-hide-sm">Refresh</span></button>
                <button type="button" class="btn btn-icon" aria-label="Copy plugin logs" data-action="copy-mc-logs" data-tooltip="Copy visible plugin log lines to clipboard.">${COPY_ICON_SVG}</button>
              </div>
            </div>
            <div class="field-desc">Recent plugin output and lifecycle events. Login keys, tokens, and share links are hidden automatically.</div>
            <div id="mc-logs-box" class="svc-log-viewer mono" role="log" aria-live="off" data-idiomorph-ignore="true">${renderLogLinesHtml(state.meshcentralLogs ?? [], 'No Remote Plugin log entries yet.')}</div>
          </div>

          ${
            remoteDesktopTools.length > 0
              ? renderToolTogglesHtml(
                  remoteDesktopTools,
                  state.disabledTools ?? [],
                  effectiveRo,
                  Object.keys(remoteBlockedReasons),
                  [
                    { key: 'read', label: 'Read' },
                    { key: 'write', label: 'Write' },
                  ],
                  {
                    globalReadOnly: Boolean(state.globalReadOnly),
                    blockedReasons: remoteBlockedReasons,
                    descriptions: TOOL_LAYMAN_DESCRIPTIONS,
                  }
                )
              : ''
          }
          <script type="application/json" id="desktop-mc-meta">${mcMetaJson}</script>
        </div>
      </details>
    </div>

    ${renderTaskAgentSectionHtml({
      serviceId: 'desktop',
      sectionId: 'sec-desktop-agent',
      enabledLabel: 'Enable Desktop Task Agent Tools',
      enabledDesc:
        'Enables desktop_analyze_screen, desktop_watch_screen, desktop_run_task, clipboard_transform, remote_desktop_guided_handoff, and remote_desktop_diagnose when an AI provider is ready.',
      showVisionToggle: true,
      taskAgent: state.taskAgent,
      agentProbe: state.agent,
      collapsed,
    })}

    ${renderAuditSection({
      serviceId: 'desktop',
      sectionId: 'sec-desktop-audit',
      collapsedMap: collapsed,
      auditEntries: state.audit ?? [],
    })}
  `;

  const scriptHtml = renderServiceClientScript({
    serviceId: 'desktop',
    serviceLabel: 'Local Desktop',
    snippetServerName: 'local-desktop',
    settingsEndpoint: '/api/desktop/settings',
    disabledTools: state.disabledTools ?? [],
    auditEntries: state.audit ?? [],
    refreshSectionIds: [
      'sec-setup',
      'sec-overview',
      'sec-desktop-telemetry',
      'sec-desktop-screenshots',
      'sec-desktop-security',
      'sec-desktop-meshcentral',
      'sec-desktop-agent',
      'sec-desktop-audit',
    ],
    extraActionsJs: `
      if (action === 'launch-remote-desktop') {
        if (btn instanceof HTMLButtonElement && btn.disabled) return;
        const win = window.open('about:blank', '_blank');
        if (win) {
          try {
            win.opener = null;
          } catch {}
        }
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const data = await window.lmcpPostJson('/api/desktop/remote/launch', {});
          if (!data.url) {
            if (win && !win.closed) win.close();
            if (typeof window.showToast === 'function') {
              window.showToast('Error: ' + (data.error || 'No launch URL returned'), { type: 'error' });
            }
            return;
          }
          let launchUrl = null;
          try {
            const parsed = new URL(String(data.url));
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
              launchUrl = parsed.href;
            }
          } catch {}
          if (!launchUrl) {
            if (win && !win.closed) win.close();
            if (typeof window.showToast === 'function') {
              window.showToast('Error: Invalid remote desktop launch URL scheme', { type: 'error' });
            }
            return;
          }
          if (win && !win.closed) {
            win.location.href = launchUrl;
          } else {
            window.open(launchUrl, '_blank', 'noopener,noreferrer');
          }
          if (typeof window.showToast === 'function') {
            window.showToast('Remote Desktop session opened in a new window', { type: 'success' });
          }
          await refreshView();
          await window.__lmcpDesktop?.loadRemoteShares();
          await window.lmcpLogViewers?.mc?.load();
        } catch (err) {
          if (win && !win.closed) win.close();
          if (typeof window.showToast === 'function') {
            window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'install-meshagent' || action === 'uninstall-meshagent') {
        const isInstall = action === 'install-meshagent';
        const isReinstall = isInstall && btn.getAttribute('data-reinstall') === 'true';
        if (isReinstall) {
          const confirmed = await window.lmcpConfirm({
            title: 'Reinstall Remote Agent',
            message: 'Reinstall the Remote Agent on this computer?',
            details: 'This downloads the current Remote Agent installer and replaces the existing background service.',
            confirmLabel: 'Reinstall',
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (!confirmed) return;
        } else if (!isInstall) {
          const confirmed = await window.lmcpConfirm({
            title: 'Uninstall Remote Agent',
            message: 'Uninstall the Remote Agent from this computer?',
            details: 'Remote desktop access to this computer will stop working until Remote Agent is reinstalled.',
            confirmLabel: 'Uninstall',
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (!confirmed) return;
        }
        const endpoint = isInstall ? '/api/desktop/remote/install-agent' : '/api/desktop/remote/uninstall-agent';
        const modalTitle = isInstall ? 'Install Remote Agent' : 'Uninstall Remote Agent';
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          let data = {};
          let httpOk = true;
          let httpStatus = 200;
          try {
            data = await window.lmcpPostJson(endpoint, {});
          } catch (postErr) {
            httpOk = false;
            httpStatus = postErr.status || 0;
            data = postErr.data || { error: postErr.message };
          }
          if (!httpOk || !data.ok) {
            if (
              data.reason === 'loopback_required' ||
              data.reason === 'prerequisites_missing' ||
              data.reason === 'manual_elevation_required' ||
              data.manualCommand
            ) {
              await window.__lmcpDesktop?.showAgentGuidanceModal(modalTitle, data);
            } else if (typeof window.showToast === 'function') {
              window.showToast('Error: ' + (data.error || ('HTTP ' + httpStatus)), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            const certNote =
              isInstall && data.tlsCert && data.tlsCert.provisioned && data.tlsCert.dnsName
                ? ' (Tailscale TLS cert active for ' + String(data.tlsCert.dnsName) + ')'
                : '';
            window.showToast(
              isInstall
                ? (data.agentOnline
                    ? 'Remote Agent installed and online'
                    : 'Remote Agent installed (waiting for connection)') + certNote
                : 'Remote Agent uninstalled',
              { type: 'success' }
            );
          }
          if (isInstall) {
            await window.lmcpPostJson('/api/settings', {
              dashboardSetupSteps: { 'desktop-meshagent': 'done' },
            }).catch(() => {});
          }
          await refreshView();
          await window.__lmcpDesktop?.loadRemoteDevices();
          await window.__lmcpDesktop?.loadRemoteShares();
          await window.lmcpLogViewers?.mc?.load();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'refresh-remote-shares') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.__lmcpDesktop?.loadRemoteShares();
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'revoke-remote-share') {
        const shareId = btn.getAttribute('data-share-id') || '';
        if (!shareId) return;
        const confirmed = await window.lmcpConfirm({
          title: 'Revoke Remote Session',
          message: 'Immediately revoke remote desktop share "' + shareId + '"?',
          details: 'Any guest connected through this share link will lose access immediately.',
          confirmLabel: 'Revoke Session',
          cancelLabel: 'Cancel',
          danger: true,
        });
        if (!confirmed) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const data = await window.lmcpPostJson('/api/desktop/remote/revoke', { shareId });
          if (!data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Error: ' + (data.error || 'Revoke failed'), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            window.showToast('Revoked remote desktop session ' + shareId, { type: 'success' });
          }
          await window.__lmcpDesktop?.loadRemoteShares();
          await refreshView();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'refresh-mc-logs') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          await window.lmcpLogViewers?.mc?.load();
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'copy-mc-logs') {
        await window.lmcpLogViewers?.mc?.copy();
        return;
      }

      if (action === 'revoke-all-remote-shares') {
        const confirmed = await window.lmcpConfirm({
          title: 'Revoke All Active Sessions',
          message: 'Immediately revoke all active remote desktop share links?',
          details: 'Connected remote desktop guests will lose access and existing share URLs will stop working.',
          confirmLabel: 'Revoke All',
          cancelLabel: 'Cancel',
          danger: true,
        });
        if (!confirmed) return;
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const data = await window.lmcpPostJson('/api/desktop/remote/revoke-all', {});
          if (!data.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Error: ' + (data.error || 'Revoke all failed'), { type: 'error' });
            }
            return;
          }
          if (typeof window.showToast === 'function') {
            window.showToast('Revoked ' + (data.revoked || 0) + ' active remote desktop session(s)', {
              type: 'success',
            });
          }
          await window.__lmcpDesktop?.loadRemoteShares();
          await refreshView();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'restart-meshcentral') {
        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const data = await window.lmcpPostJson('/api/desktop/remote/restart', {});
          if (typeof window.showToast === 'function') {
            const st = data.status && typeof data.status.state === 'string' ? data.status.state : '';
            window.showToast(
              st === 'stopped' ? 'Remote Plugin is disabled (stopped)' : 'Remote Plugin restarted',
              { type: st === 'stopped' ? 'info' : 'success' }
            );
          }
          await refreshView();
          await window.__lmcpDesktop?.loadRemoteDevices();
          await window.__lmcpDesktop?.loadRemoteShares();
          await window.lmcpLogViewers?.mc?.load();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
        return;
      }

      if (action === 'save-meshcentral-server') {
        const mcMeta = window.__lmcpDesktop?.getMcMeta() || { port: 4430, agentEnrolled: false };
        const sec = document.getElementById('sec-desktop-meshcentral');
        if (!sec) return;
        const patch = {};
        let invalidPort = false;
        sec.querySelectorAll('[data-mc-server-field]').forEach((inp) => {
          const field = inp.getAttribute('data-mc-server-field');
          if (!field) return;
          if (inp instanceof HTMLInputElement && inp.type === 'checkbox') {
            patch[field] = Boolean(inp.checked);
          } else if (inp instanceof HTMLInputElement && inp.type === 'number') {
            const raw = inp.value.trim();
            const n = raw === '' ? NaN : Number(raw);
            if (field === 'port') {
              if (!Number.isInteger(n) || n < 1024 || n > 65535) {
                invalidPort = true;
              } else {
                patch[field] = n;
              }
            } else if (Number.isFinite(n)) {
              patch[field] = Math.round(n);
            }
          } else if (inp instanceof HTMLInputElement || inp instanceof HTMLSelectElement) {
            patch[field] = inp.value;
          }
        });

        if (invalidPort) {
          if (typeof window.showToast === 'function') {
            window.showToast('HTTPS port must be a whole number between 1024 and 65535.', { type: 'error' });
          }
          const portInp = document.getElementById('set-mc-port');
          if (portInp instanceof HTMLInputElement) portInp.focus();
          return;
        }

        if (typeof patch.port === 'number' && patch.port !== mcMeta.port && mcMeta.agentEnrolled) {
          const ok = await window.lmcpConfirm({
            title: 'Change Remote Plugin HTTPS Port?',
            message:
              'Remote Agent is currently connected on port ' +
              mcMeta.port +
              '. Changing the port to ' +
              patch.port +
              ' will disconnect it.',
            details: 'After Remote Plugin restarts on port ' + patch.port + ', click "Reinstall" to reconnect Remote Agent.',
            confirmLabel: 'Save & Restart',
            cancelLabel: 'Cancel',
            danger: true,
          });
          if (!ok) return;
        }

        if (btn instanceof HTMLButtonElement) btn.disabled = true;
        try {
          const data = await window.lmcpPostJson('/api/desktop/settings', { meshcentral: patch, restartMeshCentral: true });
          if (typeof window.showToast === 'function') {
            const warning = data.result && typeof data.result.warning === 'string' ? data.result.warning : '';
            if (warning) {
              window.showToast('Saved, but Remote Plugin restart failed: ' + warning, { type: 'error' });
            } else if (patch.enabled === false) {
              window.showToast('Remote Plugin settings saved and stopped', { type: 'success' });
            } else {
              window.showToast('Remote Plugin settings saved and restarted', { type: 'success' });
            }
          }
          await refreshView();
          await window.__lmcpDesktop?.loadRemoteDevices();
          await window.__lmcpDesktop?.loadRemoteShares();
          await window.lmcpLogViewers?.mc?.load();
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        } finally {
          if (btn instanceof HTMLButtonElement) btn.disabled = false;
        }
      }
    `,
  });

  return renderDashboardShell({
    title: 'Local Desktop',
    activeId: 'desktop',
    navItems,
    topbarActionsHtml: renderReopenSetupButton(setupDismissed, 'desktop'),
    paused: Boolean(state.proxy?.paused),
    advancedMode: Boolean(state.advancedMode ?? state.settings?.dashboardAdvancedMode),
    bodyHtml,
    scriptHtml:
      scriptHtml +
      renderDesktopWidgetsScript({
        port: mcPort,
        agentEnrolled: mcAgentEnrolled,
        defaultNodeId: mcSettings.defaultNodeId,
      }) +
      renderLogViewerClientScript({
        id: 'mc',
        boxId: 'mc-logs-box',
        countId: 'mc-logs-count',
        streamSelectId: 'mc-logs-stream',
        logsEndpoint: '/api/desktop/remote/logs?limit=100',
        emptyMessage: 'No Remote Plugin log entries yet.',
        errorLabel: 'plugin logs',
        noLogsMessage: 'No plugin logs to copy',
        initialLogs: state.meshcentralLogs ?? [],
      }) +
      renderTaskAgentClientScript({
        serviceId: 'desktop',
        sectionId: 'sec-desktop-agent',
        taskAgent: state.taskAgent,
        agentProbe: state.agent,
      }) +
      renderScreenshotGalleryClientScript({
        serviceId: 'desktop',
        screenshots: state.screenshots ?? [],
      }),
  });
}
