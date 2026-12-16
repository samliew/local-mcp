// @ts-check

/**
 * Escapes HTML special characters.
 *
 * @param {string} str
 * @returns {string}
 */
export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const ALLOWED_AUDIT_OUTCOMES = new Set([
  'allowed',
  'denied',
  'policy_blocked',
  'approval_denied',
  'rate_limited',
  'paused',
  'error',
]);

/**
 * Truncates text to `maxLen` characters with an ellipsis.
 *
 * @param {string} str
 * @param {number} [maxLen]
 * @returns {string}
 */
function clip(str, maxLen = 80) {
  const clean = String(str ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

/**
 * Extracts a short file basename or last two path segments for compact audit summaries.
 *
 * @param {unknown} p
 * @returns {string}
 */
function shortPath(p) {
  const s = String(p ?? '').trim();
  if (!s) return '';
  const parts = s.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/');
  return parts.slice(-2).join('/');
}

/**
 * Pluralizes a noun with a count (e.g., `1 file` / `2 files`).
 *
 * @param {number} n
 * @param {string} singular
 * @param {string} [plural]
 * @returns {string}
 */
function countNoun(n, singular, plural = `${singular}s`) {
  return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * Builds a concise human-readable summary for a parsed JSON tool call payload.
 *
 * @param {string | null | undefined} toolName
 * @param {unknown} parsed
 * @returns {string}
 */
function summarizeParsedJson(toolName, parsed) {
  if (Array.isArray(parsed)) {
    return `${countNoun(parsed.length, 'item')}`;
  }
  if (!parsed || typeof parsed !== 'object') {
    return clip(String(parsed ?? ''), 90);
  }
  const obj = /** @type {Record<string, unknown>} */ (parsed);
  const rawTool = String(toolName || '')
    .replace(/\s*\(\+\d+\)$/, '')
    .trim()
    .toLowerCase();
  const baseTool = rawTool.replace(/^(?:folder|browser|terminal|desktop|download)_/, '');

  // Folder / filesystem tools
  if (rawTool === 'read_file' || baseTool === 'read_file') {
    const target = shortPath(obj.path || obj.file || obj.filePath);
    const range =
      obj.startLine !== undefined || obj.endLine !== undefined
        ? ` (L${obj.startLine ?? 1}–${obj.endLine ?? 'end'})`
        : '';
    return target ? `read ${clip(target, 56)}${range}` : 'read file';
  }
  if (rawTool === 'read_files' || baseTool === 'read_files') {
    const list = Array.isArray(obj.paths) ? obj.paths : Array.isArray(obj.files) ? obj.files : null;
    if (list) return `${countNoun(list.length, 'file')} read`;
  }
  if (rawTool === 'write_file' || baseTool === 'write_file') {
    const target = shortPath(obj.path || obj.file);
    return target ? `wrote ${clip(target, 64)}` : 'wrote file';
  }
  if (rawTool === 'write_files' || baseTool === 'write_files') {
    const list = Array.isArray(obj.files) ? obj.files : null;
    if (list) return `${countNoun(list.length, 'file')} written`;
  }
  if (rawTool === 'edit_file' || baseTool === 'edit_file') {
    const target = shortPath(obj.path || obj.file);
    const edits = Array.isArray(obj.edits) ? ` (${countNoun(obj.edits.length, 'edit')})` : '';
    return target ? `edited ${clip(target, 54)}${edits}` : 'edited file';
  }
  if (rawTool === 'batch_edit' || baseTool === 'batch_edit') {
    const list = Array.isArray(obj.edits) ? obj.edits : Array.isArray(obj.files) ? obj.files : null;
    if (list) return `${countNoun(list.length, 'file')} edited`;
  }
  if (rawTool === 'apply_patch' || baseTool === 'apply_patch') {
    const target = shortPath(obj.path || obj.file);
    return target ? `patched ${clip(target, 60)}` : 'applied patch';
  }
  if (rawTool === 'delete_file' || baseTool === 'delete_file') {
    const target = shortPath(obj.path || obj.file);
    return target ? `deleted ${clip(target, 60)}` : 'deleted file';
  }
  if (rawTool === 'move_file' || baseTool === 'move_file') {
    const from = shortPath(obj.from || obj.source || obj.src);
    const to = shortPath(obj.to || obj.destination || obj.dest);
    if (from && to) return `moved ${clip(from, 32)} → ${clip(to, 32)}`;
  }
  if (rawTool === 'create_directory' || baseTool === 'create_directory') {
    const target = shortPath(obj.path || obj.dir);
    return target ? `created dir ${clip(target, 56)}` : 'created directory';
  }
  if (rawTool === 'list_directory' || rawTool === 'project_summary') {
    const target = shortPath(obj.path || obj.mount || '.');
    return `listed ${clip(target || '.', 60)}`;
  }
  if (rawTool === 'find_files' || rawTool === 'search_files' || rawTool === 'ast_search') {
    const pat = obj.pattern || obj.query || obj.glob;
    const where = shortPath(obj.path || obj.mount);
    if (pat) return `searched "${clip(String(pat), 44)}"${where ? ` in ${clip(where, 24)}` : ''}`;
  }
  if (rawTool === 'ast_replace') {
    const pat = obj.pattern;
    if (pat) return `replaced "${clip(String(pat), 52)}"`;
  }
  if (rawTool.startsWith('git_')) {
    const sub = rawTool.slice(4);
    const extra = obj.ref || obj.path || obj.mount;
    return `git ${sub}${extra ? ` ${clip(String(extra), 50)}` : ''}`;
  }
  if (rawTool === 'run_preset' && obj.preset) {
    return `ran preset ${clip(String(obj.preset), 60)}`;
  }
  if (rawTool === 'fetch_url' && obj.url) {
    return `fetched ${clip(String(obj.url), 66)}`;
  }

  // Terminal tools
  if (rawTool === 'terminal_exec') {
    const cmd = obj.command || obj.cmd;
    const args = Array.isArray(obj.args) ? ` ${obj.args.join(' ')}` : '';
    if (cmd) return `ran ${clip(`${String(cmd)}${args}`, 72)}`;
  }
  if (rawTool === 'terminal_create') {
    const shell = obj.shell || obj.cwd;
    return shell ? `created terminal (${clip(String(shell), 52)})` : 'created terminal';
  }
  if (rawTool === 'terminal_write') {
    const data = typeof obj.data === 'string' ? clip(obj.data, 48) : '';
    return data ? `wrote "${data}"` : 'wrote terminal input';
  }
  if (rawTool === 'terminal_read' || rawTool === 'terminal_kill' || rawTool === 'terminal_resize') {
    const verb = rawTool.slice(9);
    const sid = obj.sessionId || obj.id;
    return sid ? `terminal ${verb} (${clip(String(sid), 32)})` : `terminal ${verb}`;
  }

  // Browser tools
  if (rawTool === 'browser_navigate' && obj.url) {
    return `navigated to ${clip(String(obj.url), 64)}`;
  }
  if (rawTool === 'browser_click' || rawTool === 'browser_hover') {
    const verb = rawTool === 'browser_click' ? 'clicked' : 'hovered';
    const target = obj.element || obj.selector || obj.ref;
    return target ? `${verb} ${clip(String(target), 60)}` : verb;
  }
  if (rawTool === 'browser_type') {
    const target = obj.element || obj.ref;
    return target ? `typed into ${clip(String(target), 56)}` : 'typed text';
  }
  if (rawTool === 'browser_fill_form' && Array.isArray(obj.fields)) {
    return `filled ${countNoun(obj.fields.length, 'field')}`;
  }
  if (rawTool === 'browser_batch_steps' && Array.isArray(obj.steps)) {
    return `ran ${countNoun(obj.steps.length, 'step')}`;
  }
  if (rawTool === 'browser_evaluate' || rawTool === 'browser_run_code_unsafe') {
    const code = obj.function || obj.code || obj.expression;
    return typeof code === 'string' ? `evaluated script (${code.length} chars)` : 'evaluated script';
  }

  // Task agent tools
  if (rawTool.endsWith('_run_task') || rawTool === 'folder_review_diff' || rawTool === 'desktop_analyze_screen') {
    const prompt = obj.task || obj.prompt || obj.instruction || obj.question;
    if (prompt) return `task: ${clip(String(prompt), 68)}`;
  }

  // Desktop tools
  if (rawTool === 'clipboard_write') {
    const text = obj.text || obj.content;
    return typeof text === 'string' ? `clipboard write (${text.length} chars)` : 'clipboard write';
  }
  if (rawTool === 'window_focus' || rawTool === 'window_resize') {
    const target = obj.title || obj.windowId || obj.id;
    return target ? `${rawTool.replace('_', ' ')} ${clip(String(target), 50)}` : rawTool.replace('_', ' ');
  }

  // Download tools
  if (rawTool === 'download_add' || rawTool === 'download_and_wait' || rawTool === 'download_probe_url') {
    const target = obj.name || obj.url;
    return target
      ? `${rawTool.replace('download_', '')} ${clip(String(target), 64)}`
      : rawTool.replace('download_', '');
  }
  if (rawTool === 'download_add_batch' && Array.isArray(obj.urls)) {
    return `added ${countNoun(obj.urls.length, 'URL')}`;
  }
  if (rawTool === 'download_pause' || rawTool === 'download_resume' || rawTool === 'download_remove') {
    const verb = rawTool.replace('download_', '');
    if (obj.all === true) return `${verb} all`;
    if (Array.isArray(obj.ids)) return `${verb} ${countNoun(obj.ids.length, 'download')}`;
  }
  if (rawTool === 'download_video' || rawTool === 'download_inspect_video') {
    const target = obj.url;
    const qual = obj.quality ? ` (${String(obj.quality)})` : '';
    return target ? `${rawTool.replace('download_', '')} ${clip(String(target), 52)}${qual}` : rawTool;
  }
  if (rawTool === 'download_extract_archive' || rawTool === 'download_inspect_archive') {
    const id = obj.id !== undefined ? `#${String(obj.id)}` : '';
    return `${rawTool.replace('download_', '').replace('_', ' ')} ${id}`.trim();
  }

  // Generic JSON object fallback: compact key/value preview
  const entries = Object.entries(obj).filter(([k]) => !k.startsWith('_'));
  if (entries.length === 0) return '{}';
  const parts = entries.slice(0, 3).map(([k, v]) => {
    if (Array.isArray(v)) return `${k}: ${countNoun(v.length, 'item')}`;
    if (v && typeof v === 'object') return `${k}: {${Object.keys(v).length} keys}`;
    return `${k}: ${clip(String(v), 28)}`;
  });
  const suffix = entries.length > 3 ? ` (+${entries.length - 3})` : '';
  return clip(`${parts.join(', ')}${suffix}`, 92);
}

/**
 * Inspects an audit entry's payload/args/note and returns structured display metadata.
 *
 * @param {{ toolName?: unknown, argsPayload?: unknown, argsSummary?: unknown, note?: unknown }} entry
 * @returns {{ isJson: boolean, summary: string, rawPayload: string | null, noteText: string | null }}
 */
export function summarizeAuditPayload(entry) {
  const rawPayloadCandidate =
    typeof entry.argsPayload === 'string' && entry.argsPayload.trim()
      ? entry.argsPayload.trim()
      : typeof entry.argsSummary === 'string' && entry.argsSummary.trim()
        ? entry.argsSummary.trim()
        : '';
  const noteStr = typeof entry.note === 'string' && entry.note.trim() ? entry.note.trim() : null;

  if (rawPayloadCandidate) {
    if (rawPayloadCandidate.startsWith('{') || rawPayloadCandidate.startsWith('[')) {
      try {
        const parsed = JSON.parse(rawPayloadCandidate);
        if (parsed && typeof parsed === 'object') {
          return {
            isJson: true,
            summary: summarizeParsedJson(entry.toolName ? String(entry.toolName) : null, parsed),
            rawPayload: rawPayloadCandidate,
            noteText: noteStr,
          };
        }
      } catch {
        // Older truncated JSON argsSummary (e.g. 220-char slice ending in "...")
        return {
          isJson: true,
          summary: clip(rawPayloadCandidate, 88),
          rawPayload: rawPayloadCandidate,
          noteText: noteStr,
        };
      }
    }
    return {
      isJson: false,
      summary: rawPayloadCandidate,
      rawPayload: null,
      noteText: noteStr && noteStr !== rawPayloadCandidate ? noteStr : null,
    };
  }

  return {
    isJson: false,
    summary: noteStr || '—',
    rawPayload: null,
    noteText: null,
  };
}

/**
 * Renders the standardized 7-column Audit Log `<thead>` markup.
 *
 * @returns {string}
 */
export function renderAuditTableHeadHtml() {
  return `<thead>
                <tr>
                  <th class="nowrap">Time</th>
                  <th class="nowrap">Status</th>
                  <th class="nowrap">Client IP</th>
                  <th class="nowrap">Transport</th>
                  <th class="col-md">RPC Method / Tool</th>
                  <th class="col-lg">Args / Note</th>
                  <th class="nowrap text-right">Latency</th>
                </tr>
              </thead>`;
}

/**
 * Renders a single Audit Log `<tr>` for SSR.
 *
 * @param {Record<string, unknown>} e
 * @param {number} idx
 * @returns {string}
 */
export function renderAuditRowHtml(e, idx) {
  const outcome = String(e.outcome ?? e.decision ?? 'error');
  const outcomeClass = ALLOWED_AUDIT_OUTCOMES.has(outcome) ? outcome : 'error';
  const toolName = e.toolName ? String(e.toolName) : '';
  const rpcMethod = String(e.rpcMethod ?? e.method ?? '');
  const httpMethod = String(e.httpMethod ?? '');
  const reqPath = String(e.path ?? '');
  const methodCell = toolName
    ? `<strong>${escapeHtml(toolName)}</strong> <span class="text-muted">(${escapeHtml(rpcMethod)})</span>`
    : escapeHtml(rpcMethod || `${httpMethod} ${reqPath}`.trim());

  const fullTs = String(e.timestamp ?? '');
  const shortTs = fullTs.slice(11, 19);
  const statusCode = String(e.statusCode ?? '');
  const durationMs = String(e.durationMs ?? 0);
  const info = summarizeAuditPayload(e);

  const detailHtml = info.isJson
    ? `<div class="audit-summary-text">${escapeHtml(info.summary)}</div>${
        info.noteText ? `<div class="audit-note-text text-muted">${escapeHtml(clip(info.noteText, 96))}</div>` : ''
      }<button type="button" class="audit-payload-link" data-action="view-audit-payload" data-audit-idx="${idx}">View payload</button>`
    : `${escapeHtml(info.summary)}${
        info.noteText ? `<div class="audit-note-text text-muted">${escapeHtml(clip(info.noteText, 96))}</div>` : ''
      }`;

  return `<tr>
              <td class="mono nowrap" data-audit-ts="${escapeHtml(fullTs)}" data-tooltip="${escapeHtml(fullTs)}" title="${escapeHtml(fullTs)}">${escapeHtml(shortTs)}</td>
              <td class="nowrap"><span class="pill ${outcomeClass}" data-tooltip="${escapeHtml(outcome)}" title="${escapeHtml(outcome)}">${escapeHtml(statusCode || outcome)}</span></td>
              <td class="mono nowrap">${escapeHtml(String(e.clientIp ?? ''))}</td>
              <td class="mono nowrap">${escapeHtml(String(e.transport ?? ''))}</td>
              <td class="mono">${methodCell}</td>
              <td class="mono audit-detail-cell">${detailHtml}</td>
              <td class="mono nowrap text-right" data-tooltip="${escapeHtml(durationMs)}ms" title="${escapeHtml(durationMs)}ms">${escapeHtml(durationMs)}</td>
            </tr>`;
}

/**
 * Renders the initial Audit Log `<tbody>` rows for SSR.
 *
 * @param {Array<Record<string, unknown>>} entries
 * @param {string} [emptyText]
 * @returns {string}
 */
export function renderAuditRowsHtml(entries, emptyText = 'No requests recorded yet.') {
  if (!entries || entries.length === 0) {
    return `<tr><td colspan="7" class="audit-empty-cell">${escapeHtml(emptyText)}</td></tr>`;
  }
  return entries
    .slice(0, 150)
    .map((e, idx) => renderAuditRowHtml(e, idx))
    .join('\n');
}

/**
 * Returns the shared client-side JavaScript (injected once in `dashboard-shell.js`)
 * that provides `window.lmcpRenderAuditRows`, `window.openAuditPayloadModal`,
 * and delegated click handling for `[data-action="view-audit-payload"]`.
 *
 * @returns {string}
 */
export function getAuditClientScript() {
  return `
      const AUDIT_ALLOWED_OUTCOMES = new Set(['allowed', 'denied', 'policy_blocked', 'approval_denied', 'rate_limited', 'paused', 'error']);
      const auditTableRegistry = new WeakMap();

      function pad2(n) {
        return String(n).padStart(2, '0');
      }

      function formatAuditLocalTime(ts) {
        const raw = String(ts ?? '');
        if (!raw) return { short: '', full: '' };
        const d = new Date(raw);
        if (Number.isNaN(d.getTime())) return { short: raw.slice(11, 19), full: raw };
        const short = pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
        const datePart = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
        const offMin = -d.getTimezoneOffset();
        const sign = offMin >= 0 ? '+' : '-';
        const absMin = Math.abs(offMin);
        const offStr = sign + pad2(Math.floor(absMin / 60)) + ':' + pad2(absMin % 60);
        return { short, full: datePart + ' ' + short + ' (' + offStr + ')' };
      }

      function localizeAuditTimestamps(root) {
        const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
        const cells = scope.querySelectorAll('td[data-audit-ts]');
        for (let i = 0; i < cells.length; i++) {
          const cell = cells[i];
          const raw = cell.getAttribute('data-audit-ts') || '';
          const fmt = formatAuditLocalTime(raw);
          cell.textContent = fmt.short;
          cell.setAttribute('data-tooltip', fmt.full);
          cell.setAttribute('title', fmt.full);
        }
      }

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => localizeAuditTimestamps(document));
      } else {
        localizeAuditTimestamps(document);
      }
      window.addEventListener('lmcp:view-refreshed', () => localizeAuditTimestamps(document));

      function auditClip(str, maxLen) {
        const clean = String(str ?? '').replace(/\\s+/g, ' ').trim();
        return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean;
      }

      function auditShortPath(p) {
        const s = String(p ?? '').trim();
        if (!s) return '';
        const parts = s.replace(/\\\\/g, '/').split('/').filter(Boolean);
        return parts.length <= 2 ? parts.join('/') : parts.slice(-2).join('/');
      }

      function auditCountNoun(n, singular, plural) {
        return n + ' ' + (n === 1 ? singular : (plural || singular + 's'));
      }

      function summarizeParsedAuditJson(toolName, parsed) {
        if (Array.isArray(parsed)) return auditCountNoun(parsed.length, 'item');
        if (!parsed || typeof parsed !== 'object') return auditClip(String(parsed ?? ''), 90);
        const obj = parsed;
        const rawTool = String(toolName || '').replace(/\\s*\\(\\+\\d+\\)$/, '').trim().toLowerCase();
        const baseTool = rawTool.replace(/^(?:folder|browser|terminal|desktop|download)_/, '');

        if (rawTool === 'read_file' || baseTool === 'read_file') {
          const target = auditShortPath(obj.path || obj.file || obj.filePath);
          const range = (obj.startLine !== undefined || obj.endLine !== undefined)
            ? ' (L' + (obj.startLine ?? 1) + '–' + (obj.endLine ?? 'end') + ')'
            : '';
          return target ? 'read ' + auditClip(target, 56) + range : 'read file';
        }
        if (rawTool === 'read_files' || baseTool === 'read_files') {
          const list = Array.isArray(obj.paths) ? obj.paths : (Array.isArray(obj.files) ? obj.files : null);
          if (list) return auditCountNoun(list.length, 'file') + ' read';
        }
        if (rawTool === 'write_file' || baseTool === 'write_file') {
          const target = auditShortPath(obj.path || obj.file);
          return target ? 'wrote ' + auditClip(target, 64) : 'wrote file';
        }
        if (rawTool === 'write_files' || baseTool === 'write_files') {
          const list = Array.isArray(obj.files) ? obj.files : null;
          if (list) return auditCountNoun(list.length, 'file') + ' written';
        }
        if (rawTool === 'edit_file' || baseTool === 'edit_file') {
          const target = auditShortPath(obj.path || obj.file);
          const edits = Array.isArray(obj.edits) ? ' (' + auditCountNoun(obj.edits.length, 'edit') + ')' : '';
          return target ? 'edited ' + auditClip(target, 54) + edits : 'edited file';
        }
        if (rawTool === 'batch_edit' || baseTool === 'batch_edit') {
          const list = Array.isArray(obj.edits) ? obj.edits : (Array.isArray(obj.files) ? obj.files : null);
          if (list) return auditCountNoun(list.length, 'file') + ' edited';
        }
        if (rawTool === 'apply_patch' || baseTool === 'apply_patch') {
          const target = auditShortPath(obj.path || obj.file);
          return target ? 'patched ' + auditClip(target, 60) : 'applied patch';
        }
        if (rawTool === 'delete_file' || baseTool === 'delete_file') {
          const target = auditShortPath(obj.path || obj.file);
          return target ? 'deleted ' + auditClip(target, 60) : 'deleted file';
        }
        if (rawTool === 'move_file' || baseTool === 'move_file') {
          const from = auditShortPath(obj.from || obj.source || obj.src);
          const to = auditShortPath(obj.to || obj.destination || obj.dest);
          if (from && to) return 'moved ' + auditClip(from, 32) + ' → ' + auditClip(to, 32);
        }
        if (rawTool === 'create_directory' || baseTool === 'create_directory') {
          const target = auditShortPath(obj.path || obj.dir);
          return target ? 'created dir ' + auditClip(target, 56) : 'created directory';
        }
        if (rawTool === 'list_directory' || rawTool === 'project_summary') {
          const target = auditShortPath(obj.path || obj.mount || '.');
          return 'listed ' + auditClip(target || '.', 60);
        }
        if (rawTool === 'find_files' || rawTool === 'search_files' || rawTool === 'ast_search') {
          const pat = obj.pattern || obj.query || obj.glob;
          const where = auditShortPath(obj.path || obj.mount);
          if (pat) return 'searched "' + auditClip(String(pat), 44) + '"' + (where ? ' in ' + auditClip(where, 24) : '');
        }
        if (rawTool === 'ast_replace' && obj.pattern) {
          return 'replaced "' + auditClip(String(obj.pattern), 52) + '"';
        }
        if (rawTool.startsWith('git_')) {
          const sub = rawTool.slice(4);
          const extra = obj.ref || obj.path || obj.mount;
          return 'git ' + sub + (extra ? ' ' + auditClip(String(extra), 50) : '');
        }
        if (rawTool === 'run_preset' && obj.preset) {
          return 'ran preset ' + auditClip(String(obj.preset), 60);
        }
        if (rawTool === 'fetch_url' && obj.url) {
          return 'fetched ' + auditClip(String(obj.url), 66);
        }
        if (rawTool === 'terminal_exec') {
          const cmd = obj.command || obj.cmd;
          const args = Array.isArray(obj.args) ? ' ' + obj.args.join(' ') : '';
          if (cmd) return 'ran ' + auditClip(String(cmd) + args, 72);
        }
        if (rawTool === 'terminal_create') {
          const shell = obj.shell || obj.cwd;
          return shell ? 'created terminal (' + auditClip(String(shell), 52) + ')' : 'created terminal';
        }
        if (rawTool === 'terminal_write') {
          const data = typeof obj.data === 'string' ? auditClip(obj.data, 48) : '';
          return data ? 'wrote "' + data + '"' : 'wrote terminal input';
        }
        if (rawTool === 'terminal_read' || rawTool === 'terminal_kill' || rawTool === 'terminal_resize') {
          const verb = rawTool.slice(9);
          const sid = obj.sessionId || obj.id;
          return sid ? 'terminal ' + verb + ' (' + auditClip(String(sid), 32) + ')' : 'terminal ' + verb;
        }
        if (rawTool === 'browser_navigate' && obj.url) {
          return 'navigated to ' + auditClip(String(obj.url), 64);
        }
        if (rawTool === 'browser_click' || rawTool === 'browser_hover') {
          const verb = rawTool === 'browser_click' ? 'clicked' : 'hovered';
          const target = obj.element || obj.selector || obj.ref;
          return target ? verb + ' ' + auditClip(String(target), 60) : verb;
        }
        if (rawTool === 'browser_type') {
          const target = obj.element || obj.ref;
          return target ? 'typed into ' + auditClip(String(target), 56) : 'typed text';
        }
        if (rawTool === 'browser_fill_form' && Array.isArray(obj.fields)) {
          return 'filled ' + auditCountNoun(obj.fields.length, 'field');
        }
        if (rawTool === 'browser_batch_steps' && Array.isArray(obj.steps)) {
          return 'ran ' + auditCountNoun(obj.steps.length, 'step');
        }
        if (rawTool === 'browser_evaluate' || rawTool === 'browser_run_code_unsafe') {
          const code = obj.function || obj.code || obj.expression;
          return typeof code === 'string' ? 'evaluated script (' + code.length + ' chars)' : 'evaluated script';
        }
        if (rawTool.endsWith('_run_task') || rawTool === 'folder_review_diff' || rawTool === 'desktop_analyze_screen') {
          const prompt = obj.task || obj.prompt || obj.instruction || obj.question;
          if (prompt) return 'task: ' + auditClip(String(prompt), 68);
        }
        if (rawTool === 'clipboard_write') {
          const text = obj.text || obj.content;
          return typeof text === 'string' ? 'clipboard write (' + text.length + ' chars)' : 'clipboard write';
        }
        if (rawTool === 'window_focus' || rawTool === 'window_resize') {
          const target = obj.title || obj.windowId || obj.id;
          return target ? rawTool.replace('_', ' ') + ' ' + auditClip(String(target), 50) : rawTool.replace('_', ' ');
        }
        if (rawTool === 'download_add' || rawTool === 'download_and_wait' || rawTool === 'download_probe_url') {
          const target = obj.name || obj.url;
          return target ? rawTool.replace('download_', '') + ' ' + auditClip(String(target), 64) : rawTool.replace('download_', '');
        }
        if (rawTool === 'download_add_batch' && Array.isArray(obj.urls)) {
          return 'added ' + auditCountNoun(obj.urls.length, 'URL');
        }
        if (rawTool === 'download_pause' || rawTool === 'download_resume' || rawTool === 'download_remove') {
          const verb = rawTool.replace('download_', '');
          if (obj.all === true) return verb + ' all';
          if (Array.isArray(obj.ids)) return verb + ' ' + auditCountNoun(obj.ids.length, 'download');
        }
        if (rawTool === 'download_video' || rawTool === 'download_inspect_video') {
          const target = obj.url;
          const qual = obj.quality ? ' (' + String(obj.quality) + ')' : '';
          return target ? rawTool.replace('download_', '') + ' ' + auditClip(String(target), 52) + qual : rawTool;
        }
        if (rawTool === 'download_extract_archive' || rawTool === 'download_inspect_archive') {
          const id = obj.id !== undefined ? '#' + String(obj.id) : '';
          return (rawTool.replace('download_', '').replace('_', ' ') + ' ' + id).trim();
        }

        const entries = Object.entries(obj).filter(([k]) => !k.startsWith('_'));
        if (!entries.length) return '{}';
        const parts = entries.slice(0, 3).map(([k, v]) => {
          if (Array.isArray(v)) return k + ': ' + auditCountNoun(v.length, 'item');
          if (v && typeof v === 'object') return k + ': {' + Object.keys(v).length + ' keys}';
          return k + ': ' + auditClip(String(v), 28);
        });
        const suffix = entries.length > 3 ? ' (+' + (entries.length - 3) + ')' : '';
        return auditClip(parts.join(', ') + suffix, 92);
      }

      function summarizeAuditEntryClient(e) {
        const raw = (typeof e.argsPayload === 'string' && e.argsPayload.trim())
          ? e.argsPayload.trim()
          : (typeof e.argsSummary === 'string' && e.argsSummary.trim() ? e.argsSummary.trim() : '');
        const noteStr = (typeof e.note === 'string' && e.note.trim()) ? e.note.trim() : null;
        if (raw) {
          if (raw.startsWith('{') || raw.startsWith('[')) {
            try {
              const parsed = JSON.parse(raw);
              if (parsed && typeof parsed === 'object') {
                return {
                  isJson: true,
                  summary: summarizeParsedAuditJson(e.toolName, parsed),
                  rawPayload: raw,
                  parsed,
                  noteText: noteStr,
                };
              }
            } catch {
              return { isJson: true, summary: auditClip(raw, 88), rawPayload: raw, parsed: null, noteText: noteStr };
            }
          }
          return { isJson: false, summary: raw, rawPayload: null, parsed: null, noteText: noteStr && noteStr !== raw ? noteStr : null };
        }
        return { isJson: false, summary: noteStr || '—', rawPayload: null, parsed: null, noteText: null };
      }

      window.lmcpRegisterAuditEntries = function lmcpRegisterAuditEntries(tbody, entries) {
        if (!tbody) return;
        auditTableRegistry.set(tbody, Array.isArray(entries) ? entries.slice(0, 150) : []);
        localizeAuditTimestamps(tbody);
      };

      window.lmcpRenderAuditRows = function lmcpRenderAuditRows(tbody, entries, emptyMsg) {
        if (!tbody) return;
        const rows = Array.isArray(entries) ? entries.slice(0, 150) : [];
        auditTableRegistry.set(tbody, rows);
        if (!rows.length) {
          tbody.innerHTML = '<tr><td colspan="7" class="audit-empty-cell">' + escapeHtml(emptyMsg || 'No matching requests.') + '</td></tr>';
          return;
        }
        tbody.innerHTML = rows.map((e, idx) => {
          const outcome = String(e.outcome || e.decision || 'error');
          const oc = AUDIT_ALLOWED_OUTCOMES.has(outcome) ? outcome : 'error';
          const toolName = e.toolName ? String(e.toolName) : '';
          const rpcMethod = String(e.rpcMethod || e.method || '');
          const methodCell = toolName
            ? '<strong>' + escapeHtml(toolName) + '</strong> <span class="text-muted">(' + escapeHtml(rpcMethod) + ')</span>'
            : escapeHtml(rpcMethod || ((e.httpMethod || '') + ' ' + (e.path || '')).trim());
          const fullTs = String(e.timestamp || '');
          const fmtTs = formatAuditLocalTime(fullTs);
          const statusCode = String(e.statusCode ?? '');
          const durationMs = String(e.durationMs ?? 0);
          const info = summarizeAuditEntryClient(e);
          const detailHtml = info.isJson
            ? '<div class="audit-summary-text">' + escapeHtml(info.summary) + '</div>'
              + (info.noteText ? '<div class="audit-note-text text-muted">' + escapeHtml(auditClip(info.noteText, 96)) + '</div>' : '')
              + '<button type="button" class="audit-payload-link" data-action="view-audit-payload" data-audit-idx="' + idx + '">View payload</button>'
            : escapeHtml(info.summary)
              + (info.noteText ? '<div class="audit-note-text text-muted">' + escapeHtml(auditClip(info.noteText, 96)) + '</div>' : '');
          return '<tr>'
            + '<td class="mono nowrap" data-audit-ts="' + escapeHtml(fullTs) + '" data-tooltip="' + escapeHtml(fmtTs.full) + '" title="' + escapeHtml(fmtTs.full) + '">' + escapeHtml(fmtTs.short) + '</td>'
            + '<td class="nowrap"><span class="pill ' + oc + '" data-tooltip="' + escapeHtml(outcome) + '" title="' + escapeHtml(outcome) + '">' + escapeHtml(statusCode || outcome) + '</span></td>'
            + '<td class="mono nowrap">' + escapeHtml(e.clientIp || '') + '</td>'
            + '<td class="mono nowrap">' + escapeHtml(e.transport || '') + '</td>'
            + '<td class="mono">' + methodCell + '</td>'
            + '<td class="mono audit-detail-cell">' + detailHtml + '</td>'
            + '<td class="mono nowrap text-right" data-tooltip="' + escapeHtml(durationMs) + 'ms" title="' + escapeHtml(durationMs) + 'ms">' + escapeHtml(durationMs) + '</td>'
            + '</tr>';
        }).join('');
      };

      function ensureAuditPayloadDialog() {
        let dialog = document.getElementById('lmcp-payload-dialog');
        if (dialog) return dialog;
        dialog = document.createElement('dialog');
        dialog.id = 'lmcp-payload-dialog';
        dialog.className = 'lmcp-payload-dialog';
        dialog.setAttribute('closedby', 'any');
        dialog.setAttribute('aria-labelledby', 'lmcp-payload-title');
        document.body.appendChild(dialog);
        if (!('closedBy' in HTMLDialogElement.prototype)) {
          const isOutside = (ev) => {
            const r = dialog.getBoundingClientRect();
            return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
          };
          let pressedOutside = false;
          dialog.addEventListener('pointerdown', (ev) => { pressedOutside = isOutside(ev); });
          dialog.addEventListener('pointerup', (ev) => {
            if (pressedOutside && isOutside(ev) && dialog.open) dialog.close();
          });
        }
        return dialog;
      }

      window.openAuditPayloadModal = function openAuditPayloadModal(entry) {
        if (!entry) return;
        const dialog = ensureAuditPayloadDialog();
        const info = summarizeAuditEntryClient(entry);
        const prettyText = info.parsed
          ? JSON.stringify(info.parsed, null, 2)
          : (info.rawPayload || String(entry.argsSummary || entry.note || ''));
        const outcome = String(entry.outcome || entry.decision || 'error');
        const oc = AUDIT_ALLOWED_OUTCOMES.has(outcome) ? outcome : 'error';
        const titleText = entry.toolName
          ? String(entry.toolName)
          : String(entry.rpcMethod || entry.method || ((entry.httpMethod || '') + ' ' + (entry.path || '')).trim() || 'Audit Payload');

        dialog.innerHTML = '';

        const header = document.createElement('div');
        header.className = 'lmcp-payload-header';
        const h1 = document.createElement('h1');
        h1.id = 'lmcp-payload-title';
        h1.className = 'lmcp-payload-title mono';
        h1.textContent = titleText;
        header.appendChild(h1);

        const closeForm = document.createElement('form');
        closeForm.method = 'dialog';
        const closeIconBtn = document.createElement('button');
        closeIconBtn.type = 'submit';
        closeIconBtn.className = 'btn lmcp-payload-close';
        closeIconBtn.setAttribute('aria-label', 'Close payload dialog');
        closeIconBtn.textContent = '×';
        closeForm.appendChild(closeIconBtn);
        header.appendChild(closeForm);
        dialog.appendChild(header);

        const meta = document.createElement('div');
        meta.className = 'lmcp-payload-meta';
        const statusPill = document.createElement('span');
        statusPill.className = 'pill ' + oc;
        statusPill.textContent = String(entry.statusCode ?? '') + (outcome ? ' · ' + outcome : '');
        meta.appendChild(statusPill);
        const metaParts = [
          entry.timestamp ? formatAuditLocalTime(entry.timestamp).full : '',
          entry.clientIp ? 'IP: ' + String(entry.clientIp) : '',
          entry.transport ? String(entry.transport) : '',
          entry.durationMs !== undefined ? String(entry.durationMs) + 'ms' : '',
        ].filter(Boolean);
        const metaSpan = document.createElement('span');
        metaSpan.className = 'mono text-muted';
        metaSpan.textContent = metaParts.join(' • ');
        meta.appendChild(metaSpan);
        dialog.appendChild(meta);

        if (entry.note) {
          const noteEl = document.createElement('div');
          noteEl.className = 'lmcp-payload-note';
          noteEl.textContent = 'Note: ' + String(entry.note);
          dialog.appendChild(noteEl);
        }

        const pre = document.createElement('pre');
        pre.className = 'lmcp-payload-pre mono';
        const code = document.createElement('code');
        code.textContent = prettyText;
        pre.appendChild(code);
        dialog.appendChild(pre);

        const actions = document.createElement('div');
        actions.className = 'lmcp-modal-actions';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn';
        copyBtn.textContent = 'Copy Payload';
        copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(prettyText);
            if (typeof window.showToast === 'function') window.showToast('Copied payload');
          } catch {
            if (typeof window.showToast === 'function') window.showToast('Failed to copy payload', { type: 'error' });
          }
        });
        const doneForm = document.createElement('form');
        doneForm.method = 'dialog';
        const doneBtn = document.createElement('button');
        doneBtn.type = 'submit';
        doneBtn.className = 'btn primary';
        doneBtn.autofocus = true;
        doneBtn.textContent = 'Close';
        doneForm.appendChild(doneBtn);
        actions.appendChild(copyBtn);
        actions.appendChild(doneForm);
        dialog.appendChild(actions);

        if (!dialog.open) dialog.showModal();
      };

      document.addEventListener('click', (ev) => {
        const btn = ev.target instanceof Element ? ev.target.closest('[data-action="view-audit-payload"]') : null;
        if (!btn) return;
        const tbody = btn.closest('tbody');
        const idx = Number(btn.getAttribute('data-audit-idx'));
        if (!tbody || !Number.isInteger(idx) || idx < 0) return;
        const rows = auditTableRegistry.get(tbody);
        if (rows && rows[idx]) {
          window.openAuditPayloadModal(rows[idx]);
        }
      });
  `;
}
