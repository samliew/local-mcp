// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { createElevatedWorkerRuntime, runElevatedWorkerCli } from '../../src/shared/elevated-worker.js';
import { LlmProviderRouter } from '../../src/shared/llm-providers.js';
import { createNdjsonParser, writeNdjson } from '../../src/shared/ndjson-ipc.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { UnifiedMcpGateway } from '../../src/shared/unified-mcp.js';
import { executeNightlyGitUpdate, executeUpdate, runNightlyUpdatePreflight } from '../../src/shared/update-manager.js';
import { createTempDir } from '../helpers/test-utils.js';

// ---------------------------------------------------------------------------
// elevated-worker.js
// ---------------------------------------------------------------------------

/**
 * Starts a local Unix domain socket IPC server mimicking the parent broker for elevated-worker tests.
 *
 * @param {string} pipeName
 * @param {{ onMessage?: (msg: any, sock: net.Socket) => void }} [opts]
 * @returns {Promise<{ server: net.Server, waitClient: () => Promise<net.Socket>, close: () => Promise<void> }>}
 */
async function startMockBroker(pipeName, opts = {}) {
  /** @type {(s: net.Socket) => void} */
  let resolveClient;
  const clientPromise = new Promise((resolve) => {
    resolveClient = resolve;
  });
  const server = net.createServer((sock) => {
    const parser = createNdjsonParser((msg) => {
      opts.onMessage?.(msg, sock);
    });
    sock.on('data', (chunk) => parser.push(chunk));
    sock.once('close', () => parser.end());
    resolveClient(sock);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipeName, () => resolve(undefined));
  });
  return {
    server,
    waitClient: () => clientPromise,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

test('elevated-worker: RPC capability guards, platform guards, pty spawn fallback, invalid/oversized frames', async (t) => {
  const dir = await createTempDir('lmcp-ew-deep-', t);
  const pipeHex = crypto.randomBytes(16).toString('hex');
  const pipeName =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\local-mcp-elevated-${pipeHex}`
      : path.join(dir, `local-mcp-elevated-${pipeHex}.sock`);
  const bootstrapPath = path.join(dir, 'bootstrap.json');
  const secret = crypto.randomBytes(32).toString('hex');

  await writeFile(
    bootstrapPath,
    JSON.stringify({
      pipeName,
      secret,
      parentPid: process.pid,
      maxCapabilities: ['terminal.pty', 'desktop.input', 'desktop.window', 'desktop.meshagent'],
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    }),
    'utf8'
  );

  /** @type {any[]} */
  const frames = [];
  /** @type {Map<number, (msg: any) => void>} */
  const pending = new Map();
  const broker = await startMockBroker(pipeName, {
    onMessage: (msg) => {
      frames.push(msg);
      if (msg && typeof msg.id === 'number') {
        const cb = pending.get(msg.id);
        if (cb) {
          pending.delete(msg.id);
          cb(msg);
        }
      }
    },
  });

  /** @type {Awaited<ReturnType<typeof createElevatedWorkerRuntime>>} */
  let runtime;
  /** @type {net.Socket} */
  let clientSock;
  try {
    runtime = await createElevatedWorkerRuntime({
      bootstrapPath,
      platform: 'linux',
      watchdogIntervalMs: 0,
      loadNodePtyFn: async () => null,
      handlers: {
        'custom.ping': async (params) => ({ pong: params.val }),
      },
    });
    clientSock = await broker.waitClient();
  } catch (err) {
    await broker.close();
    throw err;
  }
  let nextId = 1;
  /** @param {string} method @param {Record<string, unknown>} [params] */
  const rpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      writeNdjson(clientSock, { jsonrpc: '2.0', id, method, params });
    });

  try {
    // 1. Unknown method & custom handler
    const unknownRes = await rpc('nonexistent.method', {});
    assert.ok(unknownRes.error);
    const customRes = await rpc('custom.ping', { val: 42 });
    assert.equal(customRes.result?.pong, 42);

    // 2. Capability-disabled errors BEFORE enabling capabilities
    for (const m of ['terminal.pty.write', 'terminal.pty.resize', 'terminal.pty.kill']) {
      const r = await rpc(m, { sessionId: 'missing' });
      assert.match(String(r.error?.message), /CAPABILITY_DISABLED/);
    }
    for (const m of [
      'desktop.input.keyboardType',
      'desktop.input.mouseMove',
      'desktop.window.focus',
      'desktop.meshagent.exec',
    ]) {
      const r = await rpc(m, {});
      assert.match(String(r.error?.message), /CAPABILITY_DISABLED/);
    }

    // 3. Ping & enable capabilities
    const pingRes = await rpc('ping', {});
    assert.equal(pingRes.result?.ok, true);
    const grantRes = await rpc('setCapabilities', {
      capabilities: ['terminal.pty', 'desktop.input', 'desktop.window', 'desktop.meshagent'],
    });
    assert.equal(grantRes.result?.capabilities?.length, 4);
    const cancelRes = await rpc('desktop.input.cancel', { requestId: 'nonexistent' });
    assert.equal(cancelRes.result?.ok, true);

    // 4. Platform guards on linux for desktop.*
    for (const m of [
      'desktop.input.keyboardType',
      'desktop.input.mouseMove',
      'desktop.window.focus',
      'desktop.meshagent.exec',
    ]) {
      const r = await rpc(m, { text: 'hi', requestId: 'req-1' });
      assert.match(String(r.error?.message), /only supported on win32/i);
    }

    // 5. Missing PTY session errors
    assert.match(
      String((await rpc('terminal.pty.write', { sessionId: 'nope', data: 'x' })).error?.message),
      /not found/i
    );
    assert.match(
      String((await rpc('terminal.pty.resize', { sessionId: 'nope', cols: 80, rows: 24 })).error?.message),
      /not found/i
    );

    // 6. Disallowed shell error, then spawn fallback PTY (/bin/sh), write, resize, kill
    const badShell = await rpc('terminal.pty.create', { shell: '/usr/bin/not-a-shell', cwd: dir });
    assert.match(String(badShell.error?.message), /not a permitted system shell/i);
    const spawnRes = await rpc('terminal.pty.create', {
      shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      args: process.platform === 'win32' ? ['/c', 'more'] : ['-c', 'cat'],
      cwd: dir,
    });
    assert.ok(spawnRes.result?.backend === 'spawn' || spawnRes.result?.backend === 'node-pty');
    const sessId = spawnRes.result?.id;
    assert.ok(sessId);
    const resizeRes = await rpc('terminal.pty.resize', { sessionId: sessId, cols: 100, rows: 30 });
    assert.equal(resizeRes.result?.ok, true);
    const writeRes = await rpc('terminal.pty.write', { sessionId: sessId, data: 'hello\n' });
    assert.equal(writeRes.result?.ok, true);
    await new Promise((r) => setTimeout(r, 30));
    const killRes = await rpc('terminal.pty.kill', { sessionId: sessId });
    assert.ok(killRes.result);

    // 7. Invalid JSON frame returns -32700 parse error
    clientSock.write('not-valid-json\n');
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(frames.some((f) => f?.error?.code === -32700));
  } finally {
    await runtime.stop();
    clientSock.destroy();
    await broker.close();
  }
});

test('elevated-worker: oversized frame closes worker cleanly and CLI rejects missing bootstrap', async (t) => {
  const dir = await createTempDir('lmcp-ew-ovf-', t);
  const pipeHex = crypto.randomBytes(16).toString('hex');
  const pipeName =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\local-mcp-elevated-${pipeHex}`
      : path.join(dir, `local-mcp-elevated-${pipeHex}.sock`);
  const bootstrapPath = path.join(dir, 'bootstrap.json');
  await writeFile(
    bootstrapPath,
    JSON.stringify({
      pipeName,
      secret: crypto.randomBytes(32).toString('hex'),
      parentPid: process.pid,
      maxCapabilities: ['terminal.pty'],
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    }),
    'utf8'
  );
  /** @type {any[]} */
  const frames = [];
  const broker = await startMockBroker(pipeName, {
    onMessage: (msg) => frames.push(msg),
  });
  try {
    const runtime = await createElevatedWorkerRuntime({ bootstrapPath, platform: 'linux', watchdogIntervalMs: 0 });
    const sock = await broker.waitClient();
    sock.write('x'.repeat(70 * 1024) + '\n');
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(frames.some((f) => f?.error?.code === -32600));
    await runtime.stop();
    sock.destroy();
  } finally {
    await broker.close();
  }

  await assert.rejects(() => runElevatedWorkerCli(['--bootstrap', path.join(dir, 'missing.json')]));
});

// ---------------------------------------------------------------------------
// update-manager.js
// ---------------------------------------------------------------------------

test('update-manager: runNightlyUpdatePreflight covers all branch outcomes', async (t) => {
  const dir = await createTempDir('lmcp-upd-pre-', t);

  const nonGit = await runNightlyUpdatePreflight({ packageRoot: dir, installMethod: 'npm' });
  assert.equal(nonGit.ok, false);
  assert.equal(nonGit.reason, 'unsupported_install_method');

  const detached = await runNightlyUpdatePreflight({
    packageRoot: dir,
    installMethod: 'git',
    execFileFn: async () => ({ exitCode: 0, stdout: 'HEAD\n', stderr: '' }),
  });
  assert.equal(detached.ok, false);
  assert.equal(detached.reason, 'invalid_branch');

  const statusErr = await runNightlyUpdatePreflight({
    packageRoot: dir,
    installMethod: 'git',
    execFileFn: async (_cmd, args) =>
      args[0] === 'rev-parse'
        ? { exitCode: 0, stdout: 'main\n', stderr: '' }
        : { exitCode: 1, stdout: '', stderr: 'status boom' },
  });
  assert.equal(statusErr.ok, false);
  assert.equal(statusErr.reason, 'git_status_failed');

  const dirty = await runNightlyUpdatePreflight({
    packageRoot: dir,
    installMethod: 'git',
    execFileFn: async (_cmd, args) =>
      args[0] === 'rev-parse'
        ? { exitCode: 0, stdout: 'main\n', stderr: '' }
        : { exitCode: 0, stdout: ' M src/index.js\n', stderr: '' },
  });
  assert.equal(dirty.ok, false);
  assert.equal(dirty.reason, 'dirty_working_tree');

  const ok = await runNightlyUpdatePreflight({
    packageRoot: dir,
    installMethod: 'git',
    execFileFn: async (_cmd, args) => {
      if (args.includes('--abbrev-ref')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '' };
      return { exitCode: 0, stdout: 'abc1234\n', stderr: '' };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.branch, 'main');
  assert.equal(ok.beforeSha, 'abc1234');
});

test('update-manager: executeNightlyGitUpdate covers error and success paths', async (t) => {
  const dir = await createTempDir('lmcp-upd-nightly-', t);
  const logsDir = path.join(dir, 'logs');
  const dataDir = path.join(dir, 'data');

  await assert.rejects(
    () => executeNightlyGitUpdate({ packageRoot: dir, dataDir, logsDir, installMethod: 'manual' }),
    /git checkout/i
  );

  // Detached HEAD
  await assert.rejects(
    () =>
      executeNightlyGitUpdate({
        packageRoot: dir,
        dataDir,
        logsDir,
        installMethod: 'git',
        execFileFn: async () => ({ exitCode: 0, stdout: 'HEAD\n', stderr: '' }),
      }),
    /detached HEAD/i
  );

  // Dirty working tree
  await assert.rejects(
    () =>
      executeNightlyGitUpdate({
        packageRoot: dir,
        dataDir,
        logsDir,
        installMethod: 'git',
        execFileFn: async (_cmd, args) =>
          args.includes('--abbrev-ref')
            ? { exitCode: 0, stdout: 'main\n', stderr: '' }
            : { exitCode: 0, stdout: '?? untracked\n', stderr: '' },
      }),
    /uncommitted changes/i
  );

  // Fetch failure
  await assert.rejects(
    () =>
      executeNightlyGitUpdate({
        packageRoot: dir,
        dataDir,
        logsDir,
        installMethod: 'git',
        execFileFn: async (_cmd, args) => {
          if (args.includes('--abbrev-ref')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
          if (args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '' };
          if (args[0] === 'fetch') return { exitCode: 128, stdout: '', stderr: 'no remote' };
          return { exitCode: 0, stdout: 'aaa1111\n', stderr: '' };
        },
      }),
    /git fetch failed/i
  );

  // Pull failure
  await assert.rejects(
    () =>
      executeNightlyGitUpdate({
        packageRoot: dir,
        dataDir,
        logsDir,
        installMethod: 'git',
        execFileFn: async (_cmd, args) => {
          if (args.includes('--abbrev-ref')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
          if (args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '' };
          if (args[0] === 'pull') return { exitCode: 1, stdout: '', stderr: 'diverged' };
          return { exitCode: 0, stdout: 'aaa1111\n', stderr: '' };
        },
      }),
    /git pull --ff-only failed/i
  );

  // Successful nightly update (with mocked spawn)
  let shaCall = 0;
  const { EventEmitter } = await import('node:events');
  const esmSpawn = () => {
    const cp = /** @type {any} */ (new EventEmitter());
    cp.stdout = new EventEmitter();
    cp.stderr = new EventEmitter();
    setImmediate(() => {
      cp.stdout.emit('data', Buffer.from('done\n'));
      cp.emit('close', 0);
    });
    return cp;
  };

  const res = await executeNightlyGitUpdate({
    packageRoot: dir,
    dataDir,
    logsDir,
    installMethod: 'git',
    execFileFn: async (_cmd, args) => {
      if (args.includes('--abbrev-ref')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '' };
      if (args.includes('--short')) {
        shaCall += 1;
        return { exitCode: 0, stdout: shaCall === 1 ? 'aaa1111\n' : 'bbb2222\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    spawnFn: /** @type {any} */ (esmSpawn),
  });
  assert.equal(res.ok, true);
  assert.equal(res.branch, 'main');
  assert.equal(res.commitSha, 'bbb2222');
  assert.equal(res.alreadyUpToDate, false);
});

test('update-manager: executeUpdate rejects invalid tarball URL and unsigned manual release', async (t) => {
  const dir = await createTempDir('lmcp-upd-man-', t);
  const logsDir = path.join(dir, 'logs');
  const dataDir = path.join(dir, 'data');

  await assert.rejects(
    () =>
      executeUpdate({
        packageRoot: dir,
        dataDir,
        logsDir,
        installMethod: 'manual',
        currentVersion: '1.0.0',
        release: {
          version: '2.0.0',
          tagName: 'v2.0.0',
          publishedAt: '2026-01-01T00:00:00Z',
          releaseUrl: 'https://github.com/samliew/local-mcp/releases/tag/v2.0.0',
          releaseNotes: '',
          releaseNotesTruncated: false,
          tarballUrl: 'http://evil.example.com/bad.tar.gz',
          integrity: null,
          source: 'github',
        },
        execFileFn: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      }),
    /validated HTTPS release tarball URL/i
  );
  await assert.rejects(
    () =>
      executeUpdate({
        packageRoot: dir,
        dataDir,
        logsDir,
        installMethod: 'manual',
        currentVersion: '1.0.0',
        release: {
          version: '2.0.0',
          tagName: 'v2.0.0',
          publishedAt: '2026-01-01T00:00:00Z',
          releaseUrl: 'https://github.com/samliew/local-mcp/releases/tag/v2.0.0',
          releaseNotes: '',
          releaseNotesTruncated: false,
          tarballUrl: 'https://github.com/samliew/local-mcp/archive/refs/tags/v2.0.0.tar.gz',
          integrity: null,
          source: 'github',
        },
        execFileFn: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      }),
    /unsigned tarball/i
  );
});

// ---------------------------------------------------------------------------
// llm-providers.js
// ---------------------------------------------------------------------------

test('llm-providers: discoverEmbeddingModels, embedTexts, and testProvider cover key branches', async () => {
  const settings = {
    agentEnabled: true,
    agentProvider: 'ollama',
    agentFallbackEnabled: false,
    agentDisabledProviders: ['lmstudio', 'llamacpp', 'vllm', 'custom_local'],
    services: { browser: { taskAgent: { enabled: true, provider: 'ollama', fallbackEnabled: false } } },
  };
  const secrets = new Map([['openai', 'sk-test-123']]);
  const router = new LlmProviderRouter({
    getSettings: () => /** @type {any} */ (settings),
    secretsStore: /** @type {any} */ ({
      getSecret: (/** @type {string} */ id) => ({
        value: secrets.get(id) ?? null,
        source: secrets.has(id) ? 'store' : 'none',
      }),
      listConfigured: () => [...secrets.keys()],
      getAllActiveSecrets: () => [...secrets.values()],
    }),
    fetchFn: /** @type {any} */ (
      async (/** @type {string} */ url) => {
        if (url.endsWith('/api/tags')) {
          return new Response(JSON.stringify({ models: [{ name: 'nomic-embed-text:latest' }, { name: 'llama3' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/api/embed')) {
          return new Response(
            JSON.stringify({
              embeddings: [
                [0.1, 0.2],
                [0.3, 0.4],
              ],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }
          );
        }
        if (url.endsWith('/v1/embeddings')) {
          return new Response(
            JSON.stringify({
              data: [
                { index: 1, embedding: [0.5, 0.6] },
                { index: 0, embedding: [0.1, 0.2] },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('not found', { status: 404 });
      }
    ),
  });

  // Empty embedTexts
  const emptyEmb = await router.embedTexts([]);
  assert.equal(emptyEmb.dims, 0);
  assert.deepEqual(emptyEmb.vectors, []);

  // discoverEmbeddingModels finds ollama embedding model
  const discovered = await router.discoverEmbeddingModels();
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].providerId, 'ollama');
  assert.ok(discovered[0].models.includes('nomic-embed-text:latest'));

  // embedTexts via ollama
  const ollamaEmb = await router.embedTexts(['a', 'b'], { providerId: 'ollama' });
  assert.equal(ollamaEmb.providerId, 'ollama');
  assert.equal(ollamaEmb.dims, 2);

  // embedTexts via openai
  const oaiEmb = await router.embedTexts(['a', 'b'], { providerId: 'openai' });
  assert.equal(oaiEmb.providerId, 'openai');
  assert.deepEqual(oaiEmb.vectors[0], [0.1, 0.2]);

  // testProvider with unavailable provider
  const unavail = await router.testProvider('lmstudio');
  assert.equal(unavail.ok, false);
  assert.equal(unavail.providerId, 'lmstudio');

  // embedTexts with no matching provider throws
  await assert.rejects(() => router.embedTexts(['a'], { providerId: 'anthropic' }), /No embedding provider/i);
});

// ---------------------------------------------------------------------------
// unified-mcp.js
// ---------------------------------------------------------------------------

test('unified-mcp: panel tools, operator tools, dynamic tools, resources, prompts, and bridged responses', async () => {
  const registry = new ServiceRegistry();
  const mockPlugin = {
    id: 'folder',
    displayName: 'Folder',
    description: 'Files',
    scopes: ['folder:read', 'folder:write'],
    routePrefix: '/folder',
    getStatus: () => ({ enabled: true, running: true }),
    getStatusSnapshot: async () => ({ running: true }),
    handleMcpRequest: async (/** @type {any} */ req, /** @type {any} */ res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      /** @type {any} */
      let payload;
      let contentType = 'application/json';

      if (rpc.method === 'tools/list') {
        payload = {
          jsonrpc: '2.0',
          id: rpc.id,
          result: { tools: [{ name: 'list_dir', description: 'List files', annotations: { readOnlyHint: true } }] },
        };
      } else if (rpc.method === 'tools/call') {
        payload = { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'ok' }] } };
      } else if (rpc.method === 'resources/list') {
        payload = { jsonrpc: '2.0', id: rpc.id, result: { resources: [{ uri: 'file:///demo.txt', name: 'demo' }] } };
        const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload)));
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(gz);
        return;
      } else if (rpc.method === 'resources/templates/list') {
        contentType = 'text/event-stream';
        const sse = `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { resourceTemplates: [{ uriTemplate: 'file:///{p}' }] } })}\n\n`;
        res.writeHead(200, { 'content-type': contentType });
        res.end(sse);
        return;
      } else if (rpc.method === 'resources/read') {
        payload = { jsonrpc: '2.0', id: rpc.id, result: { contents: [{ uri: rpc.params.uri, text: 'hello' }] } };
      } else if (rpc.method === 'prompts/list') {
        payload = { jsonrpc: '2.0', id: rpc.id, result: { prompts: [{ name: 'summarize', description: 'Sum' }] } };
      } else if (rpc.method === 'prompts/get') {
        payload = {
          jsonrpc: '2.0',
          id: rpc.id,
          result: { messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }] },
        };
      } else {
        payload = { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } };
      }
      res.writeHead(200, { 'content-type': contentType });
      res.end(JSON.stringify(payload));
    },
  };
  registry.register(/** @type {any} */ (mockPlugin));

  const gateway = new UnifiedMcpGateway({
    registry,
    operatorController: /** @type {any} */ ({
      getOperatorStatus: async () => ({
        paused: false,
        readOnlyMode: false,
        services: [
          { id: 'folder', enabled: true },
          { id: 'browser', enabled: false },
        ],
        pendingApprovals: [{ id: 'secret' }],
        approvalGrants: [],
      }),
    }),
  });

  gateway.notifyPromptsListChanged();
  const caps = gateway._getServerCapabilities();
  assert.ok(caps.tools);
  assert.ok(caps.prompts);
  assert.ok(caps.resources);
  assert.equal(typeof gateway.getExtraToolsStatus(), 'object');

  const localAuth = {
    method: /** @type {'token'} */ ('token'),
    scopes: ['*', 'folder:read', 'folder:write'],
    isLocalhost: true,
    dynamicTools: true,
  };
  const remoteAuth = {
    method: /** @type {'oauth'} */ ('oauth'),
    scopes: ['folder:read'],
    isLocalhost: false,
    allowedServices: ['folder'],
  };

  // Control center panel tool: remote sanitizes pendingApprovals
  const panelRes = await gateway._executeControlCenterPanelTool(
    'lmcp_open_control_center',
    { tab: 'services' },
    /** @type {any} */ (remoteAuth)
  );
  assert.equal(panelRes.isError, false);
  assert.deepEqual(panelRes.structuredContent?.pendingApprovals, []);
  assert.equal(panelRes.structuredContent?.activeTab, 'services');

  // Operator tool denied for remote
  const opDenied = await gateway._executeOperatorTool('lmcp_operator_status', {}, /** @type {any} */ (remoteAuth));
  assert.equal(opDenied.isError, true);

  // Operator tool allowed for localhost with allowedServices filter
  const opOk = await gateway._executeOperatorTool(
    'lmcp_operator_status',
    {},
    /** @type {any} */ ({ ...localAuth, allowedServices: ['folder'] })
  );
  assert.equal(opOk.isError, false);

  /** @param {number} id @param {string} method @param {Record<string, unknown>} params */
  const callRpc = async (id, method, params) =>
    /** @type {any} */ (
      await gateway._dispatchRpc(
        { jsonrpc: '2.0', id, method, params },
        /** @type {any} */ (localAuth),
        '127.0.0.1',
        'POST',
        '/mcp',
        {}
      )
    );

  // Dynamic tools_search and tools_enable via _dispatchRpc
  assert.ok((await callRpc(10, 'tools/call', { name: 'tools_search', arguments: { query: 'list' } }))?.result);
  assert.ok(
    (await callRpc(11, 'tools/call', { name: 'tools_enable', arguments: { tools: ['folder_list_dir'] } }))?.result
  );
  assert.equal((await callRpc(12, 'tools/call', { name: 'does_not_exist', arguments: {} }))?.result?.isError, true);

  // resources/list (gzipped), resources/templates/list (SSE), resources/read
  const resList = await callRpc(13, 'resources/list', {});
  assert.ok(
    resList?.result?.resources?.some((/** @type {any} */ r) => r.uri === 'file:///demo.txt'),
    `expected file:///demo.txt in ${JSON.stringify(resList)}`
  );
  assert.equal(
    (await callRpc(14, 'resources/templates/list', {}))?.result?.resourceTemplates?.[0]?.uriTemplate,
    'file:///{p}'
  );
  assert.equal(
    (await callRpc(15, 'resources/read', { uri: 'file:///demo.txt' }))?.result?.contents?.[0]?.text,
    'hello'
  );

  // prompts/list and prompts/get (unknown)
  assert.ok((await callRpc(16, 'prompts/list', {}))?.result?.prompts?.length >= 1);
  assert.equal((await callRpc(17, 'prompts/get', { name: 'missing_prompt' }))?.error?.code, -32602);
});
