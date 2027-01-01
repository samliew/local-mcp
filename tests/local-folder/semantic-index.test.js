// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { renderFolderDashboardView } from '../../src/local-folder/dashboard-view.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { MountWatcherManager } from '../../src/local-folder/mount-watcher.js';
import {
  chunkFileContent,
  computeMountHash,
  cosineSimilarity,
  MountSemanticIndex,
  parseVectorSidecar,
  serializeVectorSidecar,
} from '../../src/local-folder/semantic-index.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { createSemanticSearchTools } from '../../src/local-folder/tools/search-tools.js';
import { LlmProviderRouter, rankEmbeddingModels } from '../../src/shared/llm-providers.js';
import { DEFAULT_USER_SETTINGS } from '../../src/shared/settings-store.js';
import { createTempDir } from '../helpers/test-utils.js';

/** @param {string} prefix */
async function makeTmpDir(prefix) {
  return createTempDir(prefix);
}

/**
 * Deterministic toy 4-dim embedder for tests: maps semantic keywords to orthogonal axes.
 *
 * @param {string[]} texts
 */
async function toyEmbedder(texts) {
  const vectors = texts.map((t) => {
    const lower = t.toLowerCase();
    const v = [
      lower.includes('auth') || lower.includes('oauth') || lower.includes('token') ? 1 : 0.05,
      lower.includes('database') || lower.includes('sql') || lower.includes('duckdb') ? 1 : 0.05,
      lower.includes('docker') || lower.includes('container') || lower.includes('deploy') ? 1 : 0.05,
      lower.includes('invoice') || lower.includes('billing') || lower.includes('payment') ? 1 : 0.05,
    ];
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    return v.map((x) => x / norm);
  });
  return { vectors, dims: 4 };
}

