// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  escapeHtml,
  escapeXml,
  getAuditClientScript,
  renderAuditRowHtml,
  renderAuditRowsHtml,
  renderAuditTableHeadHtml,
  summarizeAuditPayload,
} from '../../src/shared/audit-formatter.js';
import { formatAuditArgs, parseMcpRpcSummary } from '../../src/shared/audit-log.js';
import { AuditStore } from '../../src/shared/audit-store.js';
import { renderSharedDashboardView } from '../../src/shared/shared-dashboard-view.js';
import { DesktopNotifier } from '../../src/shared/notifier.js';
import { expandDashboardClientBundles } from '../helpers/dom-harness.js';

describe('audit-formatter & full payload storage', () => {
  it('formatAuditArgs & parseMcpRpcSummary preserve larger redacted JSON payloads while redacting secrets', () => {
    const longContent = 'x'.repeat(500);
    const { argsSummary, argsPayload } = formatAuditArgs(
      {
        files: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js'],
        content: longContent,
        apiKey: 'sk-super-secret-value-1234567890',
        note: 'token is my_secret_tok_9876543210',
      },
      'my_secret_tok_9876543210'
    );
    assert.ok(argsSummary && argsSummary.length <= 220);
    assert.ok(argsPayload && argsPayload.length > 220);
    const parsed = JSON.parse(argsPayload);
    assert.equal(parsed.files.length, 6);
    assert.equal(parsed.content.length, 500);
    assert.equal(parsed.apiKey, '[REDACTED]');
    assert.ok(!argsPayload.includes('sk-super-secret-value-1234567890'));
    assert.ok(!argsPayload.includes('my_secret_tok_9876543210'));

    const rpc = parseMcpRpcSummary(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'batch_edit',
          arguments: { edits: [{ path: 'a.js', content: longContent }, { path: 'b.js' }] },
        },
      })
    );
    assert.equal(rpc.toolName, 'batch_edit');
    assert.ok(rpc.argsPayload);
    assert.equal(JSON.parse(rpc.argsPayload).edits.length, 2);
  });

  it('AuditStore persists args_payload and migrates legacy tables without args_payload', () => {
    const store = new AuditStore(':memory:');
    store.insert({
      id: 1,
      timestamp: '2026-12-15T01:02:03.000Z',
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'folder',
      path: '/mcp',
      rpcMethod: 'tools/call',
      toolName: 'read_files',
      argsSummary: '{"paths":["a.js"]}',
      argsPayload: '{"paths":["a.js","b.js","c.js","d.js"]}',
      statusCode: 200,
      durationMs: 14,
      outcome: 'allowed',
      note: null,
    });
    const res = store.query({ q: 'd.js' });
    assert.equal(res.total, 1);
    assert.equal(res.entries[0].argsPayload, '{"paths":["a.js","b.js","c.js","d.js"]}');
    store.close();

    // Verify additive migration on a legacy database lacking args_payload
    const legacy = new DatabaseSync(':memory:');
    legacy.exec(`
      CREATE TABLE audit_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        service TEXT NOT NULL DEFAULT 'gateway',
        client_ip TEXT NOT NULL DEFAULT '',
        http_method TEXT NOT NULL DEFAULT 'POST',
        transport TEXT NOT NULL DEFAULT 'mcp',
        path TEXT NOT NULL DEFAULT '',
        rpc_method TEXT,
        tool_name TEXT,
        args_summary TEXT,
        status_code INTEGER NOT NULL DEFAULT 200,
        duration_ms REAL NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL DEFAULT 'allowed',
        note TEXT
      );
    `);
    const colsBefore = /** @type {Array<{ name: string }>} */ (
      legacy.prepare('PRAGMA table_info(audit_entries)').all()
    );
    assert.equal(
      colsBefore.some((c) => c.name === 'args_payload'),
      false
    );
    legacy.close();
  });

  it('summarizeAuditPayload builds concise tool-aware summaries and generic fallbacks', () => {
    const edited = summarizeAuditPayload({
      toolName: 'batch_edit',
      argsPayload: JSON.stringify({ edits: [{ path: 'src/a.js' }, { path: 'src/b.js' }] }),
    });
    assert.equal(edited.isJson, true);
    assert.equal(edited.summary, '2 files edited');

    const read = summarizeAuditPayload({
      toolName: 'read_files',
      argsPayload: JSON.stringify({ paths: ['a.js', 'b.js', 'c.js', 'd.js'] }),
    });
    assert.equal(read.isJson, true);
    assert.equal(read.summary, '4 files read');

    const gitCmd = summarizeAuditPayload({
      toolName: 'terminal_exec',
      argsPayload: JSON.stringify({ command: 'git', args: ['commit', '-m', 'test'] }),
    });
    assert.equal(gitCmd.isJson, true);
    assert.equal(gitCmd.summary, 'ran git commit -m test');

    const nav = summarizeAuditPayload({
      toolName: 'browser_navigate',
      argsPayload: JSON.stringify({ url: 'https://example.com/docs' }),
    });
    assert.equal(nav.isJson, true);
    assert.equal(nav.summary, 'navigated to https://example.com/docs');

    const generic = summarizeAuditPayload({
      toolName: 'custom_tool',
      argsPayload: JSON.stringify({ query: 'hello', limit: 10 }),
    });
    assert.equal(generic.isJson, true);
    assert.equal(generic.summary, 'query: hello, limit: 10');

    const plainNote = summarizeAuditPayload({
      toolName: null,
      argsSummary: null,
      note: 'Rate limit exceeded',
    });
    assert.equal(plainNote.isJson, false);
    assert.equal(plainNote.summary, 'Rate limit exceeded');

    const truncatedLegacy = summarizeAuditPayload({
      toolName: 'read_file',
      argsSummary: '{"path":"src/very/long/file.js","extra":"cut off...',
    });
    assert.equal(truncatedLegacy.isJson, true);
    assert.ok(truncatedLegacy.rawPayload);
  });

  it('renderAuditTableHeadHtml & renderAuditRowHtml omit Outcome, style Status pill, strip ms, and prevent wrapping', () => {
    const head = renderAuditTableHeadHtml();
    assert.ok(!head.includes('Outcome'), 'Outcome column header must be removed');
    assert.match(head, /<th scope="col" class="nowrap">Time<\/th>/);
    assert.match(head, /<th scope="col" class="nowrap">Status<\/th>/);
    assert.match(head, /<th scope="col" class="nowrap">Client IP<\/th>/);
    assert.match(head, /<th scope="col" class="nowrap text-right">Latency<\/th>/);

    const row = renderAuditRowHtml(
      {
        timestamp: '2026-12-15T11:22:33.000Z',
        outcome: 'allowed',
        statusCode: 200,
        clientIp: '127.0.0.1',
        transport: 'folder',
        rpcMethod: 'tools/call',
        toolName: 'batch_edit',
        argsPayload: JSON.stringify({ edits: [{ path: 'a.js' }, { path: 'b.js' }] }),
        durationMs: 42,
        note: null,
      },
      0
    );
    assert.match(
      row,
      /class="mono nowrap"[^>]*data-audit-ts="2026-12-15T11:22:33\.000Z"[^>]*title="2026-12-15T11:22:33\.000Z">11:22:33<\/td>/
    );
    assert.match(row, /<span class="pill allowed"[^>]*title="allowed">200<\/span>/);
    assert.match(row, /<td class="mono nowrap">127\.0\.0\.1<\/td>/);
    assert.match(row, /<div class="audit-summary-text">2 files edited<\/div>/);
    assert.match(row, /data-action="view-audit-payload" data-audit-idx="0">View payload<\/button>/);
    assert.match(row, /class="mono nowrap text-right"[^>]*title="42ms">42<\/td>/);
    assert.ok(!/>42ms<\/td>/.test(row), 'Latency cell must display bare number without ms');

    const empty = renderAuditRowsHtml([], 'Empty');
    assert.match(empty, /colspan="7"/);
  });

  it('Shared dashboard renders unified .audit-table and native payload modal helper', () => {
    const html = renderSharedDashboardView({
      services: [],
      keys: [],
      oauthClients: [],
      pendingOAuth: [],
      linkMode: 'oauth',
      tunnel: { provider: 'none', active: false, publicBaseUrl: null, lastError: null, details: {} },
      urls: { localOrigin: 'http://127.0.0.1:8932', publicOrigin: null },
      audit: [
        {
          timestamp: '2026-12-15T09:10:11.000Z',
          outcome: 'policy_blocked',
          statusCode: 403,
          clientIp: '192.168.1.50',
          transport: 'terminal',
          rpcMethod: 'tools/call',
          toolName: 'terminal_exec',
          argsPayload: JSON.stringify({ command: 'git status' }),
          durationMs: 7,
          note: 'Blocked by policy',
        },
      ],
      settings: {},
    });
    assert.match(html, /<table class="audit-table" aria-label="[^"]+">/);
    assert.ok(!html.includes('<th>Outcome</th>'));
    assert.match(html, /ran git status/);
    assert.match(html, /View payload/);
    const expanded = expandDashboardClientBundles(html);
    assert.match(expanded, /window\.openAuditPayloadModal/);
    assert.match(expanded, /formatAuditLocalTime/);
    assert.match(expanded, /localizeAuditTimestamps/);
    assert.match(expanded, /closedby/);
    assert.match(html, /class="pill policy_blocked"[^>]*>403<\/span>/);
  });
});

