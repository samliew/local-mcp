// @ts-check
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { LocalTerminalService } from '../../src/local-terminal/service.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { expandDashboardClientBundles } from '../helpers/dom-harness.js';

describe('Wave 3: Tool Playground & Live Terminal Dashboard', () => {
  /** @type {DashboardServer} */
  let dashboard;
  /** @type {ServiceRegistry} */
  let registry;
  /** @type {LocalTerminalService} */
  let termSvc;
  let baseUrl = '';

  before(async () => {
    registry = new ServiceRegistry();
    const echoSvc = new McpServiceBase({
      id: 'echo',
      name: 'Echo Service',
      description: 'Test echo',
      routePrefix: '/echo',
      scopes: ['echo:read'],
    });
    echoSvc.registerTool({
      name: 'echo_msg',
      category: 'read',
      requiredScope: 'echo:read',
      description: 'Echoes a message',
      inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
      handler: async (args) => ({ echoed: String(args.msg || '') }),
    });
    await echoSvc.start();
    registry.register(echoSvc);

    termSvc = new LocalTerminalService({ approvalRequired: false });
    await termSvc.start();
    registry.register(termSvc);

    const auditLog = new AuditLog({ maxEntries: 50 });
    dashboard = new DashboardServer({
      listenPort: 0,
      auditLog,
      registry,
      controller: {
        getStatusSnapshot: async () => ({ proxy: { paused: false } }),
        setPaused: async () => ({}),
        setFunnelEnabled: async () => ({}),
        rotateToken: async () => ({}),
        restartPlaywright: async () => ({}),
        clearAuditLog: async () => ({}),
        requestShutdown: async () => {},
        getTerminalDashboardState: async () => ({
          services: registry.list().map((s) => s.getStatus()),
          sessions: termSvc.pty.listSessions(),
          readOnly: false,
          approvalRequired: false,
          maxSessions: 8,
        }),
        killTerminalSession: async (sessionId) => {
          if (sessionId === 'throw-unknown') {
            throw new Error(`Unknown terminal session "${sessionId}".`);
          }
          return { killed: await termSvc.pty.killSession(sessionId) };
        },
      },
    });
    await dashboard.start();
    baseUrl = `http://127.0.0.1:${dashboard.getPort()}`;
  });

  after(async () => {
    await dashboard.stop();
    await termSvc.stop();
  });

  it('serves /playground, /api/playground/tools, and executes tools via /api/playground/invoke', async () => {
    const htmlRes = await fetch(`${baseUrl}/playground`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Tool Playground'));
    assert.ok(html.includes('echo_msg'));

    const listRes = await fetch(`${baseUrl}/api/playground/tools`);
    assert.equal(listRes.status, 200);
    const listJson = /** @type {{ tools: Array<{ name: string }> }} */ (await listRes.json());
    assert.ok(listJson.tools.some((t) => t.name === 'echo_msg'));

    const invokeRes = await fetch(`${baseUrl}/api/playground/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ service: 'echo', tool: 'echo_msg', arguments: { msg: 'hi-playground' } }),
    });
    assert.equal(invokeRes.status, 200);
    const invokeJson = /** @type {{ result: { content: Array<{ text: string }> } }} */ (await invokeRes.json());
    assert.ok(invokeJson.result.content[0].text.includes('hi-playground'));
  });

  it('serves xterm + idiomorph assets and renders Live Terminal search, safe links, and WebGL fallback on /terminal', async () => {
    const [jsRes, cssRes, idioRes, termHtmlRes] = await Promise.all([
      fetch(`${baseUrl}/assets/xterm.bundle.js`),
      fetch(`${baseUrl}/assets/xterm.css`),
      fetch(`${baseUrl}/assets/idiomorph.bundle.js`),
      fetch(`${baseUrl}/terminal`),
    ]);
    assert.equal(jsRes.status, 200);
    assert.equal(cssRes.status, 200);
    assert.equal(idioRes.status, 200);
    assert.equal(termHtmlRes.status, 200);
    const [xtermJs, idioJs, termHtml] = await Promise.all([jsRes.text(), idioRes.text(), termHtmlRes.text()]);
    assert.ok(xtermJs.includes('SearchAddon') && xtermJs.includes('WebLinksAddon') && xtermJs.includes('WebglAddon'));
    assert.ok(idioJs.includes('Idiomorph'));
    assert.ok(termHtml.includes('sec-terminal-live'));
    assert.ok(termHtml.includes('/assets/xterm.bundle.js'));
    assert.ok(termHtml.includes('/assets/idiomorph.bundle.js'));
    assert.ok(termHtml.includes('id="xterm-search-input"'));
    assert.ok(termHtml.includes('id="xterm-search-prev"'));
    assert.ok(termHtml.includes('id="xterm-search-next"'));
    assert.ok(termHtml.includes('openSafeWebLink'));
    assert.ok(termHtml.includes('onContextLoss'));
    assert.ok(expandDashboardClientBundles(termHtml).includes('window.Idiomorph.morph'));
  });

  it('supports PtyManager.subscribe() and /api/terminal/input + /resize', async () => {
    const info = await termSvc.pty.createSession({});
    /** @type {string[]} */
    const chunks = [];
    const unsub = termSvc.pty.subscribe(info.id, (chunk) => chunks.push(chunk));
    try {
      const inputRes = await fetch(`${baseUrl}/api/terminal/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ id: info.id, data: 'echo wave3_ok\r\n' }),
      });
      assert.equal(inputRes.status, 200);

      const resizeRes = await fetch(`${baseUrl}/api/terminal/resize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ id: info.id, cols: 100, rows: 30 }),
      });
      assert.equal(resizeRes.status, 200);
      assert.equal(typeof unsub, 'function');
    } finally {
      unsub();
      await termSvc.pty.killSession(info.id);
    }
  });

  it('passes waitMs: 0 on /api/terminal/input and maps unknown/dead session errors to 404/400', async () => {
    /** @type {unknown} */
    let capturedOpts = null;
    const origWrite = termSvc.pty.writeSession.bind(termSvc.pty);
    termSvc.pty.writeSession = async (id, input, opts) => {
      capturedOpts = opts;
      if (id === 'dead-session') {
        throw new Error(`Terminal session "${id}" has already exited (code 0).`);
      }
      return origWrite(id, input, opts);
    };
    try {
      const info = await termSvc.pty.createSession({});
      try {
        const okRes = await fetch(`${baseUrl}/api/terminal/input`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl },
          body: JSON.stringify({ id: info.id, data: 'echo fast\r\n' }),
        });
        assert.equal(okRes.status, 200);
        assert.deepEqual(capturedOpts, { waitMs: 0 });
      } finally {
        await termSvc.pty.killSession(info.id);
      }

      const missingInput = await fetch(`${baseUrl}/api/terminal/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ id: 'missing-session', data: 'x' }),
      });
      assert.equal(missingInput.status, 404);

      const exitedInput = await fetch(`${baseUrl}/api/terminal/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ id: 'dead-session', data: 'x' }),
      });
      assert.equal(exitedInput.status, 400);

      const missingResize = await fetch(`${baseUrl}/api/terminal/resize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ id: 'missing-session', cols: 100, rows: 30 }),
      });
      assert.equal(missingResize.status, 404);

      const blankKill = await fetch(`${baseUrl}/api/terminal/sessions/kill`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ sessionId: '  ' }),
      });
      assert.equal(blankKill.status, 400);

      const missingKill = await fetch(`${baseUrl}/api/terminal/sessions/kill`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ sessionId: 'throw-unknown' }),
      });
      assert.equal(missingKill.status, 404);
    } finally {
      termSvc.pty.writeSession = origWrite;
    }
  });

  it('UI-H7: renders #pg-form with novalidate and validates required fields in JS when !rawDirty', async () => {
    const { renderPlaygroundParts } = await import('../../src/shared/dashboard-playground.js');
    const parts = renderPlaygroundParts([
      {
        service: 'folder',
        name: 'read_file',
        description: 'Reads a file',
        inputSchema: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string', description: 'File path' } },
        },
      },
    ]);
    assert.match(parts.bodyHtml, /<form id="pg-form"[^>]*\bnovalidate\b/);
    assert.match(parts.scriptHtml, /if \(!rawDirty\) \{\s*const formErr = validateFormArgs\(\);/);
    assert.match(parts.scriptHtml, /el\.required \|\| el\.getAttribute\('aria-required'\) === 'true'/);
  });
});