describe('Local Folder Hybrid Keyword + Semantic Search', () => {
  it('chunks Markdown with headings and code with line-aligned overlap', () => {
    const md = [
      '# Architecture Overview',
      'The gateway authenticates remote MCP clients using OAuth 2.1 with PKCE.',
      '',
      '## Database Layer',
      'DuckDB runs analytical Parquet queries in-process without a daemon.',
    ].join('\n');
    const chunks = chunkFileContent('docs', 'README.md', md, Date.now(), { targetChars: 120, overlapChars: 20 });
    assert.ok(chunks.length >= 2);
    assert.equal(chunks[0].heading, 'Architecture Overview');
    assert.equal(chunks[0].startLine, 1);
    assert.ok(chunks.some((c) => c.heading === 'Database Layer'));

    assert.ok(cosineSimilarity([1, 0], [1, 0]) > 0.99);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  });

  it('serialises and validates binary .vec sidecars and invalidates on model mismatch', () => {
    const vecs = new Map([
      ['docs:a.md#0', new Float32Array([0.5, 0.5, 0.5, 0.5])],
      ['docs:b.md#0', new Float32Array([1, 0, 0, 0])],
    ]);
    const buf = serializeVectorSidecar(
      { embeddingsMode: 'provider', embeddingModel: 'nomic-embed-text', dims: 4 },
      vecs
    );
    const ok = parseVectorSidecar(buf, { embeddingsMode: 'provider', embeddingModel: 'nomic-embed-text' });
    assert.ok(ok);
    assert.equal(ok.dims, 4);
    assert.equal(ok.vectors.size, 2);
    const v0 = ok.vectors.get('docs:a.md#0');
    assert.ok(v0);
    assert.ok(Math.abs(v0[0] - 0.5) < 1e-5);

    const mismatch = parseVectorSidecar(buf, { embeddingsMode: 'provider', embeddingModel: 'bge-small-en' });
    assert.equal(mismatch, null);
    assert.equal(parseVectorSidecar(Buffer.from('BAD'), { embeddingsMode: 'provider', embeddingModel: 'x' }), null);
  });

  it('indexes files respecting SecretGuard and .gitignore, persists snapshots, and falls back gracefully to BM25', async () => {
    const tmp = await makeTmpDir('lmcp-sem-bm25-');
    const repoDir = path.join(tmp, 'repo');
    const cacheDir = path.join(tmp, 'cache');
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoDir, '.gitignore'), 'ignored.md\n');
    await fs.writeFile(path.join(repoDir, '.env'), 'SECRET_KEY=super-secret-value\n');
    await fs.writeFile(path.join(repoDir, 'ignored.md'), 'This file should be ignored by gitignore.\n');
    await fs.writeFile(
      path.join(repoDir, 'README.md'),
      '# Auth Guide\nOAuth 2.1 PKCE token exchange secures remote sessions.\n'
    );
    await fs.writeFile(
      path.join(repoDir, 'src', 'billing.js'),
      'export function createInvoice(amount) {\n  return { paymentStatus: "paid", amount };\n}\n'
    );

    const mounts = new MountManager([
      { name: 'repo', rootPath: repoDir, readOnly: false, addedAt: new Date().toISOString() },
    ]);
    const idx = new MountSemanticIndex({
      getMounts: () => mounts.listMounts(),
      getSecretGuardEnabled: () => true,
      getSettings: () => ({ enabled: true, embeddingsMode: 'none', embeddingModel: '', maxChunksPerFile: 200 }),
      cacheDir,
    });

    try {
      const res = await idx.search({ query: 'PKCE token exchange', mode: 'hybrid' });
      assert.equal(res.modeUsed, 'keyword');
      assert.ok(res.results.length >= 1);
      assert.equal(res.results[0].path, 'README.md');

      // SecretGuard & gitignore files must never appear
      const secretRes = await idx.search({ query: 'super-secret-value', mode: 'keyword' });
      assert.equal(secretRes.results.length, 0);
      const ignoredRes = await idx.search({ query: 'ignored by gitignore', mode: 'keyword' });
      assert.equal(ignoredRes.results.length, 0);

      // Extension filter works
      const jsOnly = await idx.search({ query: 'createInvoice', ext: '.js' });
      assert.equal(jsOnly.results.length, 1);
      assert.equal(jsOnly.results[0].path, 'src/billing.js');

      // Persisted gzipped JSON exists and reloads cleanly
      const canonicalRepoDir = mounts.listMounts()[0]?.rootPath ?? repoDir;
      const hash = computeMountHash(canonicalRepoDir);
      const jsonStat = await fs.stat(path.join(cacheDir, `${hash}.json.gz`));
      assert.ok(jsonStat.size > 0);

      const idx2 = new MountSemanticIndex({
        getMounts: () => mounts.listMounts(),
        getSecretGuardEnabled: () => true,
        getSettings: () => ({ enabled: true, embeddingsMode: 'none', embeddingModel: '', maxChunksPerFile: 200 }),
        cacheDir,
      });
      const reloaded = await idx2.search({ query: 'createInvoice' });
      assert.equal(reloaded.results.length, 1);

      // Unmount cleanup deletes persisted snapshot
      await idx2.dropMount('repo', canonicalRepoDir);
      await assert.rejects(() => fs.stat(path.join(cacheDir, `${hash}.json.gz`)));
    } finally {
      idx.stop();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('supports hybrid BM25 + vector ranking, .vec sidecar persistence, incremental watcher sync, and MCP tools', async () => {
    const tmp = await makeTmpDir('lmcp-sem-hybrid-');
    const repoDir = path.join(tmp, 'repo');
    const cacheDir = path.join(tmp, 'cache');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, 'deploy.md'), '# Deployment\nContainer orchestration with Docker.\n');
    await fs.writeFile(path.join(repoDir, 'query.md'), '# Analytics\nSQL queries with DuckDB.\n');

    const semSettings = {
      enabled: true,
      embeddingsMode: /** @type {'provider'} */ ('provider'),
      embeddingModel: 'toy-embed-v1',
      maxChunksPerFile: 200,
    };

    const svc = new LocalFolderService({
      enabled: true,
      readOnly: true,
      initialMounts: [{ name: 'repo', rootPath: repoDir, readOnly: true, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      getSemanticSearchSettings: () => semSettings,
      semanticIndexCacheDir: cacheDir,
      semanticEmbedder: toyEmbedder,
    });

    try {
      const rebuildRes = /** @type {any} */ (
        await svc.callTool('index_rebuild', { mount: 'repo' }, { scopes: ['folder:read'] })
      );
      assert.equal(rebuildRes.structuredContent.rebuilt, 'repo');
      assert.equal(rebuildRes.structuredContent.status.mounts[0].embeddedChunks, 2);

      // Hybrid search finds semantic match even with different wording ("database" matches DuckDB SQL axis)
      const searchRes = /** @type {any} */ (
        await svc.callTool('semantic_search', { query: 'database', mode: 'hybrid' }, { scopes: ['folder:read'] })
      );
      assert.equal(searchRes.structuredContent.modeUsed, 'hybrid');
      assert.equal(searchRes.structuredContent.results[0].path, 'query.md');
      assert.ok(searchRes.structuredContent.results[0].vectorScore > 0.9);

      // Status tool returns counts
      const statusRes = /** @type {any} */ (await svc.callTool('index_status', {}, { scopes: ['folder:read'] }));
      assert.equal(statusRes.structuredContent.mounts[0].fileCount, 2);

      // Binary .vec sidecar persisted on disk
      const canonicalRepoDir = svc.mounts.listMounts()[0]?.rootPath ?? repoDir;
      const hash = computeMountHash(canonicalRepoDir);
      const vecStat = await fs.stat(path.join(cacheDir, `${hash}.vec`));
      assert.ok(vecStat.size > 16);

      // Incremental watcher update via MountWatcherManager change-listener API
      await fs.writeFile(path.join(repoDir, 'payments.md'), '# Billing\nCustomer invoice and payment flow.\n');
      const watcher = new MountWatcherManager({
        getMounts: () => svc.mounts.listMounts(),
        getSecretGuardEnabled: () => true,
        onResourceUpdated: () => {},
        onResourcesListChanged: () => {},
        watcherModule: null,
      });
      const eventsSeen = [];
      const unsub = watcher.addChangeListener((c) => {
        eventsSeen.push(c);
        svc.semanticIndex.handleWatcherChange(c);
      });
      watcher.notifyFileChange('repo', 'payments.md', 'create');
      assert.equal(eventsSeen.length, 1);
      unsub();

      // Dashboard view renders Search Index card & provider privacy notice
      const html = renderFolderDashboardView({
        services: [svc.getStatus()],
        mounts: svc.mounts.listMounts(),
        presets: [],
        jobs: [],
        snapshots: [],
        readOnly: false,
        shellEnabled: false,
        availableTools: svc.listActiveTools(),
        semanticSearch: semSettings,
        semanticIndex: svc.semanticIndex.getStatus(),
        globalReadOnly: false,
      });
      assert.ok(html.includes('sec-folder-search-index'));
      assert.ok(html.includes('folder-embeddings-privacy-notice'));
      assert.ok(html.includes('btn-folder-index-rebuild'));
    } finally {
      await svc.stop();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('ranks embedding models and calls Ollama /api/embed via LlmProviderRouter.embedTexts', async () => {
    const ranked = rankEmbeddingModels(['qwen2.5:7b', 'mxbai-embed-large', 'nomic-embed-text', 'nomic-embed-text']);
    assert.deepEqual(ranked, ['mxbai-embed-large', 'nomic-embed-text']);

    /** @type {Array<{ url: string, body?: any }>} */
    const calls = [];
    const fakeFetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/api/tags')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ models: [{ name: 'nomic-embed-text' }] }),
          json: async () => ({ models: [{ name: 'nomic-embed-text' }] }),
        };
      }
      if (url.endsWith('/api/embed')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            embeddings: [
              [0.1, 0.2, 0.3],
              [0.4, 0.5, 0.6],
            ],
          }),
        };
      }
      return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
    };

    const router = new LlmProviderRouter({
      getSettings: () => DEFAULT_USER_SETTINGS,
      secretsStore: /** @type {any} */ ({
        getSecret: () => ({ value: null, source: 'none' }),
        getAllActiveSecrets: () => [],
      }),
      fetchFn: /** @type {any} */ (fakeFetch),
    });
    const res = await router.embedTexts(['hello', 'world'], { providerId: 'ollama' });
    assert.equal(res.providerId, 'ollama');
    assert.equal(res.model, 'nomic-embed-text');
    assert.equal(res.dims, 3);
    assert.equal(res.vectors.length, 2);
    assert.equal(res.isLoopback, true);
    assert.ok(calls.some((c) => c.url.endsWith('/api/embed')));
  });
});

