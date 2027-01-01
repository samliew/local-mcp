// @ts-check
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { runLlmToolLoop } from '../../src/shared/task-agent-runner.js';
import { createTempDir, getDistinctFreePorts } from '../helpers/test-utils.js';
import { McpTransportRecorder, TaskAgentRecorder, normalizeForReplay, parseJsonl } from './recorder.js';
import { createReplayLlmRouter, loadRecording, replayMcpSession, replayTaskAgentRun } from './replayer.js';

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/**
 * Builds a deterministic in-memory MCP JSON-RPC handler emitting volatile timestamps,
 * UUIDs, client versions, and request IDs to verify normalization during replay.
 *
 * @param {string} [variant]
 * @returns {(req: Record<string, unknown>) => Promise<Record<string, unknown> | null>}
 */
function createMockMcpHandler(variant = 'v1') {
  return async (req) => {
    const method = req.method;
    if (method === 'notifications/initialized') return null;

    const reqId = req.id ?? (variant === 'v1' ? 1 : 999);
    const ts = variant === 'v1' ? '2026-01-01T00:00:00.000Z' : '2027-05-05T12:34:56.789Z';
    const uuid = variant === 'v1' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222';

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'local-folder', version: variant === 'v1' ? '3.4.0' : '4.0.0' },
        },
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          tools: [
            {
              name: 'list_directory',
              description: 'List files and subdirectories inside a mounted folder.',
              inputSchema: {
                type: 'object',
                properties: { mount: { type: 'string' }, path: { type: 'string' } },
                required: ['mount'],
              },
            },
            {
              name: 'read_file',
              description: 'Read UTF-8 text content from a mounted file.',
              inputSchema: {
                type: 'object',
                properties: { mount: { type: 'string' }, path: { type: 'string' } },
                required: ['mount', 'path'],
              },
            },
          ],
        },
      };
    }

    if (method === 'tools/call') {
      const params = /** @type {Record<string, unknown>} */ (req.params ?? {});
      if (params.name === 'list_directory') {
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            content: [{ type: 'text', text: '{"entries":["README.md","src"],"session_id":"<id>"}' }],
            structuredContent: { entries: ['README.md', 'src'], session_id: uuid, timestamp: ts },
          },
        };
      }
      if (params.name === 'read_file') {
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            content: [{ type: 'text', text: '# Local MCP' }],
            structuredContent: { path: 'README.md', content: '# Local MCP', request_id: uuid, updated_at: ts },
          },
        };
      }
    }

    throw new Error(`Unexpected method: ${String(method)}`);
  };
}

