// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getCommandPaletteClientScript,
  renderCommandPaletteHtml,
  renderCommandPaletteTriggerHtml,
  scoreCommandMatch,
} from '../../src/shared/dashboard-command-palette.js';
import { renderDashboardShell } from '../../src/shared/dashboard-shell.js';

describe('Dashboard Command Palette', () => {
  it('scores exact, prefix, keyword, substring, multi-token, and subsequence matches', () => {
    const item = {
      label: 'Toggle Global Read-Only Mode',
      group: 'Operator Controls',
      keywords: 'ro readonly lock safety',
    };
    assert.equal(scoreCommandMatch('', item), 0);
    assert.equal(scoreCommandMatch('Toggle Global Read-Only Mode', item), 1000);
    assert.ok(scoreCommandMatch('toggle', item) >= 700);
    assert.equal(scoreCommandMatch('ro', item), 750);
    assert.ok(scoreCommandMatch('Read-Only', item) > 500);
    assert.ok(scoreCommandMatch('operator', item) > 350);
    assert.ok(scoreCommandMatch('toggle lock', item) > 250);
    assert.ok(scoreCommandMatch('tgrm', item) > 0);
    assert.equal(scoreCommandMatch('zzzzzz', item), -1);
  });

  it('renders accessible trigger button, dialog outside <main>, and client script hooks', () => {
    const trigger = renderCommandPaletteTriggerHtml();
    assert.match(trigger, /id="lmcp-cmd-trigger"/);
    assert.match(trigger, /aria-controls="lmcp-cmd-palette"/);
    assert.match(trigger, /Ctrl\+K/);

    const dialog = renderCommandPaletteHtml();
    assert.match(dialog, /<dialog id="lmcp-cmd-palette"/);
    assert.match(dialog, /role="combobox"/);
    assert.match(dialog, /role="listbox"/);

    const script = getCommandPaletteClientScript();
    assert.match(script, /isXtermFocused/);
    assert.match(script, /document\.contains\(prevFocus\)/);
    assert.match(script, /status === 404 \|\| status === 409/);
    assert.match(script, /lmcp:approvals-updated/);

    const fullHtml = renderDashboardShell({
      title: 'Shared',
      activeId: 'shared',
      navItems: [{ id: 'shared', label: 'Local MCP Dashboard', href: '/' }],
      bodyHtml: '<section id="sec-overview"><h2>Overview</h2></section>',
    });
    const mainCloseIdx = fullHtml.indexOf('</main>');
    const dialogIdx = fullHtml.indexOf('<dialog id="lmcp-cmd-palette"');
    assert.ok(mainCloseIdx > 0 && dialogIdx > mainCloseIdx, 'Command palette dialog must live outside <main>');
  });
});

it('command palette quick restart routes to /api/services/restart-all instead of /api/restart', () => {
  const script = getCommandPaletteClientScript();
  assert.match(script, /\/api\/services\/restart-all/);
});
