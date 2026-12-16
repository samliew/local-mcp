// @ts-check
import {
  buildServiceNavItems,
  COPY_ICON_SVG,
  escapeHtml,
  REFRESH_ICON_SVG,
  renderDashboardShell,
} from '../shared/dashboard-shell.js';
import {
  renderAuditSection,
  renderOpenApiToggleHtml,
  renderReopenSetupButton,
  renderScreenshotGalleryClientScript,
  renderScreenshotGallerySectionHtml,
  renderServiceClientScript,
  renderSetupSection,
  renderTaskAgentClientScript,
  renderTaskAgentSectionHtml,
  renderTelemetrySection,
  renderToolTogglesHtml,
  sectionOpenAttr,
} from '../shared/service-dashboard-helpers.js';
import {
  DEFAULT_MESHCENTRAL_SETTINGS,
  mergeMeshCentralSettings,
  resolvePageSetupDismissed,
} from '../shared/settings-store.js';

/**
 * Formats a MeshCentral log entry timestamp (`HH:MM:SS`) safely for SSR.
 *
 * @param {string | undefined} iso
 * @returns {string}
 */
function formatLogTime(iso) {
  const s = String(iso ?? '');
  const tIdx = s.indexOf('T');
  return tIdx !== -1 && s.length >= tIdx + 9 ? s.slice(tIdx + 1, tIdx + 9) : s.slice(0, 8);
}

/**
 * Renders SSR HTML lines for redacted MeshCentral process logs.
 *
 * @param {Array<{ timestamp?: string, stream?: string, text?: string }>} logs
 * @returns {string}
 */
function renderMeshCentralLogLinesHtml(logs) {
  if (!Array.isArray(logs) || logs.length === 0) {
    return '<div class="mc-log-empty">No MeshCentral log entries captured yet.</div>';
  }
  return logs
    .map((entry) => {
      const stream = entry.stream === 'stderr' ? 'stderr' : entry.stream === 'system' ? 'system' : 'stdout';
      const badge = stream === 'stderr' ? 'ERR' : stream === 'system' ? 'SYS' : 'OUT';
      return `<div class="mc-log-line"><span class="mc-log-ts nowrap">${escapeHtml(formatLogTime(entry.timestamp))}</span><span class="mc-log-stream stream-${stream}">${badge}</span><span>${escapeHtml(String(entry.text ?? ''))}</span></div>`;
    })
    .join('\n');
}

/**
 * Renders the client-side MeshCentral remote desktop controller script:
 * popup-safe Launch button, loopback-checked Install/Uninstall MeshAgent with modal fallback,
 * Active Remote Sessions live table with per-session revoke, redacted MeshCentral log viewer,
 * Revoke All kill switch, Restart MeshCentral, explicit-save Server Settings with port-change
 * confirmation modal, and live Target Device dropdown hydration across `lmcp:view-refreshed`.
 *
 * @param {{
 *   port: number,
 *   agentEnrolled: boolean,
 *   defaultNodeId: string,
 *   initialLogs?: Array<{ timestamp: string, stream: string, text: string }>,
 * }} opts
 * @returns {string}
 */