describe('deterministic replay QA harness', () => {
  it('normalizes volatile fields without mutating source objects', () => {
    const raw = {
      jsonrpc: '2.0',
      id: 42,
      params: {
        clientInfo: { name: 'codex', version: '1.2.3' },
        sessionId: 'sess-abc',
        timestamp: '2026-06-01T10:20:30.000Z',
        trace: '550e8400-e29b-41d4-a716-446655440000',
        latencyMs: 123,
      },
    };
    const normalized = /** @type {any} */ (normalizeForReplay(raw));
    assert.equal(raw.id, 42);
    assert.equal(raw.params.clientInfo.version, '1.2.3');
    assert.equal(normalized.id, '<request_id>');
    assert.equal(normalized.params.clientInfo.version, '<client_version>');
    assert.equal(normalized.params.sessionId, '<id>');
    assert.equal(normalized.params.timestamp, '<timestamp>');
    assert.equal(normalized.params.trace, '<uuid>');
    assert.equal(normalized.params.latencyMs, 0);
  });

  it('replays the MCP handshake fixture across changing volatile fields', async () => {
    const fixturePath = path.join(FIXTURES_DIR, 'mcp-handshake-session.jsonl');
    const entries = await loadRecording(fixturePath);
    assert.equal(entries.length, 5);

    const report = await replayMcpSession(entries, createMockMcpHandler('v2'));
    assert.equal(report.ok, true, JSON.stringify(report.mismatches));
    assert.equal(report.total, 5);
    assert.equal(report.passed, 5);
    assert.equal(report.mismatches.length, 0);
  });

  it('records and replays an MCP session in an isolated temp directory', async (t) => {
    const tmpDir = await createTempDir('lmcp-replay-mcp-', t);
    const recordingFile = path.join(tmpDir, 'session.jsonl');

    const recorder = new McpTransportRecorder();
    const wrapped = recorder.wrapHandler(createMockMcpHandler('v1'));
    await wrapped({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0.1.0' } },
    });
    await wrapped({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    await wrapped({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    await recorder.save(recordingFile);

    const loaded = await loadRecording(recordingFile);
    const report = await replayMcpSession(loaded, createMockMcpHandler('v2'));
    assert.equal(report.ok, true, JSON.stringify(report.mismatches));
    assert.equal(report.total, 3);
    assert.equal(report.passed, 3);
  });

  it('reports mismatches when a replayed MCP response diverges', async () => {
    const fixturePath = path.join(FIXTURES_DIR, 'mcp-handshake-session.jsonl');
    const entries = await loadRecording(fixturePath);

    const report = await replayMcpSession(entries, async (req) => {
      if (req.method === 'notifications/initialized') return null;
      return { jsonrpc: '2.0', id: req.id, result: { divergent: true } };
    });

    assert.equal(report.ok, false);
    assert.ok(report.mismatches.length > 0);
    assert.match(report.mismatches[0].path, /^seq\[\d+\]\.response/);
  });

  it('replays the multi-step Task Agent fixture at zero LLM token cost', async () => {
    const fixturePath = path.join(FIXTURES_DIR, 'task-agent-loop.jsonl');
    const entries = await loadRecording(fixturePath);
    const report = await replayTaskAgentRun(entries, {
      tools: [
        { name: 'list_directory', description: 'List files', parameters: { type: 'object', properties: {} } },
        { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } },
      ],
    });

    assert.equal(report.ok, true, JSON.stringify(report.mismatches));
    assert.equal(report.result.steps, 3);
    assert.equal(report.result.toolCalls.length, 2);
    assert.equal(report.result.summary, 'README.md describes Local MCP as a multi-service MCP gateway.');
  });

  it('records and replays a live mock Task Agent loop through TaskAgentRecorder', async (t) => {
    const tmpDir = await createTempDir('lmcp-replay-agent-', t);
    const recordingFile = path.join(tmpDir, 'agent.jsonl');

    let turn = 0;
    const mockRouter = {
      completeWithFallback: async () => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [{ id: 't1', name: 'echo', arguments: { msg: 'ping' } }],
            providerId: 'ollama',
            providerName: 'Ollama',
            kind: 'local',
            model: 'qwen',
            latencyMs: 12,
            fellBack: false,
            attempts: [],
          };
        }
        return {
          text: 'Echoed ping',
          toolCalls: [],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen',
          latencyMs: 8,
          fellBack: false,
          attempts: [],
        };
      },
    };

    const recorder = new TaskAgentRecorder();
    const res = await runLlmToolLoop({
      llmRouter: /** @type {any} */ (recorder.wrapLlmRouter(mockRouter)),
      serviceId: 'folder',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object', properties: {} } }],
      executeTool: recorder.wrapToolExecutor(async (_name, args) => ({ echoed: args.msg })),
      maxSteps: 5,
      timeoutMs: 5000,
    });
    recorder.recordSummary(res);
    await recorder.save(recordingFile);

    const loaded = await loadRecording(recordingFile);
    const replay = await replayTaskAgentRun(loaded);
    assert.equal(replay.ok, true, JSON.stringify(replay.mismatches));
    assert.equal(replay.result.summary, 'Echoed ping');
    assert.equal(replay.result.steps, 2);
  });

  it('throws clear errors on malformed JSONL and exhausted replay routers', async () => {
    assert.throws(() => parseJsonl('{"ok":true}\nnot-json'), /Invalid JSONL at line 2/);

    const router = createReplayLlmRouter([]);
    await assert.rejects(
      () => router.completeWithFallback({}, undefined, { serviceId: 'folder' }),
      /exhausted after 0 recorded turn/
    );
  });

  it('isolates parallel QA temp directories and distinct loopback ports', async (t) => {
    const [dirA, dirB] = await Promise.all([
      createTempDir('lmcp-replay-qa-a-', t),
      createTempDir('lmcp-replay-qa-b-', t),
    ]);
    assert.notEqual(dirA, dirB);
    assert.ok(!dirA.includes('.local-mcp-dev'), 'QA temp dir must live in os.tmpdir(), not .local-mcp-dev/');
    assert.ok(!dirB.includes('.local-mcp-dev'), 'QA temp dir must live in os.tmpdir(), not .local-mcp-dev/');

    const [portA, portB] = await getDistinctFreePorts(2);
    assert.ok(portA > 0 && portB > 0);
    assert.notEqual(portA, portB);
  });

  it('records and replays a real LocalFolderService session against a temp mount', async (t) => {
    const tmpDir = await createTempDir('lmcp-replay-real-folder-', t);
    const mountDir = await createTempDir('lmcp-replay-mount-', t);
    await writeFile(path.join(mountDir, 'README.md'), '# Replay Fixture\n', 'utf8');
    const recordingFile = path.join(tmpDir, 'real-folder-session.jsonl');

    const svc1 = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: mountDir, readOnly: true, addedAt: '2026-01-01T00:00:00.000Z' }],
    });
    await svc1.start();
    t.after(() => svc1.stop());

    const auth = { method: /** @type {const} */ ('token'), scopes: ['folder:read'] };
    const dispatch1 = (/** @type {Record<string, unknown>} */ req) =>
      svc1._dispatchRpc(/** @type {any} */ (req), auth, '127.0.0.1', 'POST', '/folder/mcp');

    const recorder = new McpTransportRecorder();
    const wrapped = recorder.wrapHandler(dispatch1);
    await wrapped({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    await wrapped({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: 'ws/README.md' } },
    });
    await recorder.save(recordingFile);

    const svc2 = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: mountDir, readOnly: true, addedAt: '2026-01-02T00:00:00.000Z' }],
    });
    await svc2.start();
    t.after(() => svc2.stop());

    const loaded = await loadRecording(recordingFile);
    const report = await replayMcpSession(loaded, (req) =>
      svc2._dispatchRpc(/** @type {any} */ (req), auth, '127.0.0.1', 'POST', '/folder/mcp')
    );
    assert.equal(report.ok, true, JSON.stringify(report.mismatches));
    assert.equal(report.total, 2);
    assert.equal(report.passed, 2);
  });
});
