// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  escapeHtml,
  getAuditClientScript,
  renderAuditRowHtml,
  renderAuditRowsHtml,
  renderAuditTableHeadHtml,
  summarizeAuditPayload,
} from '../../src/shared/audit-formatter.js';
import { DesktopNotifier } from '../../src/shared/notifier.js';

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

    // HTML rendering helpers & escapeHtml
    assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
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
