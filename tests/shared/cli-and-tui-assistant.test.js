// @ts-check
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { runCliAsk } from '../../src/shared/cli-assistant.js';
import { renderTopBar } from '../../src/shared/tui/ansi.js';
import { renderAssistantView } from '../../src/shared/tui/views/assistant.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('CLI & TUI Operator Assistant', () => {
  it('runs local-mcp ask in offline fallback mode when daemon is unreachable', async () => {
    const dir = await createTempDir('lmcp-cli-asst-');
    let out = '';
    let err = '';
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on('data', (c) => {
      out += c.toString('utf8');
    });
    stderr.on('data', (c) => {
      err += c.toString('utf8');
    });

    const res = await runCliAsk('/help', {
      dataDir: dir,
      dashboardPort: 1,
      offline: true,
      stdout: /** @type {any} */ (stdout),
      stderr: /** @type {any} */ (stderr),
    });

    assert.equal(res.ok, true);
    assert.equal(res.mode, 'offline');
    assert.match(out, /Operator Assistant Commands/);
    assert.match(err, /offline/i);
  });

  it('renders TUI [6] Assistant tab and proposal banner', () => {
    const top = renderTopBar({ activeTab: 'assistant', width: 100 });
    assert.match(top.join('\n'), /\[6\] Assistant/);

    const lines = renderAssistantView(
      {
        info: { available: true, kind: 'local', providerName: 'Ollama', model: 'qwen2.5' },
        entries: [
          { role: 'user', content: 'Restart browser' },
          { role: 'assistant', content: 'Queued restart proposal.' },
        ],
        pendingProposals: [
          {
            actionId: 'act_1',
            tool: 'restart_service',
            summary: 'Restart service "browser"',
            risk: 'normal',
            status: 'pending',
          },
        ],
        inputBuffer: '/status',
        inputFocused: true,
        inFlight: true,
        progressLabel: 'Checking status…',
        scrollOffset: 0,
      },
      { width: 100, maxRows: 20 }
    );
    const joined = lines.join('\n');
    assert.match(joined, /Operator Assistant/);
    assert.match(joined, /Ollama/);
    assert.match(joined, /Pending Action/);
    assert.match(joined, /Working: Checking status/);
  });
});
