// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDesktopTaskAgentTools } from '../../src/local-desktop/task-agent.js';
import { focusDesktopWindow, resizeDesktopWindow } from '../../src/local-desktop/tools.js';

describe('local-desktop task-agent & tools branch coverage', () => {
  it('createDesktopTaskAgentTools covers missing router, disabled tools, read-only, scope, and match/timeout branches', async () => {
    /** @type {any} */
    let router = null;
    let readOnly = false;
    /** @type {Set<string>} */
    const disabled = new Set();
    /** @type {Map<string, any>} */
    const toolsMap = new Map();

    const tools = createDesktopTaskAgentTools({
      getLlmRouter: () => router,
      getTaskAgentSettings: () =>
        /** @type {any} */ ({
          enabled: true,
          maxSteps: 2,
          timeoutMs: 2000,
          llmTimeoutMs: 1500,
          approvalMode: 'auto',
          fallbackEnabled: true,
          visionFallback: false,
          localFallbackOrder: [],
          cloudFallbackOrder: [],
        }),
      getReadOnly: () => readOnly,
      getDisabledTools: () => disabled,
      getToolsMap: () => toolsMap,
      buildContext: () => ({}),
    });

    const analyze = /** @type {any} */ (tools.find((t) => t.name === 'desktop_analyze_screen'));
    const watch = /** @type {any} */ (tools.find((t) => t.name === 'desktop_watch_screen'));
    const transform = /** @type {any} */ (tools.find((t) => t.name === 'clipboard_transform'));

    await assert.rejects(() => analyze.handler({ question: 'q' }, {}), /not configured/);
    await assert.rejects(() => watch.handler({ condition: 'c' }, {}), /not configured/);
    await assert.rejects(() => transform.handler({ instruction: 'i' }, {}), /not configured/);

    let replyText = '{"matched":true,"observation":"done"}';
    router = {
      completeWithFallback: async () => ({
        text: replyText,
        toolCalls: [],
        providerId: 'mock',
        model: 'vision-1',
      }),
    };

    await assert.rejects(() => analyze.handler({ question: '   ' }, {}), /question is required/);
    await assert.rejects(() => watch.handler({ condition: '   ' }, {}), /condition is required/);
    await assert.rejects(() => transform.handler({ instruction: '   ' }, {}), /instruction is required/);

    disabled.add('screen_capture');
    await assert.rejects(() => analyze.handler({ question: 'what' }, {}), /disabled/);
    await assert.rejects(() => watch.handler({ condition: 'ready' }, {}), /disabled/);
    disabled.delete('screen_capture');

    await assert.rejects(() => analyze.handler({ question: 'what' }, {}), /not registered/);
    await assert.rejects(() => watch.handler({ condition: 'ready' }, {}), /not registered/);

    // screen_capture returning empty image data
    toolsMap.set('screen_capture', {
      name: 'screen_capture',
      description: 'cap',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({}),
    });
    await assert.rejects(() => analyze.handler({ question: 'what' }, {}), /did not return image data/);
    await assert.rejects(() => watch.handler({ condition: 'ready' }, {}), /did not return image data/);

    // Valid capture + active_window failure tolerated
    let frameNum = 0;
    toolsMap.set('screen_capture', {
      name: 'screen_capture',
      description: 'cap',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        frameNum += 1;
        return { __imageBlock: { data: `frame-${frameNum}`, mimeType: 'image/jpeg' } };
      },
    });
    toolsMap.set('active_window', {
      name: 'active_window',
      description: 'win',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        throw new Error('no win');
      },
    });

    replyText = 'An installer window is open';
    const analyzeRes = await analyze.handler({ question: 'describe', screen: '1', maxWidth: 800, quality: 70 }, {});
    assert.equal(analyzeRes.answer, 'An installer window is open');
    assert.equal(analyzeRes.activeWindow, null);

    replyText = '{"matched":true,"observation":"finished"}';
    const watchRes = await watch.handler({ condition: 'finished', timeoutMs: 2000, intervalMs: 1500 }, {});
    assert.equal(watchRes.matched, true);
    assert.equal(watchRes.observation, 'finished');

    // clipboard_transform guards
    disabled.add('clipboard_read');
    await assert.rejects(() => transform.handler({ instruction: 'trim' }, {}), /disabled/);
    disabled.delete('clipboard_read');

    readOnly = true;
    await assert.rejects(() => transform.handler({ instruction: 'trim', writeBack: true }, {}), /Read-Only/);
    readOnly = false;

    await assert.rejects(
      () => transform.handler({ instruction: 'trim', writeBack: true }, { scopes: ['desktop:read'] }),
      /Insufficient scope/
    );

    disabled.add('clipboard_write');
    await assert.rejects(
      () => transform.handler({ instruction: 'trim', writeBack: true }, { scopes: ['desktop:read', 'desktop:write'] }),
      /disabled/
    );
    disabled.delete('clipboard_write');
  });

  it(
    'focusDesktopWindow and resizeDesktopWindow reject invalid inputs on win32',
    { skip: process.platform !== 'win32' },
    async () => {
      await assert.rejects(() => focusDesktopWindow({ id: '-5' }), /Invalid window id/);
      await assert.rejects(() => focusDesktopWindow({}), /required/);
      await assert.rejects(
        () => resizeDesktopWindow({ id: 'abc', x: 0, y: 0, width: 100, height: 100 }),
        /Invalid window id/
      );
      await assert.rejects(() => resizeDesktopWindow({ x: 0, y: 0, width: 100, height: 100 }), /required/);
    }
  );
});
