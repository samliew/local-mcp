// @ts-check
import { highlightRangesHtml } from './fuzzy-search.js';

/**
 * Shared Dashboard Command Palette (`Ctrl+K` / `Cmd+K`).
 *
 * Mounted in `dashboard-shell.js` outside the Idiomorph-morphed `<main>` container
 * so live refreshes never close or clear user input.
 */

/**
 * @typedef {Object} CommandPaletteItem
 * @property {string} id
 * @property {string} label
 * @property {string} group
 * @property {string} [keywords]
 * @property {string} [hint]
 */

/**
 * Scores how well `query` matches a command item using token and subsequence matching.
 * Returns `-1` when the item does not match.
 *
 * @param {string} query
 * @param {{ label: string, group?: string, keywords?: string }} item
 * @returns {number}
 */
export function scoreCommandMatch(query, item) {
  const q = String(query ?? '')
    .trim()
    .toLowerCase();
  if (!q) return 0;

  const label = String(item.label ?? '').toLowerCase();
  const group = String(item.group ?? '').toLowerCase();
  const keywords = String(item.keywords ?? '').toLowerCase();
  const haystack = `${label} ${keywords} ${group}`.trim();

  if (label === q) return 1000;
  if (label.startsWith(q)) return 800 - (label.length - q.length);
  if (keywords.split(/\s+/).includes(q)) return 750;

  const labelIdx = label.indexOf(q);
  if (labelIdx !== -1) return 600 - labelIdx;

  const hayIdx = haystack.indexOf(q);
  if (hayIdx !== -1) return 450 - hayIdx;

  // Multi-token AND match across haystack
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((tok) => haystack.includes(tok))) {
    return 350 - tokens.length * 10;
  }

  // Ordered subsequence match across label + keywords
  let qi = 0;
  let gaps = 0;
  for (let i = 0; i < haystack.length && qi < q.length; i += 1) {
    if (haystack[i] === q[qi]) {
      qi += 1;
    } else if (qi > 0) {
      gaps += 1;
    }
  }
  if (qi === q.length) {
    return Math.max(1, 200 - gaps);
  }
  return -1;
}

/**
 * Renders the top-bar button that opens the Command Palette.
 *
 * @returns {string}
 */
export function renderCommandPaletteTriggerHtml() {
  return `<button type="button" id="lmcp-cmd-trigger" class="btn btn-sm cmd-trigger-btn" aria-haspopup="dialog" aria-controls="lmcp-cmd-palette" aria-label="Search and Actions" title="Open Command Palette (Ctrl+K / Cmd+K)">
          <svg class="lmcp-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
          <span class="btn-label-hide-sm">Search / Actions</span>
          <kbd class="cmd-kbd btn-label-hide-sm">Ctrl+K</kbd>
        </button>`;
}

/**
 * Renders the `<dialog>` element for the Command Palette outside `<main>`.
 *
 * @returns {string}
 */
export function renderCommandPaletteHtml() {
  return `<dialog id="lmcp-cmd-palette" class="cmd-palette" aria-modal="true" aria-label="Command palette">
    <div class="cmd-palette-header">
      <input
        type="text"
        id="lmcp-cmd-input"
        class="cmd-palette-input"
        placeholder="Jump to service, run action, or manage approvals..."
        autocomplete="off"
        spellcheck="false"
        role="combobox"
        aria-expanded="false"
        aria-autocomplete="list"
        aria-controls="lmcp-cmd-list"
        aria-label="Filter commands"
      />
      <button type="button" id="lmcp-cmd-close" class="btn btn-sm" aria-label="Close command palette">Esc</button>
    </div>
    <div id="lmcp-cmd-list" class="cmd-palette-list" role="listbox" aria-label="Available commands"></div>
    <p id="lmcp-cmd-empty" class="cmd-palette-empty muted hidden" role="status" aria-live="polite">No matching commands.</p>
    <div class="cmd-palette-footer">
      <span class="cmd-hint"><kbd class="cmd-kbd">↑↓</kbd> Navigate</span>
      <span class="cmd-hint"><kbd class="cmd-kbd">Enter</kbd> Run</span>
      <span class="cmd-hint"><kbd class="cmd-kbd">Esc</kbd> Close</span>
    </div>
  </dialog>`;
}

/**
 * Returns the inline client script that powers the Command Palette.
 *
 * @returns {string}
 */
