// @ts-check
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { LocalTerminalService } from '../../src/local-terminal/service.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';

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
    assert.ok(termHtml.includes('window.Idiomorph.morph'));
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
});