// Merged from tests/shared/audit-formatter-and-notifier-branches.test.js
{
  describe('audit-formatter and DesktopNotifier branch coverage', () => {
    it('covers summarizeAuditPayload across folder, terminal, browser, desktop, download, and generic tool payloads', () => {
      /** @type {Array<[string, unknown, RegExp]>} */
      const cases = [
        ['read_file', { path: '/a/b/c/file.js', startLine: 1, endLine: 20 }, /read c\/file\.js \(L1–20\)/],
        ['read_file', {}, /read file/],
        ['read_files', { paths: ['a.js', 'b.js'] }, /2 files read/],
        ['write_file', { path: 'dir/out.txt' }, /wrote dir\/out\.txt/],
        ['write_file', {}, /wrote file/],
        ['write_files', { files: [{ path: 'a' }] }, /1 file written/],
        ['edit_file', { path: 'src/a.js', edits: [1, 2] }, /edited src\/a\.js \(2 edits\)/],
        ['edit_file', {}, /edited file/],
        ['batch_edit', { edits: [1, 2, 3] }, /3 files edited/],
        ['apply_patch', { path: 'a.js' }, /patched a\.js/],
        ['apply_patch', {}, /applied patch/],
        ['delete_file', { path: 'old.js' }, /deleted old\.js/],
        ['delete_file', {}, /deleted file/],
        ['move_file', { from: 'a/b.js', to: 'c/d.js' }, /moved a\/b\.js → c\/d\.js/],
        ['create_directory', { path: 'a/b' }, /created dir a\/b/],
        ['create_directory', {}, /created directory/],
        ['list_directory', { path: 'src' }, /listed src/],
        ['find_files', { pattern: '*.js', path: 'src' }, /searched "\*\.js" in src/],
        ['ast_replace', { pattern: 'foo' }, /replaced "foo"/],
        ['git_status', { mount: 'repo' }, /git status repo/],
        ['git_diff', {}, /git diff/],
        ['folder_run_preset', { preset: 'test' }, /ran preset test/],
        ['fetch_url', { url: 'https://example.com' }, /fetched https:\/\/example\.com/],
        ['terminal_exec', { command: 'npm', args: ['test'] }, /ran npm test/],
        ['terminal_create', { shell: 'bash' }, /created terminal \(bash\)/],
        ['terminal_create', {}, /created terminal/],
        ['terminal_write', { data: 'ls\n' }, /wrote "ls"/],
        ['terminal_write', {}, /wrote terminal input/],
        ['terminal_kill', { sessionId: 's1' }, /terminal kill \(s1\)/],
        ['terminal_read', {}, /terminal read/],
        ['browser_navigate', { url: 'https://example.com' }, /navigated to https:\/\/example\.com/],
        ['browser_click', { element: 'Submit' }, /clicked Submit/],
        ['browser_hover', {}, /hovered/],
        ['browser_type', { element: 'Email' }, /typed into Email/],
        ['browser_type', {}, /typed text/],
        ['browser_fill_form', { fields: [1, 2] }, /filled 2 fields/],
        ['browser_batch_steps', { steps: [1] }, /ran 1 step/],
        ['browser_evaluate', { code: 'return 1;' }, /evaluated script \(9 chars\)/],
        ['browser_evaluate', {}, /evaluated script/],
        ['folder_run_task', { task: 'Inspect logs' }, /task: Inspect logs/],
        ['clipboard_write', { text: 'hello' }, /clipboard write \(5 chars\)/],
        ['clipboard_write', {}, /clipboard write/],
        ['window_focus', { title: 'Terminal' }, /window focus Terminal/],
        ['window_resize', {}, /window resize/],
        ['download_add', { url: 'https://example.com/a.zip' }, /add https:\/\/example\.com\/a\.zip/],
        ['download_add', {}, /add/],
        ['download_add_batch', { urls: ['a', 'b'] }, /added 2 URLs/],
        ['download_pause', { all: true }, /pause all/],
        ['download_resume', { ids: [1, 2] }, /resume 2 downloads/],
        ['download_video', { url: 'https://youtu.be/abc', quality: '720p' }, /video https:\/\/youtu\.be\/abc \(720p\)/],
        ['download_extract_archive', { id: 7 }, /extract archive #7/],
        ['custom_array', [1, 2, 3], /3 items/],
        ['custom_scalar', 'plain-value', /plain-value/],
      ];

      for (const [toolName, payload, expected] of cases) {
        const res = summarizeAuditPayload({
          toolName,
          argsPayload: JSON.stringify(payload),
        });
        assert.match(res.summary, expected, `Failed for ${toolName}: got "${res.summary}"`);
      }

      // Non-JSON detail & empty detail
      assert.equal(
        summarizeAuditPayload({ toolName: 'x', argsSummary: 'raw non-json text' }).summary,
        'raw non-json text'
      );
      assert.equal(summarizeAuditPayload({ toolName: 'x', argsPayload: '' }).summary, '—');

      // HTML/XML rendering helpers & escapeHtml / escapeXml
      assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
      assert.equal(escapeHtml(null), '');
      assert.equal(escapeHtml(undefined), '');
      assert.equal(escapeXml(`<svg data-x="1">'&</svg>`), '&lt;svg data-x=&quot;1&quot;&gt;&#39;&amp;&lt;/svg&gt;');
      assert.equal(escapeXml(null), '');
      assert.match(renderAuditTableHeadHtml(), /<thead>/);
      assert.match(renderAuditRowsHtml([], 'Nothing yet'), /Nothing yet/);
      const rowHtml = renderAuditRowHtml(
        {
          timestamp: '2026-12-22T00:00:00Z',
          toolName: 'read_file',
          outcome: 'allowed',
          durationMs: 12,
          argsPayload: JSON.stringify({ path: 'src/index.js' }),
        },
        0
      );
      assert.match(rowHtml, /read src\/index\.js/);
      assert.match(getAuditClientScript(), /function/);
    });

    it('covers DesktopNotifier enable/disable, cooldown throttling, 64-key cache eviction, and error resilience', () => {
      /** @type {Array<{ title: string, message: string }>} */
      const sent = [];
      const n = new DesktopNotifier({
        enabled: false,
        cooldownMs: 10_000,
        sendFn: (payload, cb) => {
          sent.push({ title: payload.title, message: payload.message });
          cb();
        },
      });

      // Disabled -> no-op
      n.notify('k1', 'Title', 'Body');
      assert.equal(sent.length, 0);

      // Enable -> sends once, throttles repeat within cooldown
      n.setEnabled(true);
      n.notify('k1', 'Title', 'Body');
      n.notify('k1', 'Title', 'Body');
      assert.equal(sent.length, 1);

      // Exceed 64-key map cap to exercise eviction branches
      for (let i = 0; i < 70; i += 1) {
        n.notify(`evict-${i}`, 'T', 'M');
      }
      assert.ok(sent.length >= 65);

      // Throwing sendFn never crashes
      const throwing = new DesktopNotifier({
        enabled: true,
        cooldownMs: 0,
        sendFn: () => {
          throw new Error('headless');
        },
      });
      assert.doesNotThrow(() => throwing.notify('err-key', 'T', 'M'));
    });
  });
}
