// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isVisionCapableModel,
  parseFallbackToolCallsFromText,
  rankLocalModels,
  sanitizeSchemaForGemini,
} from '../../src/shared/llm-providers.js';

describe('llm-providers pure helper branch coverage', () => {
  it('covers rankLocalModels deduplication, non-chat filtering, and fallback pool', () => {
    const ranked = rankLocalModels([
      /** @type {any} */ (null),
      '  ',
      'nomic-embed-text',
      'custom-model',
      'qwen2.5-7b-instruct',
      'qwen2.5-7b-instruct',
    ]);
    assert.equal(ranked[0], 'qwen2.5-7b-instruct');
    assert.equal(ranked.includes('nomic-embed-text'), false);

    // Fallback when all models are non-chat
    const embedOnly = rankLocalModels(['nomic-embed-text', 'bge-small-en']);
    assert.equal(embedOnly.length, 2);
  });

  it('covers isVisionCapableModel across cloud and local provider/model combinations', () => {
    assert.equal(isVisionCapableModel('google_ai_studio', 'gemini-2.5-flash'), true);
    assert.equal(isVisionCapableModel('google_vertex', 'gemini-2.5-pro'), true);
    assert.equal(isVisionCapableModel('anthropic', 'claude-3-7-sonnet'), true);
    assert.equal(isVisionCapableModel('openai', 'gpt-4o'), true);
    assert.equal(isVisionCapableModel('openai', 'o4-mini'), true);
    assert.equal(isVisionCapableModel('openai', 'text-davinci-003'), false);
    assert.equal(isVisionCapableModel('ollama', 'qwen2.5-vl-7b'), true);
    assert.equal(isVisionCapableModel('ollama', 'llama3-8b'), false);
  });

  it('covers parseFallbackToolCallsFromText across fenced JSON, raw JSON, embedded braces, function wrapper, and malformed inputs', () => {
    assert.deepEqual(parseFallbackToolCallsFromText(''), []);
    assert.deepEqual(parseFallbackToolCallsFromText(/** @type {any} */ (123)), []);

    const fenced = parseFallbackToolCallsFromText('```json\n{"name":"search","arguments":"{\\"q\\":\\"hi\\"}"}\n```');
    assert.equal(fenced.length, 1);
    assert.deepEqual(fenced[0].arguments, { q: 'hi' });

    const arr = parseFallbackToolCallsFromText(
      JSON.stringify([
        null,
        { id: 'c1', tool: 'read', args: { path: 'a.txt' } },
        { function: { name: 'write', arguments: '{bad-json' } },
        { name: '' },
      ])
    );
    assert.equal(arr.length, 2);
    assert.equal(arr[0].id, 'c1');
    assert.deepEqual(arr[1].arguments, {});

    const embedded = parseFallbackToolCallsFromText('Sure! {"name":"ping","input":{"n":1}} done');
    assert.equal(embedded.length, 1);
    assert.deepEqual(embedded[0].arguments, { n: 1 });

    assert.deepEqual(parseFallbackToolCallsFromText('no json here at all'), []);
    assert.deepEqual(parseFallbackToolCallsFromText('{not valid json}'), []);
  });

  it('covers sanitizeSchemaForGemini recursive stripping and union type normalisation', () => {
    const cleaned = /** @type {any} */ (
      sanitizeSchemaForGemini({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        default: {},
        properties: {
          title: { type: ['string', 'null'], default: 'x' },
          onlyNull: { type: ['null'] },
          tags: { type: 'array', items: [{ type: 'string', additionalProperties: false }] },
        },
      })
    );
    assert.equal(cleaned.$schema, undefined);
    assert.equal(cleaned.additionalProperties, undefined);
    assert.equal(cleaned.default, undefined);
    assert.equal(cleaned.properties.title.type, 'string');
    assert.equal(cleaned.properties.onlyNull.type, 'string');
    assert.equal(cleaned.properties.tags.items[0].additionalProperties, undefined);
  });
});