function renderMeshCentralClientScript(opts) {
  const initialJson = JSON.stringify({
    port: opts.port,
    agentEnrolled: opts.agentEnrolled,
    defaultNodeId: opts.defaultNodeId,
  }).replace(/</g, '\\u003c');
  const initialLogsJson = JSON.stringify(Array.isArray(opts.initialLogs) ? opts.initialLogs : []).replace(
    /</g,
    '\\u003c'
  );

  return `<script>
    (function () {
      let mcMeta = ${initialJson};
      let lastDevicesSig = '';
      let cachedShares = null;
      let cachedLogs = ${initialLogsJson};
      let selectedLogStream = 'all';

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
          tbody.innerHTML =
            '<tr><td colspan="6" class="muted">' +
            esc(emptyMessage || 'No active remote desktop share sessions.') +
            '</td></tr>';
          return;
        }
        tbody.innerHTML = list
          .map((s) => {
            const shareId = String(s.shareId || '');
            const guest = String(s.name || 'Guest');
            const access = String(s.type || 'Desktop');
            const consent = String(s.consent || 'notify');
            const expires = s.expiresAt
              ? String(s.expiresAt)
              : typeof s.durationMinutes === 'number'
                ? s.durationMinutes + ' min'
                : '—';
            return (
              '<tr>' +
              '<td>' + esc(guest) + '</td>' +
              '<td class="mono nowrap">' + esc(shareId) + '</td>' +
              '<td>' + esc(access) + '</td>' +
              '<td>' + esc(consent) + '</td>' +
              '<td class="mono nowrap">' + esc(expires) + '</td>' +
              '<td class="nowrap"><button type="button" class="btn danger" data-action="revoke-remote-share" data-share-id="' +
              esc(shareId) +
              '" data-tooltip="Immediately revoke this remote desktop share link (allowed even in Read-Only mode).">Revoke</button></td>' +
              '</tr>'
            );
          })
          .join('');
      }

      async function loadRemoteShares() {
        try {
          const r = await fetch('/api/desktop/remote/shares', { cache: 'no-store' });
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
                ? 'MeshCentral is not installed.'
                : data.meshcentralState && data.meshcentralState !== 'running'
                  ? 'MeshCentral is not running.'
                  : 'No active remote desktop share sessions.';
          renderSharesTable(cachedShares, msg);
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Failed to load remote sessions: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
          }
        }
      }

      function formatLogTs(iso) {
        const s = String(iso || '');
        const tIdx = s.indexOf('T');
        return tIdx !== -1 && s.length >= tIdx + 9 ? s.slice(tIdx + 1, tIdx + 9) : s.slice(0, 8);
      }

      function getFilteredLogs() {
        const list = Array.isArray(cachedLogs) ? cachedLogs : [];
        if (selectedLogStream === 'all') return list;
        return list.filter((e) => e && e.stream === selectedLogStream);
      }

      function renderMeshCentralLogs() {
        const box = document.getElementById('mc-logs-box');
        const countEl = document.getElementById('mc-logs-count');
        const sel = document.getElementById('mc-logs-stream');
        if (sel instanceof HTMLSelectElement && sel.value !== selectedLogStream) {
          sel.value = selectedLogStream;
        }
        const filtered = getFilteredLogs();
        if (countEl) countEl.textContent = String(filtered.length);
        if (!box) return;
        const wasAtBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
        if (filtered.length === 0) {
          box.innerHTML =
            '<div class="mc-log-empty">' +
            (selectedLogStream === 'all'
              ? 'No MeshCentral log entries captured yet.'
              : 'No ' + esc(selectedLogStream) + ' log entries captured yet.') +
            '</div>';
          return;
        }
        box.innerHTML = filtered
          .map((e) => {
            const stream = e.stream === 'stderr' ? 'stderr' : e.stream === 'system' ? 'system' : 'stdout';
            const badge = stream === 'stderr' ? 'ERR' : stream === 'system' ? 'SYS' : 'OUT';
            return (
              '<div class="mc-log-line">' +
              '<span class="mc-log-ts nowrap">' + esc(formatLogTs(e.timestamp)) + '</span>' +
              '<span class="mc-log-stream stream-' + stream + '">' + badge + '</span>' +
              '<span>' + esc(String(e.text || '')) + '</span>' +
              '</div>'
            );
          })
          .join('');
        if (wasAtBottom) {
          box.scrollTop = box.scrollHeight;
        }
      }

      async function loadMeshCentralLogs() {
        try {
          const r = await fetch('/api/desktop/remote/logs?limit=100', { cache: 'no-store' });
          const data = await r.json().catch(() => null);
          if (!r.ok) {
            if (typeof window.showToast === 'function') {
              window.showToast('Failed to load MeshCentral logs: ' + ((data && data.error) || ('HTTP ' + r.status)), { type: 'error' });
            }
            return;
          }
          if (data && Array.isArray(data.logs)) {
            cachedLogs = data.logs;
            renderMeshCentralLogs();
          }
        } catch (err) {
          if (typeof window.showToast === 'function') {
            window.showToast('Failed to load MeshCentral logs: ' + (err instanceof Error ? err.message : String(err)), { type: 'error' });
          }
        }
      }

      function renderTargetDeviceSelect(devices) {
        const sel = document.getElementById('set-mc-target-device');
        if (!(sel instanceof HTMLSelectElement)) return;
        const isHydrated = sel.getAttribute('data-hydrated') === '1';
        const selectedVal = isHydrated ? sel.value : (mcMeta.defaultNodeId || sel.value || '');
        const localDevs = (Array.isArray(devices) ? devices : []).filter((d) => d && d.isLocalHost);
        const sig = JSON.stringify([selectedVal, localDevs.map((d) => [d.nodeId, d.name, d.online])]);
        if (sig === lastDevicesSig && isHydrated) return;
        lastDevicesSig = sig;

        sel.innerHTML = '';
        const autoOpt = document.createElement('option');
        autoOpt.value = '';
        autoOpt.textContent = 'Auto-match this host (recommended)';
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

      async function loadRemoteDevices() {
        syncMcMetaFromDom();
        try {
          const r = await fetch('/api/desktop/remote/devices', { cache: 'no-store' });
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
            successMessage: 'Copied manual command to clipboard',
            errorMessage: 'Clipboard blocked; copy the command manually from the modal.',
          });
        }
      }

      async function triggerRefresh() {
        window.dispatchEvent(new CustomEvent('lmcp:request-refresh'));
      }

      document.addEventListener('click', async (ev) => {
        const btn = ev.target instanceof Element ? ev.target.closest('[data-action]') : null;
        if (!btn) return;
        const action = btn.getAttribute('data-action');

        if (action === 'launch-remote-desktop') {
          if (btn instanceof HTMLButtonElement && btn.disabled) return;
          // Open blank window synchronously inside click handler to prevent browser popup blocking
          const win = window.open('about:blank', '_blank');
          if (win) {
            try {
              win.opener = null;
            } catch {}
          }
          if (btn instanceof HTMLButtonElement) btn.disabled = true;
          try {
            const r = await fetch('/api/desktop/remote/launch', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok || !data.url) {
              if (win && !win.closed) win.close();
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
              }
              return;
            }
            if (win && !win.closed) {
              win.location.href = String(data.url);
            } else {
              window.open(String(data.url), '_blank', 'noopener,noreferrer');
            }
            if (typeof window.showToast === 'function') {
              window.showToast('Remote Desktop session opened in a new window', { type: 'success' });
            }
            await triggerRefresh();
            await loadRemoteShares();
            await loadMeshCentralLogs();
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
              title: 'Reinstall Local MeshAgent',
              message: 'Reinstall the local MeshAgent service on this computer?',
              details: 'This downloads the current MeshAgent installer and overwrites/restarts the existing service.',
              confirmLabel: 'Reinstall MeshAgent',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!confirmed) return;
          } else if (!isInstall) {
            const confirmed = await window.lmcpConfirm({
              title: 'Uninstall Local MeshAgent',
              message: 'Uninstall the local MeshAgent service from this computer?',
              details: 'Remote desktop access to this host will stop working until MeshAgent is reinstalled.',
              confirmLabel: 'Uninstall MeshAgent',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!confirmed) return;
          }
          const endpoint = isInstall ? '/api/desktop/remote/install-agent' : '/api/desktop/remote/uninstall-agent';
          const modalTitle = isInstall ? 'Install Local MeshAgent' : 'Uninstall Local MeshAgent';
          if (btn instanceof HTMLButtonElement) btn.disabled = true;
          try {
            const r = await fetch(endpoint, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok || !data.ok) {
              if (
                data.reason === 'loopback_required' ||
                data.reason === 'prerequisites_missing' ||
                data.reason === 'manual_elevation_required' ||
                data.manualCommand
              ) {
                await showAgentGuidanceModal(modalTitle, data);
              } else if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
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
                      ? 'Local MeshAgent installed and online'
                      : 'MeshAgent installed (waiting for agent connection)') + certNote
                  : 'Local MeshAgent uninstalled',
                { type: 'success' }
              );
            }
            if (isInstall) {
              await fetch('/api/settings', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ dashboardSetupSteps: { 'desktop-meshagent': 'done' } }),
              }).catch(() => {});
              location.reload();
              return;
            }
            await triggerRefresh();
            await loadRemoteDevices();
            await loadRemoteShares();
            await loadMeshCentralLogs();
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
            await loadRemoteShares();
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
            const r = await fetch('/api/desktop/remote/revoke', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ shareId }),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok || !data.ok) {
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
              }
              return;
            }
            if (typeof window.showToast === 'function') {
              window.showToast('Revoked remote desktop session ' + shareId, { type: 'success' });
            }
            await loadRemoteShares();
            await triggerRefresh();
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
            await loadMeshCentralLogs();
          } finally {
            if (btn instanceof HTMLButtonElement) btn.disabled = false;
          }
          return;
        }

        if (action === 'copy-mc-logs') {
          const lines = getFilteredLogs().map(
            (e) => (e.timestamp || '') + ' [' + String(e.stream || 'stdout').toUpperCase() + '] ' + (e.text || '')
          );
          if (lines.length === 0) {
            if (typeof window.showToast === 'function') window.showToast('No MeshCentral logs to copy');
            return;
          }
          if (typeof window.lmcpCopyWithToast === 'function') {
            await window.lmcpCopyWithToast(lines.join('\\n'), {
              successMessage: 'Copied ' + lines.length + ' redacted log line(s)',
              errorMessage: 'Clipboard blocked; select and copy logs directly.',
            });
          }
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
            const r = await fetch('/api/desktop/remote/revoke-all', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok || !data.ok) {
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
              }
              return;
            }
            if (typeof window.showToast === 'function') {
              window.showToast('Revoked ' + (data.revoked || 0) + ' active remote desktop session(s)', {
                type: 'success',
              });
            }
            await loadRemoteShares();
            await triggerRefresh();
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
            const r = await fetch('/api/desktop/remote/restart', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) {
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
              }
              return;
            }
            if (typeof window.showToast === 'function') {
              const st = data.status && typeof data.status.state === 'string' ? data.status.state : '';
              window.showToast(
                st === 'stopped' ? 'MeshCentral is disabled (stopped)' : 'MeshCentral restarted',
                { type: st === 'stopped' ? 'info' : 'success' }
              );
            }
            await triggerRefresh();
            await loadRemoteDevices();
            await loadRemoteShares();
            await loadMeshCentralLogs();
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
          syncMcMetaFromDom();
          const sec = document.getElementById('sec-desktop-meshcentral');
          if (!sec) return;
          const patch = {};
          sec.querySelectorAll('[data-mc-server-field]').forEach((inp) => {
            const field = inp.getAttribute('data-mc-server-field');
            if (!field) return;
            if (inp instanceof HTMLInputElement && inp.type === 'checkbox') {
              patch[field] = Boolean(inp.checked);
            } else if (inp instanceof HTMLInputElement && inp.type === 'number') {
              const n = Number(inp.value);
              if (Number.isFinite(n)) patch[field] = Math.round(n);
            } else if (inp instanceof HTMLInputElement || inp instanceof HTMLSelectElement) {
              patch[field] = inp.value;
            }
          });

          if (typeof patch.port === 'number' && patch.port !== mcMeta.port && mcMeta.agentEnrolled) {
            const ok = await window.lmcpConfirm({
              title: 'Change MeshCentral HTTPS Port?',
              message:
                'A local MeshAgent is currently enrolled on port ' +
                mcMeta.port +
                '. Changing the port to ' +
                patch.port +
                ' will disconnect the current agent.',
              details: 'After MeshCentral restarts on port ' + patch.port + ', click "Reinstall MeshAgent" to reconnect it.',
              confirmLabel: 'Save & Restart',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!ok) return;
          }

          if (btn instanceof HTMLButtonElement) btn.disabled = true;
          try {
            const r = await fetch('/api/desktop/settings', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ meshcentral: patch, restartMeshCentral: true }),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) {
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
              }
              return;
            }
            if (typeof window.showToast === 'function') {
              const warning = data.result && typeof data.result.warning === 'string' ? data.result.warning : '';
              if (warning) {
                window.showToast('Saved, but MeshCentral restart failed: ' + warning, { type: 'error' });
              } else if (patch.enabled === false) {
                window.showToast('MeshCentral server settings saved & stopped', { type: 'success' });
              } else {
                window.showToast('MeshCentral server settings saved & restarted', { type: 'success' });
              }
            }
            await triggerRefresh();
            await loadRemoteDevices();
            await loadRemoteShares();
            await loadMeshCentralLogs();
          } catch (err) {
            if (typeof window.showToast === 'function') {
              window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
            }
          } finally {
            if (btn instanceof HTMLButtonElement) btn.disabled = false;
          }
        }
      });

      document.addEventListener('change', async (ev) => {
        const el = ev.target;
        if (el instanceof HTMLSelectElement && el.id === 'mc-logs-stream') {
          selectedLogStream = el.value || 'all';
          renderMeshCentralLogs();
          return;
        }
        if (!(el instanceof HTMLInputElement) || el.type !== 'checkbox') return;
        if (el.id === 'set-mc-enabled') {
          const field = el.closest('.toggle-field');
          if (field) field.classList.toggle('danger-state', el.checked);
        } else if (el.id === 'set-mc-lan-only') {
          const field = el.closest('.toggle-field');
          if (field) field.classList.toggle('danger-state', !el.checked);
        } else if (el.id === 'set-mc-allow-power' || el.id === 'set-mc-allow-destructive-power') {
          const isSleepToggle = el.id === 'set-mc-allow-power';
          const enabling = Boolean(el.checked);
          const field = el.closest('.toggle-field');
          if (enabling) {
            const confirmed = await window.lmcpConfirm({
              title: isSleepToggle ? 'Enable Remote Power Actions (Sleep)?' : 'Enable Remote Reboot / Shutdown?',
              message: isSleepToggle
                ? 'Allow approved MCP clients to put this computer to sleep via remote_desktop_power?'
                : 'Allow approved MCP clients to reboot or shut down this computer via remote_desktop_power?',
              details: isSleepToggle
                ? 'Every remote_desktop_power call still requires explicit operator approval via ApprovalQueue and a matching confirmAction.'
                : 'Rebooting or shutting down this computer will disconnect active sessions and background services. ApprovalQueue is still required.',
              confirmLabel: isSleepToggle ? 'Enable Sleep Actions' : 'Enable Reboot / Shutdown',
              cancelLabel: 'Cancel',
              danger: true,
            });
            if (!confirmed) {
              el.checked = false;
              if (field) field.classList.remove('danger-state');
              return;
            }
          }
          if (field) field.classList.toggle('danger-state', enabling);
          const destEl = document.getElementById('set-mc-allow-destructive-power');
          const destField = destEl instanceof HTMLInputElement ? destEl.closest('.toggle-field') : null;
          const prevDestChecked = destEl instanceof HTMLInputElement ? destEl.checked : false;
          const prevDestDisabled = destEl instanceof HTMLInputElement ? destEl.disabled : false;
          const mcPatch = isSleepToggle
            ? enabling
              ? { allowPowerActions: true }
              : { allowPowerActions: false, allowDestructivePower: false }
            : { allowDestructivePower: enabling };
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
            if (field) field.classList.toggle('danger-state', el.checked);
            if (isSleepToggle && destEl instanceof HTMLInputElement) {
              destEl.checked = prevDestChecked;
              destEl.disabled = prevDestDisabled;
              destEl.title = prevDestDisabled ? 'Enable Allow Remote Power Actions (Sleep) first.' : '';
              if (destField) destField.classList.toggle('danger-state', prevDestChecked && !prevDestDisabled);
            }
          };
          el.disabled = true;
          try {
            const r = await fetch('/api/desktop/settings', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ meshcentral: mcPatch }),
            });
            if (!r.ok) {
              const data = await r.json().catch(() => ({}));
              rollbackPowerToggles();
              if (typeof window.showToast === 'function') {
                window.showToast('Error: ' + (data.error || ('HTTP ' + r.status)), { type: 'error' });
              }
              return;
            }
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
            await triggerRefresh();
          } catch (err) {
            rollbackPowerToggles();
            if (typeof window.showToast === 'function') {
              window.showToast('Error: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
            }
          } finally {
            el.disabled = false;
          }
        }
      });

      window.addEventListener('lmcp:view-refreshed', () => {
        lastDevicesSig = '';
        syncMcMetaFromDom();
        if (Array.isArray(cachedShares)) renderSharesTable(cachedShares);
        renderMeshCentralLogs();
        void loadRemoteDevices();
        void loadRemoteShares();
        void loadMeshCentralLogs();
      });

      renderMeshCentralLogs();
      void loadRemoteDevices();
      void loadRemoteShares();
      void loadMeshCentralLogs();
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
 *   allowScreenCapture: boolean,
 *   enableOpenApi?: boolean,
 *   allowClipboardWrite: boolean,
 *   maxImageWidth: number,
 *   imageQuality: number,
 *   disabledTools?: string[],
 *   availableTools?: Array<string | { name: string }>,
 *   registeredTools?: Array<{ name: string, category?: string, readOnlyAllowed?: boolean }>,
 *   audit?: Array<Record<string, unknown>>,
 *   settings?: {
 *     dashboardSetupDismissed?: boolean,
 *     dashboardSetupDismissedPages?: Record<string, boolean>,
 *     dashboardSetupSteps?: Record<string, 'done' | 'pending' | 'skipped'>,
 *     dashboardCollapsedSections?: Record<string, boolean>,
 *   },
 *   telemetry?: {
 *     totalRequests?: number,
 *     clipboardReads?: number,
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
  const mcStatusText = mcState.toUpperCase().replace(/_/g, ' ');
  const mcStatusPillClass =
    mcState === 'running'
      ? 'ok'
      : mcState === 'crashed'
        ? 'bad'
        : mcState === 'starting' || mcState === 'restarting' || mcState === 'not_installed'
          ? 'warn'
          : '';
  const mcPort = mc?.port ?? mcSettings.port;
  const mcAgentEnrolled = mcInstalled && Boolean(mc?.agentEnrolled);
  const mcAgentOnline = mcInstalled && Boolean(mc?.agentOnline);
  const mcAgentLabel = mcAgentOnline
    ? 'Enrolled (Online)'
    : mcAgentEnrolled
      ? 'Enrolled (Offline)'
      : 'Agent Not Enrolled';
  const mcAgentPillClass = mcAgentOnline ? 'ok' : mcAgentEnrolled ? 'warn' : '';
  const mcRunning = mcState === 'running';
  const launchDisabled = effectiveRo || !mcRunning || !mcAgentOnline;
  const launchTooltip = effectiveRo
    ? 'Disabled while Read-Only mode is active.'
    : mcState === 'not_installed'
      ? 'MeshCentral is not installed (run npm install).'
      : !mcRunning
        ? 'MeshCentral is not running.'
        : !mcAgentOnline
          ? 'Local MeshAgent is not enrolled or online.'
          : 'Open an interactive remote desktop session in a new browser window.';

  const mcCertExpDate = mcCert?.validTo ? mcCert.validTo.slice(0, 10) : '';
  const mcTlsPillHtml = mcCert?.isTailscale
    ? `<span class="pill ok" id="mc-tls-pill">TLS: Tailscale</span>`
    : mcCert?.trusted
      ? `<span class="pill ok" id="mc-tls-pill">TLS: Trusted</span>`
      : mcCert?.exists
        ? `<span class="pill" id="mc-tls-pill">TLS: Self-Signed</span>`
        : '';
  const mcTlsNoteHtml = mcCert?.isTailscale
    ? `Trusted Tailscale TLS certificate active for <span class="mono">${escapeHtml(mcCert.commonName || 'ts.net')}</span>${mcCertExpDate ? ` (valid until <span class="mono">${escapeHtml(mcCertExpDate)}</span>)` : ''}. ${
        mcSettings.externalHost.trim().toLowerCase() === (mcCert.commonName || '').toLowerCase()
          ? 'Connections use this MagicDNS hostname with zero browser certificate warnings.'
          : `Set <strong>External / LAN Host Override</strong> to <span class="mono">${escapeHtml(mcCert.commonName || '')}</span> to connect with zero browser certificate warnings.`
      } Auto-renewed on setup and MeshAgent reinstall.`
    : `MeshCentral serves its browser viewer over local self-signed HTTPS on port <span class="mono">${mcPort}</span>. Accept the one-time browser certificate warning on LAN, or enable Tailscale HTTPS to auto-provision a trusted TLS certificate on setup and MeshAgent reinstall.`;

  const mcMetaJson = JSON.stringify({
    port: mcPort,
    agentEnrolled: mcAgentEnrolled,
    defaultNodeId: mcSettings.defaultNodeId,
  }).replace(/</g, '\\u003c');

  const bodyHtml = `
    ${renderSetupSection({
      pageId: 'desktop',
      subtitle:
        'Configure screen capture and clipboard guardrails, tune image quality, enroll the local MeshAgent for remote desktop access, and connect your AI client via <span class="mono">/mcp</span>.',
      setupDismissed,
      setupSteps,
      steps: [
        {
          id: 'desktop-security',
          title: '1. Configure Capture & Read-Only Guardrails',
          descriptionHtml:
            'Verify <strong>Allow Screen Capture</strong> and <strong>Read-Only Mode</strong> (blocks clipboard writes) in Security Settings.',
          href: '#sec-desktop-security',
          linkLabel: 'Guardrails',
          linkTooltip: 'Jump to Security Settings.',
          autoDone: false,
        },
        {
          id: 'desktop-profile',
          title: '2. Tune Screenshot Profile & Task Agent',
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
          title: '3. Connect MCP Client',
          descriptionHtml:
            'Copy the shared <span class="mono">/mcp</span> connector URL from <strong>Connection</strong> on Shared into Claude, Cursor, or Antigravity.',
          href: '/#sec-shared-connector',
          linkLabel: 'Connection',
          linkTooltip: 'Open Connection URLs and snippets on Shared.',
          autoDone: (tel.totalRequests ?? 0) > 0,
        },
        {
          id: 'desktop-meshagent',
          title: '4. Install Local MeshAgent',
          descriptionHtml:
            'Enroll this computer with <strong>MeshCentral</strong> for one-click browser Remote Desktop access (auto-creates the <strong>Local MCP</strong> group and installs the local service).',
          href: '#sec-desktop-meshcentral',
          linkLabel: 'Remote Desktop',
          linkTooltip: 'Jump to Remote Desktop (MeshCentral) section.',
          extraActionsHtml: `<button type="button" class="btn primary" data-action="install-meshagent"${mcState === 'not_installed' ? ' disabled title="Install the MeshCentral package first (npm install)."' : ' data-tooltip="Download and install the local MeshAgent with elevated privileges (loopback only)."'}>Install MeshAgent</button>`,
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
            <div class="card overview-card">
              <h2>Security Posture</h2>
              <div class="metric">${effectiveRo ? 'READ-ONLY' : 'READ/WRITE'}</div>
              <div class="meta">Capture: ${state.allowScreenCapture ? 'ON' : 'OFF'} • Tools: ${availableCount}</div>
              <div class="controls">
                <button type="button" class="btn${effectiveRo ? ' warn' : ''}" data-action="toggle-readonly-btn" data-value="${state.readOnly ? 'false' : 'true'}"${state.globalReadOnly ? ' disabled title="Global Read-Only is ON on the Shared Dashboard."' : ' data-tooltip="Toggle Read-Only mode for Local Desktop (blocks clipboard writes)."'}>Read-Only: ${effectiveRo ? 'ON' : 'OFF'}</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Service Status</h2>
              <div class="metric">${escapeHtml(deskStatusText)}</div>
              <div class="controls">
                <button type="button" class="btn${deskEnabled ? ' danger' : ''}" data-action="toggle-service" data-service="desktop" data-enabled="${deskEnabled ? 'false' : 'true'}">${deskEnabled ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn" data-action="restart-service" data-service="desktop" data-mode="quick" data-tooltip="Reload Local Desktop handler without restarting the daemon.">Quick Restart</button>
                <button type="button" class="btn danger" data-action="restart-service" data-service="desktop" data-mode="full" data-tooltip="Fully stop and restart the Local Desktop service.">Full Restart</button>
              </div>
            </div>
            <div class="card overview-card">
              <h2>Capture Profile</h2>
              <div class="metric">${state.maxImageWidth}px</div>
              <div class="meta">JPEG Quality: ${state.imageQuality}% • Sharp optimization ON</div>
            </div>
            <div class="card overview-card">
              <h2>Remote Desktop</h2>
              <div class="metric">${escapeHtml(mcStatusText)}</div>
              <div class="meta">${mcState === 'not_installed' ? 'MeshCentral package not installed' : `Port ${mcPort} • ${escapeHtml(mcAgentLabel)}`}</div>
              <div class="controls">
                <button type="button" class="btn primary" data-action="launch-remote-desktop"${launchDisabled ? ' disabled' : ''} title="${escapeHtml(launchTooltip)}" data-tooltip="${escapeHtml(launchTooltip)}">Launch Remote Desktop</button>
              </div>
            </div>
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
        { label: 'Clipboard Writes', value: tel.clipboardWrites ?? 0 },
        { label: 'Screenshots', value: tel.screenshotsCaptured ?? 0 },
        { label: 'Remote Sessions', value: tel.remoteSessionsCreated ?? 0 },
      ],
      topTools: tel.topTools,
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
                    <span class="switch"><input id="set-desk-readonly" type="checkbox" data-autosave-key="readOnly" ${effectiveRo ? 'checked' : ''}${state.globalReadOnly ? ' disabled title="Locked ON by Global Read-Only."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Blocks mutating clipboard writes and hides write tools from tools/list.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-screen">
                    <span class="toggle-title">Allow Screen Capture</span>
                    <span class="switch"><input id="set-desk-screen" type="checkbox" data-autosave-key="allowScreenCapture" ${state.allowScreenCapture ? 'checked' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Allows screen_displays and screen_capture to snapshot displays.</div>
                </div>
              </div>
            </div>
            <div class="field">
              <div class="toggle-list">
                <div class="toggle-field">
                  <label class="toggle-row" for="set-desk-clip-write">
                    <span class="toggle-title">Allow Clipboard Write</span>
                    <span class="switch"><input id="set-desk-clip-write" type="checkbox" data-autosave-key="allowClipboardWrite" ${state.allowClipboardWrite ? 'checked' : ''}${effectiveRo ? ' disabled title="Blocked while Read-Only Mode is ON."' : ''} /><span class="slider"></span></span>
                  </label>
                  <div class="field-desc">Allows clipboard_write and clipboard_transform(writeBack=true) to modify the system clipboard.</div>
                </div>
              </div>
            </div>
          </div>
          <div class="row" style="margin-top:10px;">
            <div class="field">
              <label for="set-desk-width">Max Screenshot Width (px)</label>
              <input id="set-desk-width" type="number" min="320" max="3840" data-autosave-key="maxImageWidth" value="${state.maxImageWidth}" />
              <div class="field-desc">Downscales captured displays via sharp (320–3840). Auto-saves on change.</div>
            </div>
            <div class="field">
              <label for="set-desk-quality">JPEG Quality (20–100)</label>
              <input id="set-desk-quality" type="number" min="20" max="100" data-autosave-key="imageQuality" value="${state.imageQuality}" />
              <div class="field-desc">Compression quality for JPEG captures (20–100). Auto-saves on change.</div>
            </div>
          </div>
          ${renderOpenApiToggleHtml({
            serviceId: 'desktop',
            enableOpenApi: Boolean(state.enableOpenApi),
            openApiUrl: state.urls?.openApiUrl ?? null,
            useAutosaveKey: true,
          })}
          ${renderToolTogglesHtml(standardTools, state.disabledTools ?? [], effectiveRo, [
            ...(state.allowScreenCapture
              ? []
              : ['screen_capture', 'screen_displays', 'screen_ocr', 'desktop_analyze_screen', 'desktop_watch_screen']),
            ...(state.allowClipboardWrite ? [] : ['clipboard_write']),
          ])}
        </div>
      </details>
    </div>

    <div id="sec-desktop-meshcentral" class="card section">
      <details class="sec-details" data-section-id="sec-desktop-meshcentral"${sectionOpenAttr(collapsed, 'sec-desktop-meshcentral')}>
        <summary class="section-summary">
          <span class="summary-left"><span class="chevron">▾</span>Remote Desktop (MeshCentral)</span>
        </summary>
        <div class="sec-body">
          <div class="mc-status-bar">
            <div class="mc-status-badges">
              <span class="pill ${mcStatusPillClass}" id="mc-status-pill">MeshCentral: ${escapeHtml(mcStatusText)}</span>
              <span class="pill ${mcAgentPillClass}" id="mc-agent-pill">${escapeHtml(mcAgentLabel)}</span>
              ${mcTlsPillHtml}
              <span class="meta mono">HTTPS :${mcPort}${mcSettings.lanOnly ? ' (LAN)' : ''}</span>
            </div>
            <div class="controls">
              ${
                mcAgentEnrolled
                  ? `<button type="button" class="btn" data-action="install-meshagent" data-reinstall="true" data-tooltip="Reinstall the local MeshAgent (loopback only).">Reinstall MeshAgent</button>
                     <button type="button" class="btn danger" data-action="uninstall-meshagent" data-tooltip="Uninstall the local MeshAgent service (loopback only).">Uninstall MeshAgent</button>`
                  : `<button type="button" class="btn primary" data-action="install-meshagent"${mcState === 'not_installed' ? ' disabled title="Install the MeshCentral package first (npm install)."' : ' data-tooltip="Download and install the local MeshAgent with elevated privileges (loopback only)."'}>Install MeshAgent</button>`
              }
            </div>
          </div>

          ${
            mc?.lastError && mcState !== 'not_installed'
              ? `<div class="mc-note mc-note-error"><strong>Last MeshCentral Error:</strong> ${escapeHtml(mc.lastError)}</div>`
              : mcState === 'not_installed'
                ? `<div class="mc-note"><strong>MeshCentral Not Installed:</strong> Run <span class="mono">npm install</span> to install the <span class="mono">meshcentral</span> package, then restart Local MCP.</div>`
                : ''
          }

          <div class="mc-note">
            ${mcTlsNoteHtml}
          </div>

          <div class="mc-action-bar">
            <button type="button" class="btn primary" data-action="launch-remote-desktop"${launchDisabled ? ' disabled' : ''} title="${escapeHtml(launchTooltip)}" data-tooltip="${escapeHtml(launchTooltip)}">Launch Remote Desktop</button>
            <button type="button" class="btn danger" data-action="revoke-all-remote-shares"${!mcRunning ? ` disabled title="${mcState === 'not_installed' ? 'MeshCentral is not installed.' : 'MeshCentral is not running.'}"` : ' data-tooltip="Immediately revoke all active remote desktop share links (always allowed even in Read-Only mode)."'}>Revoke All</button>
            <button type="button" class="btn" data-action="restart-meshcentral"${!mcSettings.enabled || mcState === 'not_installed' ? ` disabled title="${mcState === 'not_installed' ? 'MeshCentral is not installed.' : 'Enable MeshCentral Service first.'}"` : ' data-tooltip="Restart only the MeshCentral child process (revokes active shares first)."'}>Restart MeshCentral</button>
          </div>

          <div id="mc-shares-panel" class="subpanel mt-10">
            <div class="mc-subpanel-header">
              <div class="mc-subpanel-title-wrap">
                <div class="subpanel-title">Active Remote Sessions</div>
                <span class="pill" id="mc-shares-count">0</span>
              </div>
              <button type="button" class="btn" aria-label="Refresh active remote sessions" data-action="refresh-remote-shares"${!mcRunning ? ` disabled title="${mcState === 'not_installed' ? 'MeshCentral is not installed.' : 'MeshCentral is not running.'}"` : ' data-tooltip="Refresh active remote desktop share links for this host."'}>${REFRESH_ICON_SVG}<span class="btn-label-hide-sm">Refresh</span></button>
            </div>
            <div class="field-desc">Active guest sharing links on this host (metadata only — bearer URLs are never exposed). Revocation remains enabled even in Read-Only mode.</div>
            <div class="table-wrap mc-shares-table" tabindex="0" role="region" aria-label="Active Remote Sessions">
              <table>
                <thead>
                  <tr>
                    <th class="col-md">Guest</th>
                    <th class="nowrap">Share ID</th>
                    <th class="col-md">Access</th>
                    <th class="col-sm">Consent</th>
                    <th class="col-md">Expires</th>
                    <th class="nowrap">Actions</th>
                  </tr>
                </thead>
                <tbody id="mc-shares-tbody">
                  <tr><td colspan="6" class="muted">${mcRunning ? 'Loading active sessions…' : mcState === 'not_installed' ? 'MeshCentral is not installed.' : 'MeshCentral is not running.'}</td></tr>
                </tbody>
              </table>
            </div>
          </div>

          <div class="subpanel mt-10">
            <div class="subpanel-title">Session Defaults (Auto-Saved)</div>
            <div class="field-desc">Changes take effect immediately for new sessions without restarting MeshCentral.</div>
            <div class="row" style="margin-top:10px;">
              <div class="field">
                <label for="set-mc-duration">Default Session Duration (minutes)</label>
                <input id="set-mc-duration" type="number" min="5" max="480" data-autosave-key="meshcentral.defaultDurationMinutes" value="${mcSettings.defaultDurationMinutes}" />
                <div class="field-desc">Auto-expiring guest share duration (5–480 minutes, default 60).</div>
              </div>
              <div class="field">
                <label for="set-mc-consent">Consent Mode</label>
                <select id="set-mc-consent" data-autosave-key="meshcentral.consentMode">
                  <option value="notify"${mcSettings.consentMode === 'notify' ? ' selected' : ''}>Notify (desktop banner)</option>
                  <option value="prompt"${mcSettings.consentMode === 'prompt' ? ' selected' : ''}>Prompt (ask before connecting)</option>
                  <option value="none" disabled>None (silent — permanently disallowed)</option>
                </select>
                <div class="field-desc">Silent unnotified access ("none") is permanently disallowed.</div>
              </div>
              <div class="field">
                <label for="set-mc-target-device">Target Device (Pinned to This Host)</label>
                <select id="set-mc-target-device" data-autosave-key="meshcentral.defaultNodeId">
                  <option value=""${!mcSettings.defaultNodeId ? ' selected' : ''}>Auto-match this host (recommended)</option>
                  ${mcSettings.defaultNodeId ? `<option value="${escapeHtml(mcSettings.defaultNodeId)}" selected>${escapeHtml(mcSettings.defaultNodeId)}</option>` : ''}
                </select>
                <div class="field-desc">Pinned strictly to this host's online MeshAgent; never falls back to another computer.</div>
              </div>
            </div>
            <div class="row" style="margin-top:10px;">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-mc-interactive">
                      <span class="toggle-title">Interactive Control</span>
                      <span class="switch"><input id="set-mc-interactive" type="checkbox" data-autosave-key="meshcentral.interactiveControl" ${mcSettings.interactiveControl ? 'checked' : ''} /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Allows mouse and keyboard input by default (turn OFF for view-only sessions).</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field">
                    <label class="toggle-row" for="set-mc-files">
                      <span class="toggle-title">Enable File Sharing</span>
                      <span class="switch"><input id="set-mc-files" type="checkbox" data-autosave-key="meshcentral.allowFileSharing" ${mcSettings.allowFileSharing ? 'checked' : ''} /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Enables Desktop + Files (<span class="mono">desktop,files</span>). Shell/terminal access is always disabled for guest shares.</div>
                  </div>
                </div>
              </div>
            </div>
            <div class="row" style="margin-top:10px;">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field${mcSettings.allowPowerActions ? ' danger-state' : ''}">
                    <label class="toggle-row" for="set-mc-allow-power">
                      <span class="toggle-title">Allow Remote Power Actions (Sleep)</span>
                      <span class="switch"><input id="set-mc-allow-power" type="checkbox" data-no-autosave="true" ${mcSettings.allowPowerActions ? 'checked' : ''} /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Opt-in gate for <span class="mono">remote_desktop_power</span> (<span class="mono">sleep</span>). Still requires ApprovalQueue and matching confirmation.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field${mcSettings.allowPowerActions && mcSettings.allowDestructivePower ? ' danger-state' : ''}">
                    <label class="toggle-row" for="set-mc-allow-destructive-power">
                      <span class="toggle-title">Allow Reboot / Shutdown</span>
                      <span class="switch"><input id="set-mc-allow-destructive-power" type="checkbox" data-no-autosave="true" ${mcSettings.allowPowerActions && mcSettings.allowDestructivePower ? 'checked' : ''}${!mcSettings.allowPowerActions ? ' disabled title="Enable Allow Remote Power Actions (Sleep) first."' : ''} /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Allows <span class="mono">reset</span> (reboot) and <span class="mono">off</span> (shutdown) in <span class="mono">remote_desktop_power</span>. Requires Sleep power actions enabled first.</div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="subpanel mt-10">
            <div class="subpanel-title">Server Settings (Explicit Save &amp; Restart)</div>
            <div class="field-desc">Server-level settings are applied only when you click <strong>Save &amp; Restart MeshCentral</strong>.</div>
            <div class="row" style="margin-top:10px;">
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field${mcSettings.enabled ? ' danger-state' : ''}">
                    <label class="toggle-row" for="set-mc-enabled">
                      <span class="toggle-title">Enable MeshCentral Service</span>
                      <span class="switch"><input id="set-mc-enabled" type="checkbox" data-no-autosave="true" data-mc-server-field="enabled" ${mcSettings.enabled ? 'checked' : ''} /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Starts MeshCentral in the background when Local MCP starts.</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <div class="toggle-list">
                  <div class="toggle-field${mcSettings.lanOnly ? '' : ' danger-state'}">
                    <label class="toggle-row" for="set-mc-lan-only">
                      <span class="toggle-title">LAN-Only Mode</span>
                      <span class="switch"><input id="set-mc-lan-only" type="checkbox" data-no-autosave="true" data-mc-server-field="lanOnly" ${mcSettings.lanOnly ? 'checked' : ''} /><span class="slider"></span></span>
                    </label>
                    <div class="field-desc">Runs MeshCentral in local/intranet mode without public WAN discovery.</div>
                  </div>
                </div>
              </div>
            </div>
            <div class="row" style="margin-top:10px;">
              <div class="field">
                <label for="set-mc-port">HTTPS Port (1024–65535)</label>
                <input id="set-mc-port" type="number" min="1024" max="65535" data-no-autosave="true" data-mc-server-field="port" value="${mcSettings.port}" />
                <div class="field-desc">Default 4430. Changing the port while an agent is enrolled requires reinstalling the MeshAgent.</div>
              </div>
              <div class="field">
                <label for="set-mc-external-host">External / LAN Host Override (Optional)</label>
                <input id="set-mc-external-host" type="text" data-no-autosave="true" data-mc-server-field="externalHost" placeholder="e.g. 192.168.1.50 or host.tailnet.ts.net" value="${escapeHtml(mcSettings.externalHost)}" />
                <div class="field-desc">Optional LAN IP or Tailscale MagicDNS hostname. Note: Tailscale Funnel does not proxy port 4430.</div>
              </div>
            </div>
            <div class="controls mt-10">
              <button type="button" class="btn primary" data-action="save-meshcentral-server" data-tooltip="Save MeshCentral server settings and restart MeshCentral.">Save &amp; Restart MeshCentral</button>
            </div>
          </div>

          <div id="mc-logs-panel" class="subpanel mt-10">
            <div class="mc-subpanel-header">
              <div class="mc-subpanel-title-wrap">
                <div class="subpanel-title">MeshCentral Logs (Redacted)</div>
                <span class="pill" id="mc-logs-count">${Array.isArray(state.meshcentralLogs) ? state.meshcentralLogs.length : 0}</span>
              </div>
              <div class="controls">
                <select id="mc-logs-stream" class="w-auto" aria-label="Filter MeshCentral log stream" data-no-autosave="true">
                  <option value="all">All streams</option>
                  <option value="stdout">stdout</option>
                  <option value="stderr">stderr</option>
                  <option value="system">system</option>
                </select>
                <button type="button" class="btn" aria-label="Refresh MeshCentral logs" data-action="refresh-mc-logs" data-tooltip="Reload recent redacted MeshCentral process logs.">${REFRESH_ICON_SVG}<span class="btn-label-hide-sm">Refresh</span></button>
                <button type="button" class="btn btn-icon" aria-label="Copy MeshCentral logs" data-action="copy-mc-logs" data-tooltip="Copy visible redacted MeshCentral log lines to clipboard.">${COPY_ICON_SVG}</button>
              </div>
            </div>
            <div class="field-desc">Recent MeshCentral stdout, stderr, and lifecycle events with login keys, tokens, and share URLs redacted.</div>
            <div id="mc-logs-box" class="mc-log-viewer mono" role="log" aria-live="off">${renderMeshCentralLogLinesHtml(state.meshcentralLogs ?? [])}</div>
          </div>

          ${
            remoteDesktopTools.length > 0
              ? renderToolTogglesHtml(
                  remoteDesktopTools,
                  state.disabledTools ?? [],
                  effectiveRo,
                  mcSettings.allowPowerActions ? [] : ['remote_desktop_power']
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
        'Exposes desktop_analyze_screen, desktop_watch_screen, clipboard_transform, remote_desktop_guided_handoff, and remote_desktop_diagnose when an LLM provider is ready.',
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
  });

  return renderDashboardShell({
    title: 'Local Desktop',
    activeId: 'desktop',
    navItems,
    topbarActionsHtml: renderReopenSetupButton(setupDismissed, 'desktop'),
    paused: Boolean(state.proxy?.paused),
    bodyHtml,
    scriptHtml:
      scriptHtml +
      renderMeshCentralClientScript({
        port: mcPort,
        agentEnrolled: mcAgentEnrolled,
        defaultNodeId: mcSettings.defaultNodeId,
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
