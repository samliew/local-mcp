// @ts-nocheck
/* Extracted from src/shared/dashboard-ui.js and bundled by scripts/build-assets.mjs */

(() => {
  let state = null;
  let auditEntries = [];
  let lastSetupKey = '';
  let lastSyntheticToolsKey = '';
  let lastBrowserToolsKey = '';
  let lastBrowserTracesKey = '';
  let lastBrowserSessionsKey = '';
  const autoSaveTimers = {};

  const $ = (id) => document.getElementById(id);
  const BRIDGE_EXT_URL =
    'https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm';

  function getSetupSteps() {
    const pw = state?.playwright || {};
    const isExtension = pw.browserMode === 'extension';
    const agentReady = Boolean(state?.agent?.available);

    return [
      {
        id: 'install_extension',
        title: '1. Bridge Extension or Profile',
        descriptionHtml: isExtension
          ? 'Bridge extension is active (<span class="mono">extension</span> mode), reusing your Chrome/Edge logins.'
          : 'Install the <strong>Bridge Extension</strong> and click <strong>Restart Browser</strong> to reuse logins, or keep the managed browser window.',
        actionHtml:
          (isExtension
            ? ''
            : '<a class="btn" href="' +
              BRIDGE_EXT_URL +
              '" target="_blank" rel="noopener noreferrer">Open Web Store ↗</a>') +
          '<button type="button" class="btn" data-setup-action="restart-pw" data-tooltip="Restart the browser engine to detect the Bridge extension.">Restart Browser</button>',
        autoDone: isExtension,
      },
      {
        id: 'configure_guardrails',
        title: '2. Review Security Settings',
        descriptionHtml:
          'Check <strong>Read-Only Mode</strong>, <strong>Block Internal Network URLs</strong>, <strong>Blocked / Allowed Domains</strong>, <strong>Require Approval for High-Risk Actions</strong>, and <strong>Extension Token</strong>.',
        actionHtml:
          '<a class="btn" href="#sec-security" data-tooltip="Jump to Security Settings.">Security Settings</a>',
        autoDone: false,
      },
      {
        id: 'browser_connect_agent',
        title: '3. Task Agent & Connect AI Services',
        descriptionHtml:
          'Set <strong>Task Agent</strong> priority (configure AI providers on Shared) and connect your AI services via <span class="mono">/mcp</span> in <strong>Connection</strong>.',
        actionHtml:
          '<a class="btn" href="#sec-agent" data-tooltip="Jump to Browser Task Agent settings.">Task Agent</a>' +
          '<a class="btn" href="/#sec-shared-providers" data-tooltip="Configure local and cloud AI providers on Shared.">AI Providers</a>' +
          '<a class="btn" href="/#sec-shared-connector" data-tooltip="Open Shared Connection links and setup snippets.">Connection</a>',
        autoDone: agentReady,
      },
    ];
  }

  const showToast = (msg, opts) => {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, opts);
      return;
    }
    const el = $('toast');
    if (el) el.textContent = String(msg ?? '');
  };

  function isPageSetupDismissed(s) {
    const pages = s && s.dashboardSetupDismissedPages;
    if (pages && typeof pages === 'object' && Object.prototype.hasOwnProperty.call(pages, 'browser')) {
      return Boolean(pages.browser);
    }
    return Boolean(s && s.dashboardSetupDismissed);
  }

  function renderSetupGuide() {
    const s = state?.settings || {};
    const dismissed = isPageSetupDismissed(s);
    const setupCard = $('sec-setup');
    setupCard.classList.toggle('hidden', dismissed);
    const reopenBtn = $('btn-reopen-setup');
    if (reopenBtn) reopenBtn.classList.toggle('hidden', !dismissed);
    const stepStates = s.dashboardSetupSteps || {};
    const steps = getSetupSteps();
    const resolved = steps.map((st) => {
      const manual = stepStates[st.id];
      const done = manual === 'done' ? true : manual === 'pending' ? false : Boolean(st.autoDone);
      return { ...st, done };
    });
    const doneCount = resolved.filter((st) => st.done).length;
    $('setup-progress').textContent = doneCount + ' / ' + resolved.length;

    const pw = state?.playwright || {};
    const host = $('setup-steps-list');
    const sig = JSON.stringify({
      dismissed,
      stepStates,
      pwMode: pw.browserMode || '',
      agentAvail: Boolean(state?.agent?.available),
    });
    if (sig === lastSetupKey && host.children.length > 0) return;
    lastSetupKey = sig;

    host.innerHTML = resolved
      .map((st) => {
        return (
          '<div class="setup-step' +
          (st.done ? ' done' : '') +
          '" data-step-card="' +
          escapeHtml(st.id) +
          '">' +
          '<div>' +
          '<div class="setup-step-title"><span>' +
          escapeHtml(st.title) +
          '</span>' +
          (st.done ? '<span class="pill ok">Done</span>' : '') +
          '</div>' +
          '<p class="field-desc">' +
          st.descriptionHtml +
          '</p>' +
          '</div>' +
          '<div class="setup-step-actions">' +
          st.actionHtml +
          '<button type="button" class="btn ' +
          (st.done ? '' : 'success') +
          '" data-setup-step="' +
          escapeHtml(st.id) +
          '" data-setup-val="' +
          (st.done ? 'pending' : 'done') +
          '" data-tooltip="' +
          (st.done ? 'Mark this setup step as pending.' : 'Mark this setup step as done.') +
          '">' +
          (st.done ? 'Undo' : 'Done') +
          '</button>' +
          '</div>' +
          '</div>'
        );
      })
      .join('');

    host.querySelectorAll('button[data-setup-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-setup-step');
        const val = btn.getAttribute('data-setup-val');
        if (!id || !val) return;
        void saveSettingPatch({ dashboardSetupSteps: { [id]: val } }, null);
      });
    });

    host.querySelectorAll('button[data-setup-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.getAttribute('data-setup-action');
        if (action === 'restart-pw') {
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
        }
      });
    });
  }

  $('btn-dismiss-setup').addEventListener('click', () => {
    void saveSettingPatch(
      { dashboardSetupDismissedPages: { browser: true } },
      'Setup Guide hidden (re-open anytime from header)'
    );
  });

  $('btn-reopen-setup')?.addEventListener('click', () => {
    void saveSettingPatch({ dashboardSetupDismissedPages: { browser: false } }, 'Setup Guide reopened');
  });

  function syncCollapsedSections() {
    const collapsedMap = state?.settings?.dashboardCollapsedSections || {};
    if (typeof window.lmcpInitCollapsibleSections === 'function') {
      window.lmcpInitCollapsibleSections(collapsedMap);
    }
  }

  const escapeHtml = (str) => window.escapeHtml(str);

  const browserToolDescriptions = {
    browser_app_decide_approval: 'Approves or denies a pending browser action from the Monitor panel.',
    browser_app_get_screenshot: 'Loads a captured screenshot for display inside the Browser Monitor panel.',
    browser_app_get_state: 'Reads live browser status, recent activity, and pending approvals for the Monitor panel.',
    browser_app_set_read_only: 'Switches Browser Read-Only Mode on or off from the Monitor panel.',
    browser_batch_steps: 'Runs several browser actions in a row in a single call to save time.',
    browser_click: 'Clicks a button, link, or other element on the current web page.',
    browser_close: 'Closes the current browser page or session.',
    browser_console_messages: 'Reads messages and errors logged by the web page console.',
    browser_drag: 'Drags one element on the page and drops it onto another.',
    browser_evaluate: 'Runs custom JavaScript code inside the open web page and returns the result.',
    browser_extract: 'Pulls structured text or data fields out of the current web page.',
    browser_file_upload: 'Uploads one or more local files to a file picker on the web page.',
    browser_fill_form: 'Fills in multiple form fields on the page at once.',
    browser_handle_dialog: 'Accepts or dismisses a browser alert, confirm, or prompt popup.',
    browser_hover: 'Moves the mouse cursor over an element without clicking it.',
    browser_inspect_page: 'Summarizes the current page structure, visible text, and interactive controls.',
    browser_install: 'Installs the browser engine needed for Local Browser automation.',
    browser_mouse_click_xy: 'Clicks at exact horizontal and vertical pixel coordinates on the page.',
    browser_mouse_drag_xy: 'Drags the mouse between two exact pixel coordinate points on the page.',
    browser_mouse_move_xy: 'Moves the mouse cursor to exact pixel coordinates on the page.',
    browser_navigate: 'Opens a web address (URL) in the current browser tab.',
    browser_navigate_back: 'Goes back to the previous page in the browser tab history.',
    browser_navigate_forward: 'Goes forward to the next page in the browser tab history.',
    browser_network_requests: 'Lists recent web requests made by the page along with their status codes.',
    browser_open_monitor: 'Opens the live Browser Monitor panel inside the chat.',
    browser_pdf_save: 'Saves the current web page as a PDF file.',
    browser_read_article: 'Extracts the main article from the page as clean Markdown or plain text.',
    browser_press_key: 'Presses a keyboard key or shortcut such as Enter, Escape, or Tab.',
    browser_resize: 'Changes the browser window width and height.',
    browser_run_code: 'Runs a short Playwright script directly against the active browser page.',
    browser_run_task: 'Hands a high-level web task to the built-in browser agent to complete step by step.',
    browser_scroll_capture: 'Scrolls down a page and captures content or screenshots along the way.',
    browser_session_close: 'Closes a named browser session handle and cleans up its isolated state.',
    browser_session_list: 'Lists active explicit browser sessions with mode, tab count, and last active time.',
    browser_session_new: 'Creates a named or UUID browser session handle for isolated parallel workflows.',
    browser_select_option: 'Chooses an option from a dropdown menu on the page.',
    browser_snapshot: 'Captures a clean accessibility outline of the page so the AI can read and target elements.',
    browser_tab_list: 'Lists all open browser tabs with their titles and URLs.',
    browser_tab_select: 'Switches focus to a specific open browser tab.',
    browser_tabs: 'Lists, opens, switches, or closes tabs in the browser.',
    browser_take_screenshot: 'Takes a screenshot image of the current browser page or element.',
    browser_task: 'Runs a guided multi-step task inside the browser.',
    browser_type: 'Types text into an input field or editable box on the page.',
    browser_wait_for: 'Waits until specific text appears, disappears, or a short delay passes.',
  };

  function renderToolTogglesHtml(
    registeredTools,
    disabledTools,
    readOnly,
    blockedTools = [],
    groups = [
      { key: 'read', label: 'Read' },
      { key: 'write', label: 'Write' },
    ],
    options = {}
  ) {
    const disabledSet = new Set(disabledTools);
    const blockedSet = new Set(blockedTools);
    const opts = options && typeof options === 'object' ? options : {};
    const descs = opts.descriptions && typeof opts.descriptions === 'object' ? opts.descriptions : null;
    const blockedReasons = opts.blockedReasons && typeof opts.blockedReasons === 'object' ? opts.blockedReasons : null;
    const groupsHtml = groups
      .map((g) => {
        const items = registeredTools
          .filter((t) => (t.category || 'read') === g.key)
          .sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));
        if (items.length === 0) return '';
        let toggleableCount = 0;
        let toggleableEnabledCount = 0;
        const chips = items
          .map((t) => {
            const blocked = (readOnly && g.key !== 'read' && !t.readOnlyAllowed) || blockedSet.has(t.name);
            const enabled = !disabledSet.has(t.name) && !blocked;
            if (!blocked) {
              toggleableCount += 1;
              if (enabled) toggleableEnabledCount += 1;
            }
            const desc = (descs && descs[t.name]) || t.description || '';
            let reason = '';
            if (!enabled) {
              if (blockedSet.has(t.name)) {
                reason = (blockedReasons && blockedReasons[t.name]) || 'Disabled by service security policy.';
              } else if (readOnly && g.key !== 'read' && !t.readOnlyAllowed) {
                reason = opts.globalReadOnly
                  ? 'Disabled while Global Read-Only Mode is ON.'
                  : 'Disabled while Service Read-Only Mode is ON.';
              } else if (disabledSet.has(t.name)) {
                reason = 'Turned off manually in Per-Tool Access.';
              }
            }
            const tooltip = desc && reason ? desc + ' ' + reason : reason || desc;
            const tooltipAttr = tooltip ? ` data-tooltip="${escapeHtml(tooltip)}"` : '';
            const roAllowedAttr = g.key === 'read' || t.readOnlyAllowed ? ' data-ro-allowed="true"' : '';
            return `<label class="pill tool-toggle-item${!enabled ? ' disabled' : ''}${blocked ? '' : ' cursor-pointer'}"${tooltipAttr}>
            <span class="switch switch-sm"><input type="checkbox" role="switch" class="w-auto" aria-label="Enable ${escapeHtml(t.name)}" data-action="toggle-tool" data-group="${escapeHtml(g.key)}"${roAllowedAttr} data-tool="${escapeHtml(t.name)}" ${enabled ? 'checked' : ''} ${blocked ? 'disabled' : ''} /><span class="slider"></span></span>
            <span class="mono">${escapeHtml(t.name)}</span>
          </label>`;
          })
          .join('\n');
        const allBlocked = toggleableCount === 0;
        const allToggleableEnabled = !allBlocked && toggleableEnabledCount === toggleableCount;
        const isPartial = !allBlocked && toggleableEnabledCount > 0 && toggleableEnabledCount < toggleableCount;
        const groupTooltip = allBlocked
          ? 'All tools in this group are locked by service security policy.'
          : allToggleableEnabled
            ? 'Disable all unlocked tools in ' + g.label + '.'
            : 'Enable all unlocked tools in ' + g.label + '.';
        return `<div class="subpanel" data-tool-group="${escapeHtml(g.key)}">
        <div class="subpanel-title subpanel-title-toggle">
          <span>${escapeHtml(g.label)} (${items.length})</span>
          <label class="tool-group-toggle${allBlocked ? ' disabled' : ' cursor-pointer'}" data-tooltip="${escapeHtml(groupTooltip)}">
            <span class="switch switch-sm"><input type="checkbox" role="switch" class="w-auto" aria-label="Toggle all ${escapeHtml(g.label)} tools" data-action="toggle-tool-group" data-group="${escapeHtml(g.key)}" data-indeterminate="${isPartial ? 'true' : 'false'}" ${allToggleableEnabled ? 'checked' : ''} ${allBlocked ? 'disabled' : ''} /><span class="slider"></span></span>
          </label>
        </div>
        <div class="tool-toggle-grid">${chips}</div>
      </div>`;
      })
      .filter(Boolean)
      .join('\n');

    return `<div class="mt-12">
    <div class="subpanel-title">Per-Tool Access</div>
    <div class="field-desc">Turn individual tools on or off without restarting the service.</div>
    ${groupsHtml}
  </div>`;
  }

  const fmtBytes = (b) =>
    typeof window.lmcpFmtBytes === 'function' ? window.lmcpFmtBytes(b) : Math.round(Number(b || 0) / 1024) + ' KB';

  function populateSettingsForm() {
    const s = state?.settings;
    if (!s) return;
    const setVal = (id, val) => {
      const el = $(id);
      if (el && document.activeElement !== el) el.value = val;
    };
    const globalRo = Boolean(s.readOnlyMode);
    const browserRo = Boolean(s.services?.browser?.readOnly);
    const roEl = $('set-readonly');
    roEl.checked = browserRo || globalRo;
    roEl.disabled = globalRo;
    if (globalRo) {
      roEl.title = 'Locked ON by Global Read-Only.';
      roEl.setAttribute('data-tooltip', 'Locked ON by Global Read-Only.');
    } else {
      roEl.removeAttribute('title');
      roEl.removeAttribute('data-tooltip');
    }
    const ssrfEl = $('set-ssrf');
    ssrfEl.checked = Boolean(s.blockInternalUrls);
    const approvalEl = $('set-approval');
    approvalEl.checked = Boolean(s.approvalEnabled);
    const browserOpenApi = Boolean(s.services?.browser?.enableOpenApi);
    const openApiCb = $('set-browser-openapi');
    if (openApiCb) openApiCb.checked = browserOpenApi;
    const openApiUrl = state?.urls?.browserOpenApiUrl || '';
    const openApiRow = $('browser-openapi-url-row');
    const maskedEl = $('browser-openapi-url-masked');
    const copyBtn = $('btn-copy-browser-openapi');
    if (openApiRow) {
      openApiRow.hidden = !(browserOpenApi && openApiUrl);
      if (browserOpenApi && openApiUrl) {
        const masked = openApiUrl.replace(
          new RegExp('(/(?:mcp|sse|messages|openapi\\.json)/)([A-Za-z0-9_-]+)'),
          '$1••••••••••••••••'
        );
        if (maskedEl) maskedEl.textContent = masked;
        if (copyBtn) copyBtn.setAttribute('data-copy-text', openApiUrl);
      } else {
        if (maskedEl) maskedEl.textContent = '';
        if (copyBtn) copyBtn.setAttribute('data-copy-text', '');
      }
    }
    $('set-autorestart').checked = Boolean(s.autoRestartPlaywright);
    $('set-session-rec').checked = Boolean(s.sessionRecovery);
    $('set-shot-opt').checked = Boolean(s.screenshotOptimize);
    const caps = (s.services && s.services.browser && s.services.browser.capabilities) || {};
    if ($('set-cap-eval')) $('set-cap-eval').checked = Boolean(caps.eval);
    if ($('set-cap-storage-write')) $('set-cap-storage-write').checked = Boolean(caps.storageWrite);
    if ($('set-cap-upload')) $('set-cap-upload').checked = Boolean(caps.upload);
    if ($('set-cap-all-tabs')) $('set-cap-all-tabs').checked = Boolean(caps.allTabs);
    if ($('set-block-ads')) $('set-block-ads').checked = Boolean(s.blockAdsAndTrackers);
    if ($('set-block-heavy')) $('set-block-heavy').checked = Boolean(s.blockHeavyResourcesInTextMode);
    setVal('set-blocked', (s.blockedDomains || []).join(', '));
    setVal('set-allowed', (s.allowedDomains || []).join(', '));
    setVal('set-adblock-bypass', (s.adBlockBypassDomains || []).join(', '));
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
    const extTokConfigured = Boolean(s.playwrightExtensionTokenConfigured);
    const extTokStatus = $('pw-ext-token-status');
    if (extTokStatus) {
      extTokStatus.textContent = extTokConfigured ? 'SET' : 'NOT SET';
      extTokStatus.classList.toggle('status-set', extTokConfigured);
      extTokStatus.classList.toggle('text-muted', !extTokConfigured);
    }
    const extTokClearBtn = $('btn-clear-pw-ext-token');
    if (extTokClearBtn) {
      extTokClearBtn.hidden = !extTokConfigured;
    }

    const ta = (s.services && s.services.browser && s.services.browser.taskAgent) || {};
    $('set-agent-enabled').checked = (ta.enabled !== undefined ? ta.enabled : s.agentEnabled) !== false;
    $('set-agent-fallback').checked =
      (ta.fallbackEnabled !== undefined ? ta.fallbackEnabled : s.agentFallbackEnabled) !== false;
    $('set-agent-vision').checked =
      (ta.visionFallback !== undefined ? ta.visionFallback : s.agentVisionFallback) !== false;
    setVal('set-humanize-mode', s.humanizeMode || 'careful');
    setVal('set-agent-steps', String(ta.maxSteps || s.agentMaxSteps || 15));
    setVal('set-agent-timeout', String(Math.round((ta.timeoutMs || s.agentTimeoutMs || 120000) / 1000)));
    setVal('set-agent-llm-timeout', String(Math.round((ta.llmTimeoutMs || s.agentLlmTimeoutMs || 30000) / 1000)));
  }

  function collectSecuritySettingsPatch() {
    const splitCsv = (v) =>
      String(v || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const patch = {
      blockInternalUrls: $('set-ssrf').checked,
      approvalEnabled: $('set-approval').checked,
      autoRestartPlaywright: $('set-autorestart').checked,
      sessionRecovery: $('set-session-rec').checked,
      screenshotOptimize: $('set-shot-opt').checked,
      screenshotFormat: $('set-shot-fmt').value,
      screenshotMaxWidth: Number($('set-shot-width').value || 1280),
      screenshotQuality: Number($('set-shot-qual').value || 80),
      blockedDomains: splitCsv($('set-blocked').value),
      allowedDomains: splitCsv($('set-allowed').value),
      blockAdsAndTrackers: Boolean($('set-block-ads')?.checked),
      blockHeavyResourcesInTextMode: Boolean($('set-block-heavy')?.checked),
      adBlockBypassDomains: splitCsv($('set-adblock-bypass')?.value),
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
    patch.services = {
      browser: {
        enableOpenApi: Boolean($('set-browser-openapi')?.checked),
        capabilities: {
          inspect: true,
          interact: !state?.settings?.readOnlyMode && !$('set-readonly').checked,
          eval: Boolean($('set-cap-eval')?.checked),
          storageWrite: Boolean($('set-cap-storage-write')?.checked),
          upload: Boolean($('set-cap-upload')?.checked),
          allTabs: Boolean($('set-cap-all-tabs')?.checked),
        },
        ...(!state?.settings?.readOnlyMode ? { readOnly: $('set-readonly').checked } : {}),
      },
    };
    return patch;
  }

  function collectAgentSettingsPatch() {
    return {
      agentProvider: 'auto',
      humanizeMode: $('set-humanize-mode').value,
      services: {
        browser: {
          taskAgent: {
            enabled: $('set-agent-enabled').checked,
            fallbackEnabled: $('set-agent-fallback').checked,
            visionFallback: $('set-agent-vision').checked,
            maxSteps: Number($('set-agent-steps').value || 15),
            timeoutMs: Number($('set-agent-timeout').value || 120) * 1000,
            llmTimeoutMs: Number($('set-agent-llm-timeout').value || 30) * 1000,
          },
        },
      },
    };
  }

  async function saveSettingPatch(patch, successMsg) {
    try {
      const data = await apiPost('/api/settings', patch);
      if (data && data.status) {
        state = data.status;
        renderState();
      } else {
        await loadInitial().catch(() => {
          renderState();
        });
      }
      if (successMsg) showToast(successMsg, { type: 'success' });
      return true;
    } catch (err) {
      showToast('Save failed: ' + err.message, { type: 'error' });
      renderState();
      return false;
    }
  }

  window.lmcpRefreshBrowserStatus = () =>
    loadInitial().catch(() => {
      renderState();
    });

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
        if (el.id === 'set-readonly' && el instanceof HTMLInputElement) {
          if (state?.settings?.readOnlyMode) {
            el.checked = true;
            return;
          }
          const rollback = applyBrowserReadOnlyCard(Boolean(el.checked));
          el.disabled = true;
          void saveSettingPatch(patchFn(), null).then((ok) => {
            el.disabled = Boolean(state?.settings?.readOnlyMode);
            if (!ok) rollback();
          });
          return;
        }
        const prevDisabled = Boolean(el.disabled);
        el.disabled = true;
        void saveSettingPatch(patchFn(), null).finally(() => {
          el.disabled = prevDisabled;
        });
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

  window.lmcpRenderFallbackOrderList = (function () {
    const lastKeys = new Map();
    const esc = (v) =>
      String(v === null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    return function renderFallbackOrderList(opts) {
      const el = document.getElementById(opts.containerId);
      if (!el) return;
      const items = opts.items || [];
      const configuredOrder = opts.configuredOrder || [];
      const itemMap = new Map(items.map((p) => [p.id, p]));
      const enabledOrdered = [];
      const seen = new Set();
      for (const id of configuredOrder) {
        const item = itemMap.get(id);
        if (item && item.enabled && !seen.has(id)) {
          seen.add(id);
          enabledOrdered.push(item);
        }
      }
      for (const item of items) {
        if (item.enabled && !seen.has(item.id)) {
          seen.add(item.id);
          enabledOrdered.push(item);
        }
      }
      const summaryEl = document.getElementById(opts.containerId + '-summary');
      if (summaryEl) {
        if (!enabledOrdered.length) {
          summaryEl.textContent = 'None enabled';
        } else {
          const topNames = enabledOrdered.slice(0, 3).map((p) => p.name);
          const extra = enabledOrdered.length - topNames.length;
          summaryEl.textContent = topNames.join(' → ') + (extra > 0 ? ' (+' + extra + ')' : '');
        }
      }
      const disabledIds = items.filter((p) => !p.enabled).map((p) => p.id);
      const sig = JSON.stringify(enabledOrdered.map((p) => [p.id, p.online, p.configured]));
      if (sig === lastKeys.get(opts.containerId) && el.children.length > 0) return;
      lastKeys.set(opts.containerId, sig);

      if (!enabledOrdered.length) {
        el.innerHTML =
          '<div class="meta">No enabled providers. Enable a provider on the <a href="/">Shared</a> dashboard to include it here.</div>';
        return;
      }

      const activeMoveBtn =
        document.activeElement instanceof HTMLButtonElement && el.contains(document.activeElement)
          ? {
              id: document.activeElement.getAttribute('data-id'),
              dir: document.activeElement.getAttribute('data-move'),
            }
          : null;
      el.innerHTML = enabledOrdered
        .map((p, idx) => {
          const ready = p.kind === 'local' ? p.online : p.configured;
          const dotClass = ready ? 'dot ok' : p.kind === 'local' ? 'dot' : 'dot warn';
          const statusText = ready ? 'Ready' : p.kind === 'local' ? 'Offline' : 'Not configured';
          return (
            '<div class="fallback-item" draggable="true" data-fallback-id="' +
            esc(p.id) +
            '">' +
            '<div class="fallback-item-left">' +
            '<span class="drag-handle" aria-hidden="true">⠿</span>' +
            '<span class="rank-pill">#' +
            (idx + 1) +
            '</span>' +
            '<span class="' +
            dotClass +
            '" title="' +
            esc(statusText) +
            '" aria-label="' +
            esc(statusText) +
            '"></span>' +
            '<span>' +
            esc(p.name) +
            '</span>' +
            '<span class="meta">(' +
            esc(statusText) +
            ')</span>' +
            '</div>' +
            '<div class="fallback-arrows">' +
            '<button type="button" class="btn" data-move="up" data-id="' +
            esc(p.id) +
            '" aria-label="Move ' +
            esc(p.name) +
            ' up"' +
            (idx === 0 ? ' disabled' : '') +
            '><svg class="lmcp-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg></button>' +
            '<button type="button" class="btn" data-move="down" data-id="' +
            esc(p.id) +
            '" aria-label="Move ' +
            esc(p.name) +
            ' down"' +
            (idx === enabledOrdered.length - 1 ? ' disabled' : '') +
            '><svg class="lmcp-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"></line><polyline points="19 12 12 19 5 12"></polyline></svg></button>' +
            '</div>' +
            '</div>'
          );
        })
        .join('');
      if (activeMoveBtn && activeMoveBtn.id && activeMoveBtn.dir) {
        const restored = el.querySelector(
          'button[data-id="' + CSS.escape(activeMoveBtn.id) + '"][data-move="' + CSS.escape(activeMoveBtn.dir) + '"]'
        );
        if (restored instanceof HTMLButtonElement && !restored.disabled) {
          restored.focus();
        } else {
          const alt = el.querySelector('button[data-id="' + CSS.escape(activeMoveBtn.id) + '"]:not(:disabled)');
          if (alt instanceof HTMLButtonElement) alt.focus();
        }
      }

      const persistOrder = async (nextEnabledIds) => {
        const merged = [...nextEnabledIds, ...disabledIds.filter((id) => !nextEnabledIds.includes(id))];
        await opts.onOrderChange(merged);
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
          const srcId = dragSrcId || (ev.dataTransfer && ev.dataTransfer.getData('text/plain'));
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
    };
  })();

  function renderAgentSection() {
    const agent = state?.agent;
    if (!agent) return;

    const settings = state?.settings || {};
    const ta = settings.services?.browser?.taskAgent || {};
    const localOrder = Array.isArray(ta.localFallbackOrder) ? ta.localFallbackOrder : settings.agentLocalFallbackOrder;
    const cloudOrder = Array.isArray(ta.cloudFallbackOrder) ? ta.cloudFallbackOrder : settings.agentCloudFallbackOrder;

    if (typeof window.lmcpRenderFallbackOrderList === 'function') {
      window.lmcpRenderFallbackOrderList({
        containerId: 'local-fallback-order',
        items: agent.localRunners,
        configuredOrder: localOrder,
        onOrderChange: (merged) =>
          saveSettingPatch(
            { services: { browser: { taskAgent: { localFallbackOrder: merged } } } },
            'Updated local fallback order'
          ),
      });
      window.lmcpRenderFallbackOrderList({
        containerId: 'cloud-fallback-order',
        items: agent.cloudProviders,
        configuredOrder: cloudOrder,
        onOrderChange: (merged) =>
          saveSettingPatch(
            { services: { browser: { taskAgent: { cloudFallbackOrder: merged } } } },
            'Updated cloud fallback order'
          ),
      });
    }
  }

  function renderState() {
    if (!state) return;

    renderSetupGuide();
    syncCollapsedSections();
    populateSettingsForm();

    const paused = Boolean(state.proxy?.paused);
    document.getElementById('global-paused-banner')?.classList.toggle('show', paused);

    const s = state.settings || {};
    const globalRo = Boolean(s.readOnlyMode);
    const browserRo = Boolean(s.services?.browser?.readOnly);
    const ro = browserRo || globalRo;
    const roBtn = $('btn-readonly');
    if (roBtn) {
      roBtn.textContent = ro ? 'Read-Only: ON' : 'Read-Only: OFF';
      roBtn.className = ro ? 'btn warn' : 'btn';
      roBtn.disabled = globalRo;
      roBtn.setAttribute('aria-pressed', ro ? 'true' : 'false');
      if (globalRo) {
        roBtn.title = 'Global Read-Only is ON on the Shared Dashboard.';
        roBtn.setAttribute('data-tooltip', 'Global Read-Only is ON on the Shared Dashboard.');
      } else {
        roBtn.removeAttribute('title');
        roBtn.setAttribute(
          'data-tooltip',
          'Toggle Read-Only mode for Local Browser (blocks clicks, typing, uploads, and page scripts).'
        );
      }
    }
    const postureEl = $('browser-sec-posture');
    if (postureEl) {
      const postureLabel = ro ? 'READ-ONLY' : s.approvalEnabled ? 'PROTECTED' : 'STANDARD';
      const postureClass = ro ? 'status-warn' : s.approvalEnabled ? 'status-ok' : 'status-info';
      postureEl.textContent = postureLabel;
      const postureCard = typeof postureEl.closest === 'function' ? postureEl.closest('.overview-card') : null;
      if (postureCard) {
        postureCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
        postureCard.classList.add(postureClass);
      }
    }
    const postureMetaEl = $('browser-sec-meta');
    if (postureMetaEl) {
      postureMetaEl.textContent =
        'Block Internal URLs: ' +
        (s.blockInternalUrls !== false ? 'ON' : 'OFF') +
        ' • Approvals: ' +
        (s.approvalEnabled ? 'ON' : 'OFF');
    }

    const pw = state.playwright || {};
    const browserSvc = (state.services || []).find((sv) => sv.id === 'browser');
    const browserEnabled = browserSvc ? browserSvc.enabled !== false : true;
    const svcStatusEl = $('browser-svc-status');
    if (svcStatusEl) {
      const nextStatusText = state.proxy?.paused
        ? 'STOPPED'
        : !browserEnabled
          ? 'DISABLED'
          : pw.status === 'running'
            ? 'RUNNING'
            : (pw.status || 'running').toUpperCase();
      svcStatusEl.textContent = nextStatusText;
      const svcCard = typeof svcStatusEl.closest === 'function' ? svcStatusEl.closest('.overview-card') : null;
      if (svcCard) {
        svcCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
        svcCard.classList.add(
          state.proxy?.paused || pw.status === 'error'
            ? 'status-err'
            : !browserEnabled || (pw.status && pw.status !== 'running')
              ? 'status-warn'
              : 'status-ok'
        );
      }
    }
    const browserRepairBtn = $('btn-browser-self-repair');
    if (browserRepairBtn) {
      const browserUnhealthy = Boolean(
        browserEnabled &&
        ((browserSvc && browserSvc.state !== 'running') ||
          (pw.status && pw.status !== 'running') ||
          browserSvc?.lastError ||
          pw.lastError ||
          pw.error)
      );
      browserRepairBtn.classList.toggle('warn', browserUnhealthy);
    }
    const browserToggleBtn = $('btn-browser-toggle');
    if (browserToggleBtn) {
      const verb = browserEnabled ? 'Disable' : 'Enable';
      const labelSpan = browserToggleBtn.querySelector('.btn-label-hide-sm');
      if (labelSpan) labelSpan.textContent = verb;
      else browserToggleBtn.textContent = verb;
      browserToggleBtn.setAttribute('aria-label', verb + ' Local Browser');
      browserToggleBtn.setAttribute('data-tooltip', verb + ' Local Browser');
      browserToggleBtn.classList.toggle('btn-danger-hover', browserEnabled);
      browserToggleBtn.classList.remove('danger');
      browserToggleBtn.setAttribute('data-enabled', browserEnabled ? 'false' : 'true');
      browserToggleBtn.setAttribute('aria-pressed', browserEnabled ? 'true' : 'false');
    }
    $('pw-status').textContent = (pw.status || 'unknown').toUpperCase();
    $('pw-meta').textContent =
      '127.0.0.1:' +
      (pw.port || '—') +
      ' • engine: ' +
      (pw.browserEngine || 'chrome') +
      ' • mode: ' +
      (pw.browserMode || '—') +
      (pw.pid ? ' • PID ' + pw.pid : '') +
      (pw.restartCount ? ' • restarts: ' + pw.restartCount : '');
    const pwNote = $('pw-mode-note');
    if (pwNote) {
      if (pw.browserMode === 'extension') {
        pwNote.textContent = 'Bridge extension detected — attaching to your active Chrome/Edge session.';
      } else if (pw.browserMode === 'cdp') {
        pwNote.textContent =
          'Attached via CDP (' +
          (pw.cdpEndpoint || 'external') +
          '). Stopping local-mcp will not close your browser. Chrome 136+ requires a non-default --user-data-dir (e.g. ~/.local-mcp/chrome-cdp-profile).';
      } else if (pw.browserMode === 'profile') {
        pwNote.textContent =
          'Managed ' +
          (pw.browserEngine || 'chrome') +
          ' window (engine-namespaced profile). Install Bridge extension on Chrome/Edge to reuse existing logins.';
      } else {
        pwNote.textContent =
          'Auto-detects the Playwright MCP Bridge extension; falls back to a managed browser window if not installed.';
      }
    }
    const engSel = $('pw-engine-select');
    const activeEngine = (state.settings && state.settings.browserEngine) || pw.browserEngine || 'chrome';
    if (engSel && document.activeElement !== engSel) engSel.value = activeEngine;
    const stealthSel = $('pw-stealth-select');
    if (stealthSel && document.activeElement !== stealthSel && state.settings) {
      stealthSel.value = state.settings.stealthPreset || 'standard';
    }
    const profSel = $('pw-profile-select');
    const activeProfile = (state.settings && state.settings.browserProfileName) || 'default';
    const delProfBtn = $('btn-pw-profile-delete');
    if (delProfBtn) delProfBtn.disabled = activeProfile === 'default';
    const modeSel = $('pw-mode-select');
    const activeMode = (state.settings && state.settings.browserMode) || pw.browserMode || 'extension';
    if (modeSel && document.activeElement !== modeSel) modeSel.value = activeMode;
    const cdpRow = $('pw-cdp-row');
    if (cdpRow) cdpRow.hidden = activeMode !== 'cdp';
    const cdpInput = $('pw-cdp-endpoint');
    if (cdpInput instanceof HTMLInputElement && document.activeElement !== cdpInput) {
      cdpInput.value = (state.settings && state.settings.cdpEndpoint) || pw.cdpEndpoint || '';
    }
    const remoteCdpChk = $('pw-allow-remote-cdp');
    if (remoteCdpChk instanceof HTMLInputElement && document.activeElement !== remoteCdpChk && state.settings) {
      remoteCdpChk.checked = Boolean(state.settings.allowRemoteCdp);
    }
    if (profSel && (profSel.getAttribute('data-engine') !== activeEngine || profSel.children.length === 0)) {
      void refreshProfiles(activeEngine);
    } else if (profSel && document.activeElement !== profSel) {
      profSel.value = activeProfile;
    }
    const stSel = $('pw-storage-state-select');
    if (stSel && (stSel.getAttribute('data-engine') !== activeEngine || stSel.getAttribute('data-loaded') !== '1')) {
      void refreshStorageStates(activeEngine);
    } else if (stSel && document.activeElement !== stSel) {
      const activeStorage = (state.settings && state.settings.storageStateName) || '';
      stSel.value = activeStorage;
      const expBtn = $('btn-pw-storage-state-export');
      const delStBtn = $('btn-pw-storage-state-delete');
      if (expBtn) expBtn.disabled = !activeStorage;
      if (delStBtn) delStBtn.disabled = !activeStorage;
    }
    const installBridgeBtn = $('btn-install-bridge');
    if (installBridgeBtn) {
      const isInstalled = pw.browserMode === 'extension';
      installBridgeBtn.hidden = isInstalled;
      installBridgeBtn.style.display = isInstalled ? 'none' : '';
    }

    const tel = state.telemetry || {};
    const totalReqs = tel.totalRequests !== null ? tel.totalRequests : tel.sampleCount || 0;
    $('tel-total-requests').textContent = String(totalReqs);
    $('tel-outcomes').textContent =
      'Allowed: ' +
      (tel.allowedCount || 0) +
      ' • Err: ' +
      (tel.errorCount || 0) +
      ' • Blk: ' +
      (tel.blockedCount || 0) +
      ' • 429: ' +
      (tel.rateLimitedCount || 0);
    $('tel-latency').textContent = tel.sampleCount ? tel.p50Ms + 'ms / ' + tel.p95Ms + 'ms' : '—';
    $('tel-stability').textContent =
      'Cancelled: ' +
      (tel.cancelledRequests || 0) +
      ' • Restarts: ' +
      ((state.playwright && state.playwright.restartCount) || 0);
    $('tel-mcp-sessions').textContent = ((state.proxy && state.proxy.activeSessions) || 0) + ' active';
    $('tel-mcp-sessions-detail').textContent = 'Auto-recovered: ' + (tel.sessionsRecovered || 0);
    $('tel-saved').textContent = fmtBytes(tel.totalBytesSaved);
    $('tel-saved-detail').textContent =
      'HTTP: ' +
      fmtBytes(tel.httpBytesSaved) +
      ' (' +
      (tel.httpCompressionPct || 0) +
      '%)' +
      ' • Shots: ' +
      (tel.screenshotCount || 0) +
      ' (' +
      fmtBytes(tel.screenshotBytesSaved) +
      (tel.screenshotCompressionPct ? ', ' + tel.screenshotCompressionPct + '%' : '') +
      ')' +
      ' • Diffs: ' +
      (tel.snapshotDiffHits || 0) +
      ' (' +
      (tel.diffHitRate || 0) +
      '%, ' +
      (tel.charsSaved || tel.snapshotCharsSaved || 0) +
      ' chars)';
    $('tel-agent').textContent = (tel.agentRuns || 0) + ' runs';
    $('tel-agent-detail').textContent =
      'Fast: ' +
      (tel.agentFastPathHits || 0) +
      ' • Recipe: ' +
      (tel.agentRecipeHits || 0) +
      ' • LLM: ' +
      (tel.agentLlmCalls || 0) +
      ' • Vis: ' +
      (tel.agentVisionFallbacks || 0) +
      ' • H/O: ' +
      ((tel.agentHandoffs || 0) + (tel.agentTimeouts || 0));
    const tools = (tel.topTools || []).slice(0, 3);
    const telToolsEl = $('tel-tools');
    if (telToolsEl) {
      if (tools.length) {
        telToolsEl.textContent = tools.map((t) => t.tool).join(', ');
      } else {
        const emptyMeta = document.createElement('span');
        emptyMeta.className = 'meta';
        emptyMeta.textContent = 'No tool calls yet';
        telToolsEl.replaceChildren(emptyMeta);
      }
    }

    if (Array.isArray(state.screenshots) && typeof window.dispatchEvent === 'function') {
      const detail = { serviceId: 'browser', screenshots: state.screenshots };
      window.dispatchEvent(
        typeof CustomEvent === 'function'
          ? new CustomEvent('lmcp:screenshots-sync', { detail })
          : { type: 'lmcp:screenshots-sync', detail }
      );
    }

    renderAgentSection();
    renderSyntheticTools();
    renderBrowserToolToggles();
    void refreshRecentBrowserTraces();
    void refreshActiveBrowserSessions();
  }

  async function refreshActiveBrowserSessions() {
    const host = $('browser-active-sessions');
    if (!host) return;
    try {
      const r = await fetch('/api/browser/sessions', { credentials: 'same-origin' });
      if (!r.ok) return;
      const data = await r.json();
      const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
      const key = sessions.map((s) => `${s.sessionId}:${s.mode}:${s.tabCount}:${s.lastActiveAt}`).join('|');
      if (key === lastBrowserSessionsKey && host.children.length > 0) return;
      lastBrowserSessionsKey = key;
      host.replaceChildren();
      if (!sessions.length) {
        const empty = document.createElement('span');
        empty.className = 'meta';
        empty.textContent = 'No active browser sessions.';
        host.appendChild(empty);
        return;
      }
      for (const s of sessions) {
        const row = document.createElement('div');
        row.className = 'row mt-8';
        row.style.justifyContent = 'space-between';
        row.style.gap = '8px';
        row.style.flexWrap = 'wrap';
        const info = document.createElement('span');
        info.className = 'mono';
        info.textContent = `${s.sessionId} • ${s.mode} • ${s.tabCount || 0} tab(s) • ${s.lastActiveAt || ''}`;
        row.appendChild(info);
        if (s.sessionId !== 'default') {
          const btnClose = document.createElement('button');
          btnClose.type = 'button';
          btnClose.className = 'btn';
          btnClose.textContent = 'Close';
          btnClose.addEventListener('click', async () => {
            btnClose.disabled = true;
            try {
              await apiPost('/api/browser/sessions/close', { sessionId: s.sessionId });
              showToast('Closed session "' + s.sessionId + '"', { type: 'success' });
              lastBrowserSessionsKey = '';
              await refreshActiveBrowserSessions();
            } catch (err) {
              showToast('Close session failed: ' + err.message, { type: 'error' });
              btnClose.disabled = false;
            }
          });
          row.appendChild(btnClose);
        }
        host.appendChild(row);
      }
    } catch {
      // Non-fatal session fetch failure
    }
  }

  async function refreshRecentBrowserTraces() {
    const host = $('browser-recent-traces');
    if (!host) return;
    try {
      const r = await fetch('/api/browser/traces', { credentials: 'same-origin' });
      if (!r.ok) return;
      const data = await r.json();
      const traces = Array.isArray(data?.traces) ? data.traces : [];
      const key = traces.map((t) => `${t.traceId}:${t.status}:${(t.steps || []).length}`).join('|');
      if (key === lastBrowserTracesKey && host.children.length > 0) return;
      lastBrowserTracesKey = key;
      host.replaceChildren();
      if (!traces.length) {
        const empty = document.createElement('span');
        empty.className = 'meta';
        empty.textContent = 'No completed task traces captured yet.';
        host.appendChild(empty);
        return;
      }
      const previewEl = $('browser-trace-export-preview');
      for (const t of traces.slice(0, 8)) {
        const row = document.createElement('div');
        row.className = 'row mt-8';
        row.style.justifyContent = 'space-between';
        row.style.gap = '8px';
        row.style.flexWrap = 'wrap';
        const info = document.createElement('span');
        info.className = 'mono';
        info.textContent = `${t.status || 'ok'} • ${(t.steps || []).length} steps • ${t.task || t.traceId}`;
        const actions = document.createElement('span');
        actions.className = 'row';
        actions.style.gap = '6px';
        const btnRecipe = document.createElement('button');
        btnRecipe.type = 'button';
        btnRecipe.className = 'btn';
        btnRecipe.textContent = 'Export as Recipe';
        btnRecipe.disabled = t.status !== 'completed';
        btnRecipe.addEventListener('click', async () => {
          btnRecipe.disabled = true;
          try {
            const exported = await apiPost('/api/browser/traces/export-recipe', { traceId: t.traceId });
            if (previewEl) {
              previewEl.hidden = false;
              previewEl.textContent = JSON.stringify(exported, null, 2);
            }
            showToast('Exported recipe "' + (exported.id || t.traceId) + '"', { type: 'success' });
          } catch (err) {
            showToast('Export recipe failed: ' + err.message, { type: 'error' });
          } finally {
            btnRecipe.disabled = t.status !== 'completed';
          }
        });
        const btnYaml = document.createElement('button');
        btnYaml.type = 'button';
        btnYaml.className = 'btn';
        btnYaml.textContent = 'Export to Automation YAML';
        btnYaml.disabled = t.status !== 'completed';
        btnYaml.addEventListener('click', async () => {
          btnYaml.disabled = true;
          try {
            const exported = await apiPost('/api/browser/traces/export-yaml', { traceId: t.traceId });
            if (previewEl) {
              previewEl.hidden = false;
              previewEl.textContent = exported.yaml || '';
            }
            showToast('Exported Automation YAML for "' + (t.task || t.traceId) + '"', { type: 'success' });
          } catch (err) {
            showToast('Export YAML failed: ' + err.message, { type: 'error' });
          } finally {
            btnYaml.disabled = t.status !== 'completed';
          }
        });
        actions.append(btnRecipe, btnYaml);
        row.append(info, actions);
        host.appendChild(row);
      }
    } catch {
      // Non-fatal trace fetch failure
    }
  }

  function renderBrowserToolToggles() {
    const host = $('browser-tool-toggles');
    if (!host) return;
    const tools = Array.isArray(state?.browserTools) ? state.browserTools : [];
    const disabledList = Array.isArray(state?.settings?.services?.browser?.disabledTools)
      ? state.settings.services.browser.disabledTools
      : [];
    const globalReadOnly = Boolean(state?.settings?.readOnlyMode);
    const readOnly = Boolean(globalReadOnly || state?.settings?.services?.browser?.readOnly);
    const sig = JSON.stringify({ tools, disabledList, readOnly, globalReadOnly });
    if (sig === lastBrowserToolsKey && (tools.length === 0 || host.children.length > 0)) return;
    lastBrowserToolsKey = sig;
    if (!tools.length) {
      host.replaceChildren();
      return;
    }
    host.innerHTML = renderToolTogglesHtml(
      tools,
      disabledList,
      readOnly,
      [],
      [
        { key: 'read', label: 'Read' },
        { key: 'write', label: 'Write' },
        { key: 'combo', label: 'Combo' },
        { key: 'agent', label: 'Task Agent' },
        { key: 'app', label: 'Interactive UI' },
      ],
      {
        globalReadOnly,
        descriptions: browserToolDescriptions,
      }
    );
    host.querySelectorAll('input[data-action="toggle-tool-group"]').forEach((cb) => {
      if (cb instanceof HTMLInputElement) {
        cb.indeterminate = cb.getAttribute('data-indeterminate') === 'true';
      }
    });
  }

  let toolToggleChain = Promise.resolve();
  function syncGroupCheckboxFromDom(panel) {
    if (!panel) return;
    const groupCb = panel.querySelector('input[data-action="toggle-tool-group"]');
    if (!(groupCb instanceof HTMLInputElement)) return;
    const childCbs = Array.from(panel.querySelectorAll('input[data-action="toggle-tool"][data-tool]')).filter(
      (cb) => cb instanceof HTMLInputElement && !cb.disabled
    );
    if (childCbs.length === 0) return;
    const checkedCount = childCbs.filter((cb) => cb.checked).length;
    groupCb.checked = checkedCount === childCbs.length;
    groupCb.indeterminate = checkedCount > 0 && checkedCount < childCbs.length;
  }

  $('browser-tool-toggles')?.addEventListener('change', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement)) return;
    const action = target.getAttribute('data-action');
    if (action === 'toggle-tool') {
      const tool = target.getAttribute('data-tool');
      if (!tool) return;
      const nextChecked = target.checked;
      const itemLabel = target.closest('.tool-toggle-item');
      if (itemLabel) itemLabel.classList.toggle('disabled', !nextChecked);
      syncGroupCheckboxFromDom(target.closest('.subpanel[data-tool-group]'));
      toolToggleChain = toolToggleChain.then(async () => {
        const baseDisabled = Array.isArray(state?.settings?.services?.browser?.disabledTools)
          ? [...state.settings.services.browser.disabledTools]
          : [];
        const nextSet = new Set(baseDisabled);
        if (nextChecked) nextSet.delete(tool);
        else nextSet.add(tool);
        const nextDisabled = Array.from(nextSet);
        const ok = await saveSettingPatch(
          { services: { browser: { disabledTools: nextDisabled } } },
          (nextChecked ? 'Enabled ' : 'Disabled ') + tool
        );
        if (ok) {
          if (state?.settings?.services?.browser) {
            state.settings.services.browser.disabledTools = nextDisabled;
          }
        } else {
          lastBrowserToolsKey = '';
          renderBrowserToolToggles();
        }
      });
      return;
    }
    if (action === 'toggle-tool-group') {
      const panel = target.closest('.subpanel[data-tool-group]');
      if (!panel) return;
      const nextChecked = target.checked;
      target.indeterminate = false;
      const childCbs = Array.from(panel.querySelectorAll('input[data-action="toggle-tool"][data-tool]')).filter(
        (cb) => cb instanceof HTMLInputElement && !cb.disabled
      );
      if (childCbs.length === 0) return;
      const toolNames = [];
      for (const cb of childCbs) {
        cb.checked = nextChecked;
        const itemLabel = cb.closest('.tool-toggle-item');
        if (itemLabel) itemLabel.classList.toggle('disabled', !nextChecked);
        const tn = cb.getAttribute('data-tool');
        if (tn) toolNames.push(tn);
      }
      const grpLabel = target.getAttribute('data-group') || 'group';
      const prevTargetDisabled = target.disabled;
      target.disabled = true;
      for (const cb of childCbs) cb.disabled = true;
      toolToggleChain = toolToggleChain.then(async () => {
        try {
          const baseDisabled = Array.isArray(state?.settings?.services?.browser?.disabledTools)
            ? [...state.settings.services.browser.disabledTools]
            : [];
          const nextSet = new Set(baseDisabled);
          for (const tn of toolNames) {
            if (nextChecked) nextSet.delete(tn);
            else nextSet.add(tn);
          }
          const nextDisabled = Array.from(nextSet);
          const ok = await saveSettingPatch(
            { services: { browser: { disabledTools: nextDisabled } } },
            (nextChecked ? 'Enabled all ' : 'Disabled all ') + grpLabel + ' tools'
          );
          if (ok) {
            if (state?.settings?.services?.browser) {
              state.settings.services.browser.disabledTools = nextDisabled;
            }
          } else {
            lastBrowserToolsKey = '';
            renderBrowserToolToggles();
          }
        } finally {
          const isReadOnlyNow = Boolean(state?.settings?.readOnlyMode || state?.settings?.services?.browser?.readOnly);
          target.disabled = prevTargetDisabled || isReadOnlyNow;
          for (const cb of childCbs) cb.disabled = isReadOnlyNow;
        }
      });
    }
  });

  function renderSyntheticTools() {
    const listEl = $('synthetic-tools-list');
    if (!listEl) return;
    const items = (Array.isArray(state?.syntheticTools) ? state.syntheticTools : []).filter((t) => {
      const cat = String(t?.category || '');
      return cat !== 'app' && cat !== 'operator';
    });
    if (!items.length) {
      if (lastSyntheticToolsKey !== 'empty') {
        lastSyntheticToolsKey = 'empty';
        const waitDiv = document.createElement('div');
        waitDiv.className = 'meta';
        waitDiv.textContent = 'Waiting for status...';
        listEl.replaceChildren(waitDiv);
      }
      return;
    }
    const sortedItems = [...items].sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));
    const sig = JSON.stringify(sortedItems.map((t) => [t.name, t.injected, t.category, t.reason]));
    if (sig === lastSyntheticToolsKey && listEl.children.length > 0) return;
    lastSyntheticToolsKey = sig;
    const typeLabels = { combo: 'Helper', agent: 'Task Agent' };
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap synthetic-tools-table-wrap';
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', 'Extra tools');
    const table = document.createElement('table');
    table.className = 'synthetic-tools-table';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    const thTool = document.createElement('th');
    thTool.scope = 'col';
    thTool.textContent = 'Tool';
    const thType = document.createElement('th');
    thType.scope = 'col';
    thType.className = 'nowrap text-right';
    thType.textContent = 'Type';
    headRow.append(thTool, thType);
    thead.appendChild(headRow);
    const tbody = document.createElement('tbody');
    sortedItems.forEach((t) => {
      const isActive = Boolean(t.injected);
      const typeLabel = typeLabels[String(t.category || '')] || 'Tool';
      const titleText = (t.title ? t.title + ' — ' : '') + (t.reason || (isActive ? 'Active' : 'Inactive'));
      const tr = document.createElement('tr');
      tr.className = 'synthetic-tool-row' + (isActive ? '' : ' excluded');
      tr.tabIndex = 0;
      tr.title = titleText;
      tr.setAttribute('data-tooltip', titleText);
      const tdName = document.createElement('td');
      const nameWrap = document.createElement('span');
      nameWrap.className = 'synthetic-tool-name';
      const dot = document.createElement('span');
      dot.className = isActive ? 'dot ok' : 'dot';
      const labelSpan = document.createElement('span');
      labelSpan.textContent = String(t.name || '');
      nameWrap.append(dot, labelSpan);
      tdName.appendChild(nameWrap);
      const tdType = document.createElement('td');
      tdType.className = 'nowrap text-right';
      const typeSpan = document.createElement('span');
      typeSpan.className = 'muted';
      typeSpan.textContent = typeLabel;
      tdType.appendChild(typeSpan);
      tr.append(tdName, tdType);
      tbody.appendChild(tr);
    });
    table.append(thead, tbody);
    wrap.appendChild(table);
    listEl.replaceChildren(wrap);
  }

  function renderAudit() {
    const filter = $('filter-outcome').value;
    const q = ($('search-audit').value || '').trim().toLowerCase();
    const rows = auditEntries.filter((e) => {
      if (filter !== 'all' && e.outcome !== filter) return false;
      if (!q) return true;
      const hay = [e.toolName, e.rpcMethod, e.argsSummary, e.argsPayload, e.note, e.clientIp, e.path]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
    const tbody = $('audit-tbody');
    if (typeof window.lmcpRenderAuditRows === 'function') {
      window.lmcpRenderAuditRows(tbody, rows, 'No matching audit entries.');
    }
  }

  async function apiPost(path, body) {
    let data;
    if (typeof window.lmcpPostJson === 'function') {
      data = await window.lmcpPostJson(path, body || {});
    } else {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
    }
    if (data && data.status) {
      state = data.status;
      renderState();
    }
    return data;
  }

  let loadInitialSeq = 0;
  async function loadInitial() {
    const seq = ++loadInitialSeq;
    const fetchOpts = { cache: 'no-store' };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(15000);
    }
    const res = await fetch('/api/status', fetchOpts);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const nextState = await res.json();
    if (seq !== loadInitialSeq) return;
    state = nextState;
    auditEntries = state.audit || [];
    renderState();
    renderAudit();
  }

  // eslint-disable-next-line no-unused-vars
  function safeParseEvent(raw) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  let auditRafId = 0;
  function scheduleRenderAudit() {
    if (auditRafId) return;
    auditRafId = requestAnimationFrame(() => {
      auditRafId = 0;
      renderAudit();
    });
  }

  function connectEvents() {
    window.addEventListener('lmcp:reconnected', () => {
      void loadInitial().catch(() => {});
    });
    window.addEventListener('lmcp:entry', (ev) => {
      const entry = ev.detail;
      if (!entry || typeof entry !== 'object') return;
      if (String(entry.transport || '') !== 'browser') return;
      auditEntries.unshift(entry);
      if (auditEntries.length > 500) auditEntries.length = 500;
      scheduleRenderAudit();
    });
    window.addEventListener('lmcp:state', (ev) => {
      const nextState = ev.detail;
      if (!nextState || typeof nextState !== 'object') return;
      state = nextState;
      renderState();
    });
    window.addEventListener('lmcp:cleared', () => {
      auditEntries = [];
      renderAudit();
    });
  }

  function applyBrowserReadOnlyCard(next) {
    const roBtn = $('btn-readonly');
    const roCb = $('set-readonly');
    const postureEl = $('browser-sec-posture');
    const postureCard = postureEl ? postureEl.closest('.overview-card') : null;
    const prevBtnText = roBtn ? roBtn.textContent : null;
    const prevBtnClass = roBtn ? roBtn.className : null;
    const prevBtnPressed = roBtn ? roBtn.getAttribute('aria-pressed') : null;
    const prevCbChecked = roCb instanceof HTMLInputElement ? roCb.checked : null;
    const prevMetricText = postureEl ? postureEl.textContent : null;
    const prevCardClass = postureCard ? postureCard.className : null;
    const writePanel = document.querySelector('#browser-tool-toggles .subpanel[data-tool-group="write"]');
    const prevWriteStates = [];
    if (writePanel) {
      writePanel.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        if (cb instanceof HTMLInputElement) {
          const item = cb.closest('.tool-toggle-item, .tool-group-toggle');
          prevWriteStates.push({
            cb,
            disabled: cb.disabled,
            checked: cb.checked,
            indeterminate: cb.indeterminate,
            item,
            itemDisabled: item ? item.classList.contains('disabled') : false,
          });
          cb.disabled = Boolean(next);
          if (next) cb.checked = false;
          if (item) item.classList.toggle('disabled', Boolean(next));
        }
      });
    }
    const approvalOn = Boolean(state?.settings?.approvalEnabled);
    if (roBtn) {
      roBtn.textContent = next ? 'Read-Only: ON' : 'Read-Only: OFF';
      roBtn.className = next ? 'btn warn' : 'btn';
      roBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
    }
    if (roCb instanceof HTMLInputElement) roCb.checked = Boolean(next);
    if (postureEl) postureEl.textContent = next ? 'READ-ONLY' : approvalOn ? 'PROTECTED' : 'STANDARD';
    if (postureCard) {
      postureCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
      postureCard.classList.add(next ? 'status-warn' : approvalOn ? 'status-ok' : 'status-info');
    }
    return () => {
      if (roBtn && prevBtnText !== null) roBtn.textContent = prevBtnText;
      if (roBtn && prevBtnClass !== null) roBtn.className = prevBtnClass;
      if (roBtn && prevBtnPressed !== null) roBtn.setAttribute('aria-pressed', prevBtnPressed);
      if (roCb instanceof HTMLInputElement && prevCbChecked !== null) roCb.checked = prevCbChecked;
      if (postureEl && prevMetricText !== null) postureEl.textContent = prevMetricText;
      if (postureCard && prevCardClass !== null) postureCard.className = prevCardClass;
      prevWriteStates.forEach(({ cb, disabled, checked, indeterminate, item, itemDisabled }) => {
        cb.disabled = disabled;
        cb.checked = checked;
        cb.indeterminate = Boolean(indeterminate);
        if (item) item.classList.toggle('disabled', itemDisabled);
      });
    };
  }

  $('btn-readonly').addEventListener('click', async () => {
    if (state?.settings?.readOnlyMode) return;
    const btn = $('btn-readonly');
    const next = !state?.settings?.services?.browser?.readOnly;
    const rollback = applyBrowserReadOnlyCard(next);
    if (btn) btn.disabled = true;
    try {
      const ok = await saveSettingPatch(
        { services: { browser: { readOnly: next } } },
        next ? 'Read-Only Mode ON' : 'Read-Only Mode OFF'
      );
      if (!ok) rollback();
    } finally {
      if (btn) btn.disabled = Boolean(state?.settings?.readOnlyMode);
    }
  });
  $('btn-restart-pw').addEventListener('click', async () => {
    const btn = $('btn-restart-pw');
    const prevDisabled = btn ? btn.disabled : false;
    if (btn) btn.disabled = true;
    try {
      showToast('Restarting browser engine...');
      await apiPost('/api/playwright/restart');
      showToast('Browser engine restarted', { type: 'success' });
    } catch (err) {
      showToast('Restart failed: ' + err.message, { type: 'error' });
    } finally {
      if (btn) btn.disabled = prevDisabled;
    }
  });
  $('btn-browser-toggle').addEventListener('click', async () => {
    const btn = $('btn-browser-toggle');
    const enabled = btn.getAttribute('data-enabled') === 'true';
    const svcStatusEl = $('browser-svc-status');
    const prevStatusText = svcStatusEl ? svcStatusEl.textContent : null;
    const labelSpan = btn.querySelector('.btn-label-hide-sm');
    const prevBtnText = labelSpan ? labelSpan.textContent : btn.textContent;
    const prevAria = btn.getAttribute('aria-label') || '';
    const prevTip = btn.getAttribute('data-tooltip') || '';
    const prevPressed = btn.getAttribute('aria-pressed') || '';
    const statusCard = svcStatusEl ? svcStatusEl.closest('.overview-card') : btn.closest('.overview-card');
    const prevCardClass = statusCard ? statusCard.className : null;
    const prevDanger = btn.classList.contains('danger');
    const prevDangerHover = btn.classList.contains('btn-danger-hover');
    const prevDataEnabled = btn.getAttribute('data-enabled') || '';
    const nextVerb = enabled ? 'Disable' : 'Enable';
    btn.disabled = true;
    if (labelSpan) labelSpan.textContent = nextVerb;
    else btn.textContent = nextVerb;
    btn.setAttribute('aria-label', nextVerb + ' Local Browser');
    btn.setAttribute('data-tooltip', nextVerb + ' Local Browser');
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    btn.classList.toggle('btn-danger-hover', enabled);
    btn.classList.remove('danger');
    btn.setAttribute('data-enabled', enabled ? 'false' : 'true');
    if (svcStatusEl && prevStatusText !== 'STOPPED') {
      svcStatusEl.textContent = enabled ? 'RUNNING' : 'DISABLED';
    }
    if (statusCard && prevStatusText !== 'STOPPED') {
      statusCard.classList.remove('status-ok', 'status-warn', 'status-info', 'status-err');
      if (enabled) statusCard.classList.add('status-ok');
    }
    try {
      const data = await apiPost('/api/services/browser/enable', { enabled });
      if (data && data.status) {
        state = data.status;
        renderState();
      } else {
        await loadInitial();
      }
      showToast((enabled ? 'Enabled' : 'Disabled') + ' Local Browser', { type: 'success' });
    } catch (err) {
      if (statusCard && prevCardClass !== null) statusCard.className = prevCardClass;
      btn.classList.toggle('danger', prevDanger);
      if (labelSpan) labelSpan.textContent = prevBtnText;
      else btn.textContent = prevBtnText;
      if (prevAria) btn.setAttribute('aria-label', prevAria);
      if (prevTip) btn.setAttribute('data-tooltip', prevTip);
      if (prevPressed) btn.setAttribute('aria-pressed', prevPressed);
      btn.classList.toggle('btn-danger-hover', prevDangerHover);
      btn.setAttribute('data-enabled', prevDataEnabled);
      if (svcStatusEl && prevStatusText !== null) svcStatusEl.textContent = prevStatusText;
      showToast('Error: ' + err.message, { type: 'error' });
    } finally {
      btn.disabled = false;
    }
  });
  $('btn-browser-quick-restart').addEventListener('click', async () => {
    const btn = $('btn-browser-quick-restart');
    if (btn) btn.disabled = true;
    try {
      await apiPost('/api/services/browser/restart', { mode: 'quick' });
      showToast('Quick restarted Local Browser', { type: 'success' });
    } catch (err) {
      showToast('Restart failed: ' + err.message, { type: 'error' });
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('btn-browser-full-restart').addEventListener('click', async () => {
    const btn = $('btn-browser-full-restart');
    if (btn) btn.disabled = true;
    try {
      await apiPost('/api/services/browser/restart', { mode: 'full' });
      showToast('Full restarted Local Browser', { type: 'success' });
    } catch (err) {
      showToast('Restart failed: ' + err.message, { type: 'error' });
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  const browserRepairBtnInit = $('btn-browser-self-repair');
  if (browserRepairBtnInit && !browserRepairBtnInit.dataset.lmcpBound) {
    browserRepairBtnInit.dataset.lmcpBound = '1';
    browserRepairBtnInit.addEventListener('click', async () => {
      if (typeof window.lmcpRunSelfRepair === 'function') {
        await window.lmcpRunSelfRepair({
          serviceId: 'browser',
          title: 'Local Browser Self-Repair',
          triggerBtn: browserRepairBtnInit,
          onComplete: () => loadInitial(),
        });
      }
    });
  }
  window.addEventListener('lmcp:request-refresh', () => {
    void loadInitial();
  });
  $('btn-clear-audit').addEventListener('click', async () => {
    const confirmed = await window.lmcpConfirm({
      title: 'Clear Audit Log',
      message: 'Clear all entries from the audit log view?',
      confirmLabel: 'Clear Log',
      cancelLabel: 'Cancel',
      danger: true,
    });
    if (!confirmed) return;
    const btn = $('btn-clear-audit');
    if (btn) btn.disabled = true;
    try {
      await apiPost('/api/audit/clear');
      showToast('Audit view cleared');
    } catch (err) {
      showToast('Error: ' + err.message, { type: 'error' });
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  wireAutoSave('sec-security', collectSecuritySettingsPatch);
  wireAutoSave('sec-agent', collectAgentSettingsPatch);

  $('set-pw-ext-token')?.addEventListener('change', async (ev) => {
    const input = ev.target;
    if (!(input instanceof HTMLInputElement)) return;
    const val = input.value.trim();
    if (!val) return;
    const ok = await saveSettingPatch({ playwrightExtensionToken: val }, 'Playwright extension token saved');
    if (ok) input.value = '';
  });
  $('btn-clear-pw-ext-token')?.addEventListener('click', async () => {
    const confirmed = await window.lmcpConfirm({
      title: 'Clear Extension Token',
      message: 'Clear the saved Playwright extension token?',
      confirmLabel: 'Clear Token',
      cancelLabel: 'Cancel',
      danger: true,
    });
    if (!confirmed) return;
    const btn = $('btn-clear-pw-ext-token');
    if (btn) btn.disabled = true;
    try {
      const input = $('set-pw-ext-token');
      if (input instanceof HTMLInputElement) input.value = '';
      await saveSettingPatch({ playwrightExtensionToken: '' }, 'Playwright extension token cleared');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('filter-outcome').addEventListener('change', renderAudit);
  $('search-audit').addEventListener('input', renderAudit);

  let profilesSeq = 0;
  let profilesInFlightEngine = null;
  let profilesInFlightPromise = null;
  function refreshProfiles(engineOverride) {
    const engSel = $('pw-engine-select');
    const profSel = $('pw-profile-select');
    const delBtn = $('btn-pw-profile-delete');
    if (!profSel) return Promise.resolve();
    const engine = engineOverride || (engSel ? engSel.value : 'chrome');
    if (profilesInFlightPromise && profilesInFlightEngine === engine) {
      return profilesInFlightPromise;
    }
    const seq = ++profilesSeq;
    profilesInFlightEngine = engine;
    const p = (async () => {
      try {
        const fetchOpts = { credentials: 'same-origin', cache: 'no-store' };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          fetchOpts.signal = AbortSignal.timeout(10000);
        }
        const r = await fetch('/api/browser/profiles?engine=' + encodeURIComponent(engine), fetchOpts);
        if (!r.ok) return;
        const data = await r.json();
        if (seq !== profilesSeq) return;
        if (!Array.isArray(data.profiles)) return;
        profSel.setAttribute('data-engine', engine);
        profSel.replaceChildren();
        data.profiles.forEach((pItem) => {
          const opt = document.createElement('option');
          opt.value = pItem.name;
          opt.textContent = pItem.name;
          profSel.appendChild(opt);
        });
        profSel.value = data.activeProfile || 'default';
        if (delBtn) delBtn.disabled = profSel.value === 'default';
      } catch (err) {
        console.warn('[local-mcp] Failed to load browser profiles:', err);
      } finally {
        if (profilesInFlightPromise === p) {
          profilesInFlightPromise = null;
          profilesInFlightEngine = null;
        }
      }
    })();
    profilesInFlightPromise = p;
    return p;
  }

  let storageStatesSeq = 0;
  let storageStatesInFlightEngine = null;
  let storageStatesInFlightPromise = null;
  function refreshStorageStates(engineOverride) {
    const engSel = $('pw-engine-select');
    const stSel = $('pw-storage-state-select');
    const expBtn = $('btn-pw-storage-state-export');
    const delBtn = $('btn-pw-storage-state-delete');
    if (!stSel) return Promise.resolve();
    const engine = engineOverride || (engSel ? engSel.value : 'chrome');
    if (storageStatesInFlightPromise && storageStatesInFlightEngine === engine) {
      return storageStatesInFlightPromise;
    }
    const seq = ++storageStatesSeq;
    storageStatesInFlightEngine = engine;
    const p = (async () => {
      try {
        const fetchOpts = { credentials: 'same-origin', cache: 'no-store' };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          fetchOpts.signal = AbortSignal.timeout(10000);
        }
        const r = await fetch('/api/browser/storage-states?engine=' + encodeURIComponent(engine), fetchOpts);
        if (!r.ok) return;
        const data = await r.json();
        if (seq !== storageStatesSeq) return;
        if (!Array.isArray(data.states)) return;
        stSel.setAttribute('data-engine', engine);
        stSel.setAttribute('data-loaded', '1');
        stSel.replaceChildren();
        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = 'Session State: None';
        stSel.appendChild(noneOpt);
        data.states.forEach((st) => {
          const opt = document.createElement('option');
          opt.value = st.name;
          opt.textContent = st.name;
          stSel.appendChild(opt);
        });
        stSel.value = data.activeStorageState || '';
        const hasSelection = Boolean(stSel.value);
        if (expBtn) expBtn.disabled = !hasSelection;
        if (delBtn) delBtn.disabled = !hasSelection;
      } catch (err) {
        console.warn('[local-mcp] Failed to load browser storage states:', err);
      } finally {
        if (storageStatesInFlightPromise === p) {
          storageStatesInFlightPromise = null;
          storageStatesInFlightEngine = null;
        }
      }
    })();
    storageStatesInFlightPromise = p;
    return p;
  }

  $('pw-engine-select')?.addEventListener('change', async (ev) => {
    const sel = ev.target;
    if (!(sel instanceof HTMLSelectElement)) return;
    const prev = (state && state.settings && state.settings.browserEngine) || 'chrome';
    if (sel.value === prev) return;
    const pwRunning = state && state.playwright && state.playwright.status === 'running';
    if (pwRunning) {
      const okConfirm = await window.lmcpConfirm({
        title: 'Switch Browser Engine',
        message:
          'Switching to "' +
          sel.value +
          '" will restart the active browser engine and reset the profile selector to "default". Continue?',
        confirmLabel: 'Switch & Restart',
        cancelLabel: 'Cancel',
      });
      if (!okConfirm) {
        sel.value = prev;
        return;
      }
    }
    sel.disabled = true;
    try {
      const ok = await saveSettingPatch(
        { browserEngine: sel.value, browserProfileName: 'default' },
        'Switched browser engine to ' + sel.value
      );
      if (ok) {
        await refreshProfiles(sel.value);
        await refreshStorageStates(sel.value);
      } else sel.value = prev;
    } finally {
      sel.disabled = false;
    }
  });
  $('pw-mode-select')?.addEventListener('change', async (ev) => {
    const sel = ev.target;
    if (!(sel instanceof HTMLSelectElement)) return;
    const prev =
      (state && state.settings && state.settings.browserMode) ||
      (state && state.playwright && state.playwright.browserMode) ||
      'extension';
    sel.disabled = true;
    const prevDisabled = Boolean(sel.disabled);
    sel.disabled = true;
    try {
      const ok = await saveSettingPatch({ browserMode: sel.value }, 'Switched browser mode to ' + sel.value);
      if (!ok) {
        sel.value = prev;
        return;
      }
      const cdpRow = $('pw-cdp-row');
      if (cdpRow) cdpRow.hidden = sel.value !== 'cdp';
    } finally {
      sel.disabled = prevDisabled || Boolean(state && state.settings && state.settings.readOnlyMode);
    }
  });
  $('btn-pw-cdp-save')?.addEventListener('click', async () => {
    const btn = $('btn-pw-cdp-save');
    const input = $('pw-cdp-endpoint');
    const val = input instanceof HTMLInputElement ? input.value.trim() : '';
    if (btn) btn.disabled = true;
    try {
      await saveSettingPatch({ cdpEndpoint: val || null }, val ? 'Saved CDP endpoint' : 'Cleared CDP endpoint');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('pw-allow-remote-cdp')?.addEventListener('change', async (ev) => {
    const chk = ev.target;
    if (!(chk instanceof HTMLInputElement)) return;
    if (chk.checked) {
      const confirmed = await window.lmcpConfirm({
        title: 'Allow Remote CDP?',
        message:
          'Connecting to a non-loopback CDP endpoint grants remote browser control over the network. Only enable this for trusted hosts.',
        confirmLabel: 'Enable Remote CDP',
        cancelLabel: 'Cancel',
        danger: true,
      });
      if (!confirmed) {
        chk.checked = false;
        return;
      }
    }
    const prevDisabled = Boolean(chk.disabled);
    chk.disabled = true;
    try {
      const ok = await saveSettingPatch(
        { allowRemoteCdp: chk.checked },
        chk.checked ? 'Remote CDP enabled' : 'Remote CDP disabled'
      );
      if (!ok) chk.checked = !chk.checked;
    } finally {
      chk.disabled = prevDisabled || Boolean(state && state.settings && state.settings.readOnlyMode);
    }
  });
  $('pw-stealth-select')?.addEventListener('change', async (ev) => {
    const sel = ev.target;
    if (!(sel instanceof HTMLSelectElement)) return;
    const prev = (state && state.settings && state.settings.stealthPreset) || 'standard';
    const prevDisabled = Boolean(sel.disabled);
    sel.disabled = true;
    try {
      const ok = await saveSettingPatch({ stealthPreset: sel.value }, 'Updated stealth preset to ' + sel.value);
      if (!ok) sel.value = prev;
    } finally {
      sel.disabled = prevDisabled || Boolean(state && state.settings && state.settings.readOnlyMode);
    }
  });
  $('pw-profile-select')?.addEventListener('change', async (ev) => {
    const sel = ev.target;
    if (!(sel instanceof HTMLSelectElement)) return;
    const prev = (state && state.settings && state.settings.browserProfileName) || 'default';
    const name = sel.value || 'default';
    if (name === prev) return;
    const pwRunning = state && state.playwright && state.playwright.status === 'running';
    if (pwRunning) {
      const okConfirm = await window.lmcpConfirm({
        title: 'Switch Browser Profile',
        message: 'Switching to profile "' + name + '" will restart the active browser process. Continue?',
        confirmLabel: 'Switch & Restart',
        cancelLabel: 'Cancel',
      });
      if (!okConfirm) {
        sel.value = prev;
        return;
      }
    }
    const delBtn = $('btn-pw-profile-delete');
    if (delBtn) delBtn.disabled = name === 'default';
    const prevDisabled = Boolean(sel.disabled);
    sel.disabled = true;
    try {
      const ok = await saveSettingPatch({ browserProfileName: name }, 'Switched browser profile to ' + name);
      if (!ok) {
        sel.value = prev;
        if (delBtn) delBtn.disabled = prev === 'default';
      }
    } finally {
      sel.disabled = prevDisabled || Boolean(state && state.settings && state.settings.readOnlyMode);
    }
  });
  $('btn-pw-profile-create')?.addEventListener('click', async () => {
    const btn = $('btn-pw-profile-create');
    const input = $('pw-profile-new-name');
    const engSel = $('pw-engine-select');
    const name = input instanceof HTMLInputElement ? input.value.trim().toLowerCase() : '';
    if (!name) {
      showToast('Enter a profile name (lowercase letters, digits, hyphens, underscores).', { type: 'error' });
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const res = await apiPost('/api/browser/profiles', { engine: engSel ? engSel.value : 'chrome', name });
      if (input instanceof HTMLInputElement) input.value = '';
      showToast('Created profile "' + (res.name || name) + '"', { type: 'success' });
      await refreshProfiles(engSel ? engSel.value : 'chrome');
    } catch (err) {
      showToast('Create profile failed: ' + err.message, { type: 'error' });
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('btn-pw-profile-delete')?.addEventListener('click', async () => {
    const btn = $('btn-pw-profile-delete');
    const profSel = $('pw-profile-select');
    const engSel = $('pw-engine-select');
    const name = profSel instanceof HTMLSelectElement ? profSel.value : 'default';
    if (!name || name === 'default') return;
    const confirmed = await window.lmcpConfirm({
      title: 'Delete Browser Profile',
      message: 'Delete named profile "' + name + '" and its saved browser data?',
      confirmLabel: 'Delete Profile',
      cancelLabel: 'Cancel',
      danger: true,
    });
    if (!confirmed) return;
    if (btn) btn.disabled = true;
    try {
      const engine = engSel ? engSel.value : 'chrome';
      await apiPost('/api/browser/profiles/delete', { engine, name });
      showToast('Deleted profile "' + name + '"', { type: 'success' });
      await refreshProfiles(engine);
    } catch (err) {
      showToast('Delete profile failed: ' + err.message, { type: 'error' });
    } finally {
      if (btn) btn.disabled = !(profSel instanceof HTMLSelectElement && profSel.value && profSel.value !== 'default');
    }
  });
  $('btn-pw-launch-cdp')?.addEventListener('click', async () => {
    const btn = $('btn-pw-launch-cdp');
    const hint = $('pw-cdp-hint');
    if (btn) btn.disabled = true;
    try {
      const data = await apiPost('/api/browser/launch-cdp', { port: 9222 });
      if (hint) {
        hint.hidden = false;
        hint.textContent = data.launched
          ? 'Launched CDP browser at ' + data.endpoint + ' (PID ' + (data.pid || '—') + ').'
          : (data.warning || '') + ' ' + (data.command || '');
      }
      if (data.launched) {
        showToast('Launched local Chrome for CDP at ' + data.endpoint, { type: 'success' });
        const switchNow = await window.lmcpConfirm({
          title: 'Attach via CDP?',
          message: 'Local Chrome launched at ' + data.endpoint + '. Switch browserMode to CDP and attach now?',
          confirmLabel: 'Attach CDP',
          cancelLabel: 'Not Now',
        });
        if (switchNow) {
          await saveSettingPatch(
            { browserMode: 'cdp', cdpEndpoint: data.endpoint },
            'Attached to CDP ' + data.endpoint
          );
        }
      } else {
        showToast(data.warning || 'No local Chrome binary found.', { type: 'error' });
      }
    } catch (err) {
      showToast('Launch CDP failed: ' + err.message, { type: 'error' });
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('pw-storage-state-select')?.addEventListener('change', async (ev) => {
    const sel = ev.target;
    if (!(sel instanceof HTMLSelectElement)) return;
    const prev = (state && state.settings && state.settings.storageStateName) || '';
    const name = sel.value || null;
    const expBtn = $('btn-pw-storage-state-export');
    const delBtn = $('btn-pw-storage-state-delete');
    if (expBtn) expBtn.disabled = !name;
    if (delBtn) delBtn.disabled = !name;
    sel.disabled = true;
    try {
      const ok = await saveSettingPatch(
        { storageStateName: name },
        name ? 'Selected session state ' + name : 'Cleared active session state'
      );
      if (!ok) {
        sel.value = prev;
        if (expBtn) expBtn.disabled = !prev;
        if (delBtn) delBtn.disabled = !prev;
      }
    } finally {
      sel.disabled = false;
    }
  });
  $('btn-pw-storage-state-import')?.addEventListener('click', () => {
    const fileEl = $('pw-storage-state-file');
    if (fileEl instanceof HTMLInputElement) {
      fileEl.value = '';
      fileEl.click();
    }
  });
  $('pw-storage-state-file')?.addEventListener('change', async (ev) => {
    const input = ev.target;
    if (!(input instanceof HTMLInputElement) || !input.files || !input.files[0]) return;
    const file = input.files[0];
    const importBtn = $('btn-pw-storage-state-import');
    try {
      if (file.size > 5 * 1024 * 1024) {
        showToast('Session state file exceeds 5 MB limit.', { type: 'error' });
        return;
      }
      const defaultName =
        String(file.name || 'session')
          .replace(/\.json$/i, '')
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 48) || 'session';
      const stateName = await window.lmcpPrompt({
        title: 'Import Session State',
        message:
          'Enter a name for this saved Playwright storageState (lowercase letters, digits, hyphens, underscores):',
        defaultValue: defaultName,
        confirmLabel: 'Import',
        cancelLabel: 'Cancel',
      });
      if (!stateName || !stateName.trim()) return;
      if (importBtn) importBtn.disabled = true;
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('File must contain a JSON object.');
      }
      const engSel = $('pw-engine-select');
      const engine = engSel ? engSel.value : 'chrome';
      await apiPost('/api/browser/storage-states/import', {
        engine,
        name: stateName.trim().toLowerCase(),
        state: parsed,
      });
      showToast('Imported session state "' + stateName.trim().toLowerCase() + '"', { type: 'success' });
      await refreshStorageStates(engine);
    } catch (err) {
      showToast('Import session state failed: ' + err.message, { type: 'error' });
    } finally {
      if (importBtn) importBtn.disabled = false;
      input.value = '';
    }
  });
  $('btn-pw-storage-state-export')?.addEventListener('click', async () => {
    const btn = $('btn-pw-storage-state-export');
    const stSel = $('pw-storage-state-select');
    const engSel = $('pw-engine-select');
    const name = stSel instanceof HTMLSelectElement ? stSel.value : '';
    if (!name) return;
    const engine = engSel ? engSel.value : 'chrome';
    if (btn) btn.disabled = true;
    try {
      const r = await fetch(
        '/api/browser/storage-states/export?engine=' + encodeURIComponent(engine) + '&name=' + encodeURIComponent(name),
        { credentials: 'same-origin' }
      );
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.state) throw new Error(data.error || 'HTTP ' + r.status);
      const blob = new Blob([JSON.stringify(data.state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = engine + '-' + name + '-storage-state.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Exported session state "' + name + '"', { type: 'success' });
    } catch (err) {
      showToast('Export session state failed: ' + err.message, { type: 'error' });
    } finally {
      if (btn) btn.disabled = !(stSel instanceof HTMLSelectElement && stSel.value);
    }
  });
  $('btn-pw-storage-state-delete')?.addEventListener('click', async () => {
    const btn = $('btn-pw-storage-state-delete');
    const stSel = $('pw-storage-state-select');
    const engSel = $('pw-engine-select');
    const name = stSel instanceof HTMLSelectElement ? stSel.value : '';
    if (!name) return;
    const confirmed = await window.lmcpConfirm({
      title: 'Delete Session State',
      message: 'Delete saved session state "' + name + '"?',
      confirmLabel: 'Delete',
      cancelLabel: 'Cancel',
      danger: true,
    });
    if (!confirmed) return;
    if (btn) btn.disabled = true;
    try {
      const engine = engSel ? engSel.value : 'chrome';
      await apiPost('/api/browser/storage-states/delete', { engine, name });
      showToast('Deleted session state "' + name + '"', { type: 'success' });
      await refreshStorageStates(engine);
    } catch (err) {
      showToast('Delete session state failed: ' + err.message, { type: 'error' });
    } finally {
      if (btn) btn.disabled = !(stSel instanceof HTMLSelectElement && stSel.value);
    }
  });

  window.addEventListener('lmcp:view-refreshed', () => {
    if (state) renderState();
  });

  connectEvents();
  loadInitial().catch((err) => showToast('Init error: ' + err.message, { type: 'error' }));
})();
