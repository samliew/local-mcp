// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseJsonFromLlmText,
  runLlmToolLoop,
  runSingleLlmTurn,
  sanitizeToolOutputForLlm,
} from '../../src/shared/task-agent-runner.js';

describe('task-agent-runner', () => {
  it('parses fenced and raw JSON objects safely', () => {
    assert.deepEqual(parseJsonFromLlmText('```json\n{"ok":true,"count":2}\n```'), { ok: true, count: 2 });
    assert.deepEqual(parseJsonFromLlmText('Result: {"a": "b"}'), { a: 'b' });
    assert.equal(parseJsonFromLlmText('not json'), null);
  });

  it('redacts tokens and truncates oversized tool outputs', () => {
    const out = sanitizeToolOutputForLlm('Authorization: Bearer sk-secret1234567890abcdef ' + 'x'.repeat(200), 60);
    assert.ok(!out.includes('sk-secret1234567890abcdef'));
    assert.match(out, /\.\.\.\[truncated/);
  });

  it('executes single-turn and multi-step tool loops via LlmProviderRouter', async () => {
    let turn = 0;
    const mockRouter = /** @type {any} */ ({
      completeWithFallback: async (/** @type {any} */ req, /** @type {any} */ _sig, /** @type {any} */ opts) => {
        assert.equal(opts.serviceId, 'folder');
        turn += 1;
        if (turn === 1 && req.tools?.length) {
          return {
            text: '',
            toolCalls: [{ id: 'c1', name: 'echo', arguments: { msg: 'hi' } }],
            providerId: 'ollama',
            providerName: 'Ollama',
            kind: 'local',
            model: 'qwen',
            latencyMs: 5,
            fellBack: false,
            attempts: [],
          };
        }
        return {
          text: 'Done: echoed hi',
          toolCalls: [],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen',
          latencyMs: 5,
          fellBack: false,
          attempts: [],
        };
      },
    });

    const loopRes = await runLlmToolLoop({
      llmRouter: mockRouter,
      serviceId: 'folder',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object', properties: {} } }],
      executeTool: async (_name, args) => ({ echoed: args.msg }),
      maxSteps: 5,
      timeoutMs: 5000,
    });
    assert.equal(loopRes.summary, 'Done: echoed hi');
    assert.equal(loopRes.steps, 2);
    assert.equal(loopRes.toolCalls.length, 1);
    assert.equal(loopRes.toolCalls[0].ok, true);

    const singleRes = await runSingleLlmTurn({
      llmRouter: mockRouter,
      serviceId: 'folder',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      imageBase64: 'AAAA',
      timeoutMs: 5000,
    });
    assert.equal(singleRes.text, 'Done: echoed hi');
  });

  it('handles tool execution errors and maxSteps limit in runLlmToolLoop', async () => {
    let calls = 0;
    const mockRouter = /** @type {any} */ ({
      completeWithFallback: async () => {
        calls += 1;
        return {
          text: '',
          toolCalls: [{ id: `c${calls}`, name: 'fail_tool', arguments: {} }],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen',
          latencyMs: 2,
          fellBack: false,
          attempts: [],
        };
      },
    });

    const res = await runLlmToolLoop({
      llmRouter: mockRouter,
      serviceId: 'terminal',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      tools: [{ name: 'fail_tool', description: 'fails', parameters: { type: 'object', properties: {} } }],
      executeTool: async () => {
        throw new Error('boom');
      },
      maxSteps: 1,
      timeoutMs: 5000,
    });
    assert.equal(res.steps, 1);
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].ok, false);
    assert.match(res.toolCalls[0].error ?? '', /boom/);
  });

  it('returns null for empty or malformed JSON in parseJsonFromLlmText', () => {
    assert.equal(parseJsonFromLlmText(''), null);
    assert.equal(parseJsonFromLlmText('{not: valid json}'), null);
  });
});