export function getCommandPaletteClientScript() {
  return `<script>
    (function () {
      const dlg = document.getElementById('lmcp-cmd-palette');
      const input = document.getElementById('lmcp-cmd-input');
      const listEl = document.getElementById('lmcp-cmd-list');
      const emptyEl = document.getElementById('lmcp-cmd-empty');
      const triggerBtn = document.getElementById('lmcp-cmd-trigger');
      const closeBtn = document.getElementById('lmcp-cmd-close');
      if (!dlg || !input || !listEl) return;

      const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || '');
      if (isMac && triggerBtn) {
        const kbd = triggerBtn.querySelector('.cmd-kbd');
        if (kbd) kbd.textContent = '⌘K';
      }

      let prevFocus = null;
      let activeIndex = 0;
      let visibleItems = [];

      function scoreMatch(query, item) {
        const q = String(query || '').trim().toLowerCase();
        if (!q) return 0;
        const label = String(item.label || '').toLowerCase();
        const group = String(item.group || '').toLowerCase();
        const keywords = String(item.keywords || '').toLowerCase();
        const haystack = (label + ' ' + keywords + ' ' + group).trim();
        if (label === q) return 1000;
        if (label.startsWith(q)) return 800 - (label.length - q.length);
        if (keywords.split(/\\s+/).includes(q)) return 750;
        const li = label.indexOf(q);
        if (li !== -1) return 600 - li;
        const hi = haystack.indexOf(q);
        if (hi !== -1) return 450 - hi;
        const toks = q.split(/\\s+/).filter(Boolean);
        if (toks.length > 1 && toks.every((t) => haystack.includes(t))) return 350 - toks.length * 10;
        let qi = 0;
        let gaps = 0;
        for (let i = 0; i < haystack.length && qi < q.length; i += 1) {
          if (haystack[i] === q[qi]) qi += 1;
          else if (qi > 0) gaps += 1;
        }
        return qi === q.length ? Math.max(1, 200 - gaps) : -1;
      }

      async function handleApprovalAction(id, decision) {
        try {
          await window.lmcpPostJson('/api/approvals/' + encodeURIComponent(id) + '/decide', { approved: decision === 'approve' });
          if (typeof window.showToast === 'function') {
            window.showToast(decision === 'approve' ? 'Approval granted.' : 'Approval denied.', { type: 'success' });
          }
        } catch (err) {
          const status = err && typeof err.status === 'number' ? err.status : 0;
          if (status === 404 || status === 409) {
            if (typeof window.showToast === 'function') {
              window.showToast('Approval was already resolved in another tab or tray.', { type: 'warn' });
            }
          } else if (typeof window.showToast === 'function') {
            window.showToast('Approval action failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
          }
        }
        if (typeof window.__lmcpRefreshApprovals === 'function') {
          window.__lmcpRefreshApprovals();
        }
      }

      function buildItems() {
        const items = [];

        // 1. Live Pending Approvals
        const approvals = typeof window.__lmcpGetPendingApprovals === 'function' ? window.__lmcpGetPendingApprovals() : [];
        if (Array.isArray(approvals)) {
          for (const ap of approvals) {
            const id = String(ap.id || '');
            const summary = String(ap.argsSummary || ap.toolName || id).slice(0, 80);
            const hint = String(ap.scopeKey || 'approval');
            items.push({
              id: 'ap-approve-' + id,
              group: 'Pending Approvals',
              label: 'Approve: ' + summary,
              keywords: 'approval approve allow ' + (ap.toolName || '') + ' ' + id,
              hint: hint,
              run: () => handleApprovalAction(id, 'approve'),
            });
            items.push({
              id: 'ap-deny-' + id,
              group: 'Pending Approvals',
              label: 'Deny: ' + summary,
              keywords: 'approval deny reject block ' + (ap.toolName || '') + ' ' + id,
              hint: hint,
              run: () => handleApprovalAction(id, 'deny'),
            });
          }
        }

        // 2. Navigation (from top-bar service switcher menu)
        const navLinks = document.querySelectorAll('#brand-switcher-menu a.brand-menu-item[href]');
        navLinks.forEach((a) => {
          const href = a.getAttribute('href') || '/';
          const textEl = a.querySelector('span');
          const badgeEl = a.querySelector('.pill, .nav-status-tag');
          const label = (textEl ? textEl.textContent : a.textContent || href).trim();
          const badge = badgeEl ? (badgeEl.textContent || '').trim() : '';
          items.push({
            id: 'nav-' + href,
            group: 'Navigation',
            label: label,
            keywords: 'go navigate open ' + href.replace(/\\//g, ' ') + ' ' + badge,
            hint: badge || href,
            run: () => {
              window.location.href = href;
            },
          });
        });

        const isAdv = document.documentElement.dataset.advanced === 'true';
        items.push({
          id: 'nav-hub-system',
          group: 'Navigation',
          label: 'System & Software Updates',
          keywords: 'system update version release notes changelog hub',
          hint: '/hub?tab=system',
          run: () => {
            window.location.href = '/hub?tab=system';
          },
        });
        items.push({
          id: 'nav-hub-api',
          group: 'Navigation',
          label: 'Developer Hub — API Reference',
          keywords: 'api docs reference endpoints rest json hub',
          hint: isAdv ? '/hub?tab=api' : 'Advanced · /hub?tab=api',
          run: async () => {
            if (!isAdv && typeof window.lmcpSetAdvancedMode === 'function') {
              await window.lmcpSetAdvancedMode(true, { silent: true });
            }
            window.location.href = '/hub?tab=api';
          },
        });
        items.push({
          id: 'nav-hub-playground',
          group: 'Navigation',
          label: 'Developer Hub — Tool Playground',
          keywords: 'playground test invoke tools mcp hub',
          hint: isAdv ? '/hub?tab=playground' : 'Advanced · /hub?tab=playground',
          run: async () => {
            if (!isAdv && typeof window.lmcpSetAdvancedMode === 'function') {
              await window.lmcpSetAdvancedMode(true, { silent: true });
            }
            window.location.href = '/hub?tab=playground';
          },
        });

        // 3. Operator Controls
        items.push({
          id: 'op-advanced-mode',
          group: 'Operator Controls',
          label: isAdv ? 'Switch to Simple Mode (Hide Advanced Controls)' : 'Enable Advanced Mode (Show All Controls)',
          keywords: 'advanced simple mode toggle settings telemetry developer tools',
          hint: isAdv ? 'Currently ON' : 'Currently OFF',
          run: async () => {
            if (typeof window.lmcpSetAdvancedMode === 'function') {
              await window.lmcpSetAdvancedMode(!isAdv);
            }
          },
        });
        items.push({
          id: 'op-assistant',
          group: 'Operator Controls',
          label: 'Open Operator Assistant (AI Chat)',
          keywords: 'assistant chat ai llm help doctor status repair setup ask',
          hint: 'Ctrl+Shift+A',
          run: () => {
            if (typeof window.lmcpOpenAssistant === 'function') {
              window.lmcpOpenAssistant();
            }
          },
        });
        items.push({
          id: 'op-readonly',
          group: 'Operator Controls',
          label: 'Toggle Global Read-Only Mode',
          keywords: 'ro read only readonly lock safety kill switch',
          hint: 'POST /api/settings',
          run: async () => {
            try {
              const fetchOpts = { cache: 'no-store' };
              if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                fetchOpts.signal = AbortSignal.timeout(8000);
              }
              const res = await fetch('/api/status', fetchOpts);
              if (!res.ok) throw new Error('HTTP ' + res.status);
              const st = await res.json();
              const current = Boolean(st && st.settings && st.settings.readOnlyMode);
              const next = !current;
              const ok =
                typeof window.lmcpConfirm === 'function'
                  ? await window.lmcpConfirm({
                      title: next ? 'Enable Global Read-Only Mode?' : 'Disable Global Read-Only Mode?',
                      message: next
                        ? 'All mutating tools across every service will be blocked immediately.'
                        : 'Mutating tools will be permitted again according to each service policy.',
                      confirmLabel: next ? 'Enable Read-Only' : 'Disable Read-Only',
                    })
                  : true;
              if (!ok) return;
              await window.lmcpPostJson('/api/settings', { readOnlyMode: next });
              if (typeof window.showToast === 'function') {
                window.showToast(next ? 'Global Read-Only enabled.' : 'Global Read-Only disabled.', { type: 'success' });
              }
              window.dispatchEvent(new CustomEvent('lmcp:request-refresh'));
            } catch (err) {
              if (typeof window.showToast === 'function') {
                window.showToast('Failed to toggle Read-Only: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
              }
            }
          },
        });

        items.push({
          id: 'op-self-repair',
          group: 'Operator Controls',
          label: 'Run Shared Self-Repair',
          keywords: 'sr repair doctor fix diagnostics heal',
          hint: 'Diagnostics',
          run: () => {
            if (typeof window.lmcpRunSelfRepair === 'function') {
              void window.lmcpRunSelfRepair({});
            }
          },
        });

        items.push({
          id: 'op-check-updates',
          group: 'Operator Controls',
          label: 'Check for Updates',
          keywords: 'update check version upgrade latest release',
          hint: 'POST /api/update/check',
          run: async () => {
            try {
              const data = await window.lmcpPostJson('/api/update/check', {});
              window.dispatchEvent(new CustomEvent('lmcp:update-status', { detail: data }));
              if (typeof window.showToast === 'function') {
                if (data && data.error) {
                  window.showToast('Update check warning: ' + data.error, { type: 'error' });
                } else if (data && data.updateAvailable) {
                  window.showToast('Update available: v' + data.latestVersion);
                } else {
                  window.showToast('Local MCP is up to date');
                }
              }
            } catch (err) {
              if (typeof window.showToast === 'function') {
                window.showToast('Update check failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
              }
            }
          },
        });

        items.push({
          id: 'op-copy-mcp',
          group: 'Operator Controls',
          label: 'Copy Shared Local MCP URL',
          keywords: 'qr copy url mcp endpoint connector',
          hint: 'Clipboard',
          run: async () => {
            try {
              const fetchOpts = { cache: 'no-store' };
              if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                fetchOpts.signal = AbortSignal.timeout(8000);
              }
              const res = await fetch('/api/status', fetchOpts);
              if (!res.ok) throw new Error('HTTP ' + res.status);
              const st = await res.json();
              const url = st && st.urls && (st.urls.sharedLocalMcp || st.urls.sharedPublicMcp);
              if (!url) {
                if (typeof window.showToast === 'function') window.showToast('No MCP URL available.', { type: 'warn' });
                return;
              }
              if (typeof window.lmcpCopyWithToast === 'function') {
                await window.lmcpCopyWithToast(url, { successMessage: 'Shared MCP URL copied.' });
              }
            } catch (err) {
              if (typeof window.showToast === 'function') {
                window.showToast('Copy failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
              }
            }
          },
        });

        items.push({
          id: 'op-quick-restart',
          group: 'Operator Controls',
          label: 'Quick Restart Services',
          keywords: 'restart reload refresh services',
          hint: 'POST /api/services/restart-all',
          run: async () => {
            const ok =
              typeof window.lmcpConfirm === 'function'
                ? await window.lmcpConfirm({
                    title: 'Quick Restart Services?',
                    message: 'Reloads running services in-process without restarting the daemon.',
                    confirmLabel: 'Quick Restart',
                  })
                : true;
            if (!ok) return;
            await window.lmcpPostJson('/api/services/restart-all', { mode: 'quick' });
            if (typeof window.showToast === 'function') window.showToast('Quick restart triggered.', { type: 'success' });
          },
        });

        items.push({
          id: 'op-full-restart',
          group: 'Operator Controls',
          label: 'Full Restart Daemon',
          keywords: 'full restart reboot daemon rebuild',
          hint: 'POST /api/restart',
          run: async () => {
            const ok =
              typeof window.lmcpConfirm === 'function'
                ? await window.lmcpConfirm({
                    title: 'Full Restart Daemon?',
                    message: 'Stops and relaunches the full local-mcp daemon.',
                    confirmLabel: 'Full Restart',
                    danger: true,
                  })
                : true;
            if (!ok) return;
            await window.lmcpPostJson('/api/restart', { mode: 'full' });
            if (typeof window.showToast === 'function') window.showToast('Full restart triggered.', { type: 'warn' });
          },
        });

        items.push({
          id: 'op-tunnel-regen',
          group: 'Operator Controls',
          label: 'Regenerate Quick Tunnel URL',
          keywords: 'tunnel cloudflare regenerate url public',
          hint: 'POST /api/tunnel/regenerate',
          run: async () => {
            const ok =
              typeof window.lmcpConfirm === 'function'
                ? await window.lmcpConfirm({
                    title: 'Regenerate Quick Tunnel?',
                    message: 'Creates a new public Cloudflare Quick Tunnel URL.',
                    confirmLabel: 'Regenerate',
                  })
                : true;
            if (!ok) return;
            await window.lmcpPostJson('/api/tunnel/regenerate', {});
            if (typeof window.showToast === 'function') window.showToast('Tunnel regeneration requested.', { type: 'success' });
          },
        });

        // 4. In-Page Sections
        const sections = document.querySelectorAll('main section[id], main .card[id]');
        sections.forEach((sec) => {
          const id = sec.getAttribute('id');
          if (!id) return;
          const heading =
            sec.querySelector(':scope > details.sec-details > summary .summary-left') ||
            sec.querySelector('h2, h3, summary');
          let label = '';
          if (heading) {
            const clone = heading.cloneNode(true);
            if (clone instanceof Element) {
              clone.querySelectorAll('.chevron, .pill, .badge, button, svg, .setup-progress-pill').forEach((n) => n.remove());
              label = (clone.textContent || '').trim();
            } else {
              label = (heading.textContent || '').trim();
            }
          }
          label = label
            .replace(/^[▾▸▼▶•\\s]+/, '')
            .replace(/\\s*(?:\\([^)]*\\)|\\d+\\s*\\/\\s*\\d+)\\s*$/, '')
            .replace(/\\s+/g, ' ')
            .trim();
          if (!label) label = id;
          const isAdvOnlySec = Boolean(sec.closest('[data-advanced-only="true"]'));
          items.push({
            id: 'sec-' + id,
            group: 'On This Page',
            label: label,
            keywords: 'section jump scroll ' + id.replace(/[-_]/g, ' ') + (isAdvOnlySec ? ' advanced' : ''),
            hint: isAdvOnlySec && !isAdv ? 'Advanced · #' + id : '#' + id,
            run: async () => {
              if (isAdvOnlySec && document.documentElement.dataset.advanced !== 'true' && typeof window.lmcpSetAdvancedMode === 'function') {
                await window.lmcpSetAdvancedMode(true);
              }
              if (typeof window.__lmcpExpandHashTarget === 'function') {
                window.__lmcpExpandHashTarget(id, true);
              } else {
                const target = document.getElementById(id);
                if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }
            },
          });
        });

        return items;
      }

      const highlightRangesHtml = ${highlightRangesHtml.toString()};

      function escCmdHtml(s) {
        if (typeof window.escapeHtml === 'function') return window.escapeHtml(s);
        return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      }

      function renderHighlightedLabel(parent, text, ranges) {
        parent.innerHTML = highlightRangesHtml(text, ranges, escCmdHtml);
      }

      function renderList() {
        const query = input.value;
        const all = buildItems();
        let scored = [];
        if (query.trim() && window.LmcpFuzzy && typeof window.LmcpFuzzy.fuzzySearchItems === 'function') {
          const fuzzyRes = window.LmcpFuzzy.fuzzySearchItems(
            query,
            all,
            (it) => String(it.label || '') + ' ' + String(it.keywords || '') + ' ' + String(it.group || ''),
            { getPrimary: (it) => String(it.label || '') }
          );
          scored = fuzzyRes.map((r) => {
            const labelLen = String(r.item.label || '').length;
            const clipped = Array.isArray(r.ranges)
              ? r.ranges.filter((_, idx) => idx % 2 === 0 ? r.ranges[idx] < labelLen : r.ranges[idx - 1] < labelLen)
                  .map((v) => Math.min(v, labelLen))
              : null;
            return { item: r.item, score: r.score, ranges: clipped && clipped.length >= 2 ? clipped : null };
          });
        } else {
          for (const item of all) {
            const s = scoreMatch(query, item);
            if (s >= 0) scored.push({ item, score: s, ranges: null });
          }
          if (query.trim()) {
            scored.sort((a, b) => b.score - a.score);
          }
        }
        visibleItems = scored.map((x) => x.item);
        if (activeIndex >= visibleItems.length) activeIndex = 0;

        listEl.replaceChildren();
        if (visibleItems.length === 0) {
          if (emptyEl) emptyEl.classList.remove('hidden');
          input.removeAttribute('aria-activedescendant');
          return;
        }
        if (emptyEl) emptyEl.classList.add('hidden');

        let lastGroup = null;
        visibleItems.forEach((item, idx) => {
          if (item.group !== lastGroup) {
            lastGroup = item.group;
            const grp = document.createElement('div');
            grp.className = 'cmd-palette-group';
            grp.textContent = item.group;
            listEl.appendChild(grp);
          }
          const opt = document.createElement('div');
          opt.id = 'lmcp-cmd-opt-' + idx;
          opt.className = 'cmd-palette-item' + (idx === activeIndex ? ' active' : '');
          opt.setAttribute('role', 'option');
          opt.setAttribute('aria-selected', idx === activeIndex ? 'true' : 'false');

          const labelSpan = document.createElement('span');
          labelSpan.className = 'cmd-palette-label';
          renderHighlightedLabel(labelSpan, item.label, scored[idx] ? scored[idx].ranges : null);
          opt.appendChild(labelSpan);

          if (item.hint) {
            const hintSpan = document.createElement('span');
            hintSpan.className = 'cmd-palette-hint muted';
            hintSpan.textContent = item.hint;
            opt.appendChild(hintSpan);
          }

          opt.addEventListener('mouseenter', () => {
            activeIndex = idx;
            updateActiveOption();
          });
          opt.addEventListener('click', () => {
            executeItem(item);
          });
          listEl.appendChild(opt);
        });
        updateActiveOption();
      }

      function updateActiveOption() {
        const opts = listEl.querySelectorAll('[role="option"]');
        opts.forEach((el, idx) => {
          const isAct = idx === activeIndex;
          el.classList.toggle('active', isAct);
          el.setAttribute('aria-selected', isAct ? 'true' : 'false');
          if (isAct) {
            input.setAttribute('aria-activedescendant', el.id);
            el.scrollIntoView({ block: 'nearest' });
          }
        });
      }

      function openPalette() {
        if (dlg.open) return;
        prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        input.value = '';
        activeIndex = 0;
        renderList();
        if (typeof dlg.showModal === 'function') {
          try {
            dlg.showModal();
          } catch {
            dlg.setAttribute('open', '');
          }
        } else {
          dlg.setAttribute('open', '');
        }
        input.setAttribute('aria-expanded', 'true');
        input.focus();
      }

      function closePalette() {
        if (!dlg.open) return;
        if (typeof dlg.close === 'function') {
          try {
            dlg.close();
          } catch {
            dlg.removeAttribute('open');
          }
        } else {
          dlg.removeAttribute('open');
        }
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
        if (prevFocus && document.contains(prevFocus)) {
          prevFocus.focus();
        } else if (triggerBtn) {
          triggerBtn.focus();
        }
        prevFocus = null;
      }

      function executeItem(item) {
        closePalette();
        if (item && typeof item.run === 'function') {
          void Promise.resolve(item.run()).catch((err) => {
            if (typeof window.showToast === 'function') {
              window.showToast('Command failed: ' + (err && err.message ? err.message : String(err)), { type: 'error' });
            }
          });
        }
      }

      function isXtermFocused() {
        if (window.location.pathname !== '/terminal') return false;
        const act = document.activeElement;
        return Boolean(act && act.closest && act.closest('.xterm, .terminal-container, #xterm-container'));
      }

      document.addEventListener('keydown', (e) => {
        if ((e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
          // On /terminal, yield Ctrl+K to xterm.js when the terminal has focus (Cmd+K still opens palette)
          if (e.ctrlKey && !e.metaKey && isXtermFocused()) return;
          e.preventDefault();
          if (dlg.open) closePalette();
          else openPalette();
        }
      });

      input.addEventListener('input', () => {
        activeIndex = 0;
        renderList();
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (visibleItems.length > 0) {
            activeIndex = (activeIndex + 1) % visibleItems.length;
            updateActiveOption();
          }
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (visibleItems.length > 0) {
            activeIndex = (activeIndex - 1 + visibleItems.length) % visibleItems.length;
            updateActiveOption();
          }
        } else if (e.key === 'Home') {
          e.preventDefault();
          activeIndex = 0;
          updateActiveOption();
        } else if (e.key === 'End') {
          e.preventDefault();
          activeIndex = Math.max(0, visibleItems.length - 1);
          updateActiveOption();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const chosen = visibleItems[activeIndex];
          if (chosen) executeItem(chosen);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closePalette();
        }
      });

      dlg.addEventListener('cancel', (e) => {
        e.preventDefault();
        closePalette();
      });
      dlg.addEventListener('click', (e) => {
        if (e.target === dlg) closePalette();
      });
      if (triggerBtn) triggerBtn.addEventListener('click', openPalette);
      if (closeBtn) closeBtn.addEventListener('click', closePalette);

      window.addEventListener('lmcp:approvals-updated', () => {
        if (dlg.open) renderList();
      });
      window.lmcpOpenCommandPalette = openPalette;
    })();
  </script>`;
}