describe('createSemanticSearchTools parameter normalization', () => {
  it('forwards explicit and default search/rebuild options cleanly', async () => {
    /** @type {any[]} */
    const calls = [];
    const fakeIndex = /** @type {any} */ ({
      search: async (/** @type {any} */ opts) => {
        calls.push(['search', opts]);
        return { results: [], total: 0 };
      },
      getStatus: () => ({ mounts: [], enabled: true }),
      rebuildAll: async (/** @type {any} */ opts) => {
        calls.push(['rebuild', opts]);
        return { ok: true };
      },
    });
    const tools = createSemanticSearchTools({ getSemanticIndex: () => fakeIndex });
    const searchTool = tools.find((t) => t.name === 'semantic_search');
    const statusTool = tools.find((t) => t.name === 'index_status');
    const rebuildTool = tools.find((t) => t.name === 'index_rebuild');
    assert.ok(searchTool && statusTool && rebuildTool);

    await searchTool.handler(
      { query: 'hello', mount: 'repo', mode: 'keyword', glob: 'src/*.js', ext: '.js', limit: 5, min_score: 0.2 },
      {}
    );
    await searchTool.handler({ query: 'world', mode: 'vector' }, {});
    await searchTool.handler({ query: 'fallback' }, {});
    await statusTool.handler({}, {});
    await rebuildTool.handler({ mount: 'repo' }, {});
    await rebuildTool.handler({}, {});

    assert.equal(calls.length, 5);
    assert.equal(calls[0][1].mount, 'repo');
    assert.equal(calls[0][1].mode, 'keyword');
    assert.equal(calls[0][1].limit, 5);
    assert.equal(calls[1][1].mode, 'vector');
    assert.equal(calls[2][1].mode, 'hybrid');
    assert.equal(calls[2][1].limit, 10);
  });
});
