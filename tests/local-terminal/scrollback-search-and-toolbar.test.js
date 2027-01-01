// @ts-check
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { renderTerminalDashboardView } from '../../src/local-terminal/dashboard-view.js';
import { createTerminalTools } from '../../src/local-terminal/tools.js';
import {
  extractTerminalBufferText,
  formatAsciicastV2,
  sanitizeExportFilename,
} from '../../src/local-terminal/export-helpers.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');

function makeSearchCtx(output = '') {
  return {
    getSecurity: () => ({ readOnly: false }),
    pty: {
      readSession: () => ({ output }),
      listSessions: () => [{ id: 'sess-1', cols: 100, rows: 24 }],
    },
  };
}

describe('terminal_search_scrollback modes', () => {
  const sampleLog = [
    'Starting deployment pipeline',
    'Connected to database cluster',
    'ERROR: authentication failed for Authorization: Bearer sk-1234567890abcdef123456',
    'Retrying connection in 5s',
    'Deployment succeeded cleanly',
  ].join('\n');

  const tools = createTerminalTools({
    getPresets: () => [],
  });
  const searchTool = tools.find((t) => t.name === 'terminal_search_scrollback');
  assert.ok(searchTool, 'terminal_search_scrollback should be registered');

  it('defaults to substring mode when mode is omitted', async () => {
    const res = /** @type {Record<string, any>} */ (
      await searchTool.handler({ session_id: 'sess-1', query: 'retrying' }, makeSearchCtx(sampleLog))
    );
    assert.equal(res.mode, 'substring');
    assert.equal(res.isRegex, false);
    assert.equal(res.matchCount, 1);
    assert.equal(res.matches[0].lineNumber, 4);
  });

  it('supports explicit regex mode and preserves isRegex fallback', async () => {
    const res1 = /** @type {Record<string, any>} */ (
      await searchTool.handler(
        { session_id: 'sess-1', query: '^ERROR:.*failed', mode: 'regex' },
        makeSearchCtx(sampleLog)
      )
    );
    assert.equal(res1.mode, 'regex');
    assert.equal(res1.isRegex, true);
    assert.equal(res1.matchCount, 1);
    assert.equal(res1.matches[0].lineNumber, 3);
    assert.ok(!res1.matches[0].text.includes('sk-1234567890abcdef123456'), 'should redact inline credentials');

    const res2 = /** @type {Record<string, any>} */ (
      await searchTool.handler({ session_id: 'sess-1', query: 'cluster$', is_regex: true }, makeSearchCtx(sampleLog))
    );
    assert.equal(res2.mode, 'regex');
    assert.equal(res2.matchCount, 1);
    assert.equal(res2.matches[0].lineNumber, 2);
  });

  it('supports linear-time fuzzy mode via @leeoniya/ufuzzy', async () => {
    const res = /** @type {Record<string, any>} */ (
      await searchTool.handler(
        { session_id: 'sess-1', query: 'deploymnt suceeded', mode: 'fuzzy', max_matches: 5, context_lines: 1 },
        makeSearchCtx(sampleLog)
      )
    );
    assert.equal(res.mode, 'fuzzy');
    assert.equal(res.isRegex, false);
    assert.ok(res.matchCount >= 1);
    assert.ok(res.matches.some((/** @type {{ lineNumber: number }} */ m) => m.lineNumber === 5));
    assert.ok(Array.isArray(res.matches[0].before));
  });
});

describe('xterm-client export helpers', () => {
  it('sanitizes export filenames safely', () => {
    assert.equal(sanitizeExportFilename('sess/1:alpha', 'txt'), 'terminal-sess-1-alpha.txt');
    assert.equal(sanitizeExportFilename('my_session.2', 'cast'), 'terminal-my_session.2.cast');
    assert.equal(sanitizeExportFilename('   ', 'txt'), 'terminal-session.txt');
  });

  it('formats asciicast v2 JSONL preserving ANSI sequences', () => {
    const raw = '\x1b[32mOK\x1b[0m\n';
    const cast = formatAsciicastV2(raw, { sessionId: 's1', width: 80, height: 24, timestamp: 1700000000 });
    const lines = cast.trim().split('\n');
    assert.equal(lines.length, 2);
    const header = JSON.parse(lines[0]);
    assert.equal(header.version, 2);
    assert.equal(header.width, 80);
    assert.equal(header.height, 24);
    assert.equal(header.timestamp, 1700000000);
    const event = JSON.parse(lines[1]);
    assert.deepEqual(event, [0, 'o', raw]);
  });

  it('extracts buffer text and trims trailing blank lines', () => {
    const lines = ['first line', 'second line   ', '', ''];
    const mockTerm = {
      buffer: {
        active: {
          length: lines.length,
          getLine: (/** @type {number} */ i) => ({
            translateToString: (trimRight = false) => (trimRight ? lines[i].trimEnd() : lines[i]),
          }),
        },
      },
    };
    assert.equal(extractTerminalBufferText(mockTerm), 'first line\nsecond line');
    assert.equal(extractTerminalBufferText(null), '');
  });
});

describe('Live Terminal dashboard toolbar & MCP App quick actions', () => {
  it('renders Reconnect, Ctrl+C, Export .txt, and Export .cast toolbar buttons', () => {
    const html = renderTerminalDashboardView({
      readOnly: false,
      approvalRequired: false,
      allowElevated: false,
      maxSessions: 8,
      idleTimeoutMs: 60000,
      presets: [],
      sessions: [
        {
          id: 'sess-1',
          shell: 'bash',
          cwd: '/tmp',
          pid: 1234,
          backend: 'pty',
          alive: true,
          exitCode: null,
          cols: 80,
          rows: 24,
          bufferedBytes: 0,
          nextOffset: 0,
          createdAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
        },
      ],
      disabledTools: [],
      audit: [],
      services: [],
    });
    assert.ok(html.includes('id="xterm-btn-reconnect"'));
    assert.ok(html.includes('id="xterm-btn-ctrlc"'));
    assert.ok(html.includes('id="xterm-btn-export-txt"'));
    assert.ok(html.includes('id="xterm-btn-export-cast"'));
  });

  it('includes Ctrl+C, Clear, and scrollback search bar in MCP App template', () => {
    const tpl = readFileSync(path.join(ROOT_DIR, 'src', 'local-terminal', 'mcp-app', 'template.html'), 'utf8');
    assert.ok(tpl.includes('id="btn-ctrl-c"'));
    assert.ok(tpl.includes('id="btn-clear-output"'));
    assert.ok(tpl.includes('id="input-search-scrollback"'));
    assert.ok(tpl.includes('id="search-mode"'));
    assert.ok(tpl.includes('id="btn-search-scrollback"'));
    assert.ok(tpl.includes('id="btn-clear-search"'));
  });
});
