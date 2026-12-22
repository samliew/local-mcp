// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MdmCliClient, MdmIpcClient, MdmIpcError, readIpcEndpoint } from '../../src/local-download/mdm-client.js';

describe('mdm-client branch coverage', () => {
  it('covers readIpcEndpoint and MdmIpcClient validation and response parsing branches', async () => {
    const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-cli-'));
    const tmpDir = await realpath(rawTmp);
    const ipcFile = path.join(tmpDir, 'ipc.json');

    try {
      const client = new MdmIpcClient({ dataDir: tmpDir });
      assert.equal(client.dataDir, tmpDir);
      client.invalidateEndpointCache();

      // Missing ipc.json
      await assert.rejects(() => /** @type {any} */ (client)._loadEndpoint(true), MdmIpcError);

      // Non-object JSON
      await writeFile(ipcFile, '"hello"', 'utf8');
      await assert.rejects(() => readIpcEndpoint(tmpDir), /not a valid JSON object/i);

      // Invalid port
      await writeFile(ipcFile, JSON.stringify({ port: 99999, token: 'abc' }), 'utf8');
      await assert.rejects(() => readIpcEndpoint(tmpDir), /invalid port/i);

      // Empty token
      await writeFile(ipcFile, JSON.stringify({ port: 12345, token: '   ' }), 'utf8');
      await assert.rejects(() => readIpcEndpoint(tmpDir), /empty token/i);

      // Valid endpoint
      await writeFile(ipcFile, JSON.stringify({ port: 12345, token: 'tok' }), 'utf8');
      const ep = await readIpcEndpoint(tmpDir);
      assert.equal(ep.port, 12345);
      assert.equal(ep.token, 'tok');

      // add() validation branches
      await assert.rejects(() => client.add(/** @type {any} */ ({ url: '' })), /non-empty string/i);
      await assert.rejects(() => client.add({ url: 'https://example.com/a\r\nb' }), /Invalid control characters/i);
      await assert.rejects(
        () => client.add({ url: 'https://example.com/a', dir: /** @type {any} */ (123) }),
        /must be a string/i
      );

      // Stub send() to test add(), act(), queueControl() response mapping
      /** @type {Array<Record<string, unknown>>} */
      const sent = [];
      /** @type {any} */ (client).send = async (/** @type {Record<string, unknown>} */ payload) => {
        sent.push(payload);
        if (payload.action === 'pause' || payload.action === 'start_queue') {
          return { done: [1], skipped: [{ id: 2, why: 'already paused' }, null] };
        }
        return { ok: true, id: 7 };
      };

      const addRes = await client.add({
        id: 'req-1',
        url: 'https://example.com/file.zip',
        dir: '/tmp',
        name: 'file.zip',
        later: true,
      });
      assert.equal(addRes.id, 7);
      assert.equal(sent[0].later, true);

      // act() validation & mapping
      await assert.rejects(() => client.act(/** @type {any} */ ('bogus'), [1]), /Unsupported download action/);
      await assert.rejects(() => client.act('pause', []), /at least one numeric ID/);
      await assert.rejects(() => client.act('pause', [-1]), /Invalid download ID/);
      const actRes = await client.act('pause', [1, 2]);
      assert.deepEqual(actRes.done, [1]);
      assert.deepEqual(actRes.skipped, [{ id: 2, why: 'already paused' }]);

      // queueControl() validation & mapping
      await assert.rejects(() => client.queueControl(/** @type {any} */ ('bogus')), /Unsupported queue action/);
      const qRes = await client.queueControl('start_queue', 'main');
      assert.deepEqual(qRes.done, [1]);
      assert.equal(qRes.skipped.length, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers MdmCliClient argument guards, JSON/NDJSON parsing, playlist, torrent, and updateHelpers', async () => {
    const noBinClient = new MdmCliClient({ dataDir: '/tmp', cliBin: () => null });
    assert.throws(() => /** @type {any} */ (noBinClient)._resolveCliBin(), /not installed or unavailable/i);
    assert.equal(noBinClient.getActiveProcessCount(), 0);

    /** @type {(file: string, args: string[]) => Promise<{ stdout: string, stderr: string }>} */
    let mockExec = async () => ({ stdout: '{}', stderr: '' });
    const cli = new MdmCliClient({
      dataDir: '/tmp',
      cliBin: '/fake/mdm-cli',
      execFileFn: async (file, args) => mockExec(file, args),
    });

    // _parseSingleJson edge cases
    assert.throws(() => /** @type {any} */ (cli)._parseSingleJson('   ', 'test'), /empty output/i);
    assert.throws(
      () => /** @type {any} */ (cli)._parseSingleJson(JSON.stringify({ error: 'cli failed' }), 'test'),
      /cli failed/
    );
    assert.deepEqual(/** @type {any} */ (cli)._parseSingleJson('log line\n{"ok":true}\n', 'test'), { ok: true });
    assert.throws(
      () => /** @type {any} */ (cli)._parseSingleJson('log line\n{"error":"line fail"}\n', 'test'),
      /line fail/
    );
    assert.throws(() => /** @type {any} */ (cli)._parseSingleJson('not json at all', 'test'), /invalid JSON/i);

    // assertSafeCliArg guards via videoInfo
    await assert.rejects(() => cli.videoInfo(''), /Missing required CLI argument/);
    await assert.rejects(() => cli.videoInfo('https://example.com\nbad'), /Invalid control characters/);
    await assert.rejects(() => cli.videoInfo('--evil-flag'), /must not start with "-"/);

    // videoInfo success
    mockExec = async () => ({
      stdout: JSON.stringify({ title: 'Clip', choices: [{ id: '1' }], subtitles: ['en'], declared: { ok: 1 } }),
      stderr: '',
    });
    const vid = await cli.videoInfo('https://example.com/v');
    assert.equal(vid.title, 'Clip');
    assert.equal(vid.choices.length, 1);

    // playlistInfo validation & formats (empty, JSON array, NDJSON, error line)
    await assert.rejects(() => cli.playlistInfo('https://example.com/pl', { from: 0 }), /integer >= 1/);
    await assert.rejects(() => cli.playlistInfo('https://example.com/pl', { count: 999 }), /between 1 and/);

    mockExec = async () => ({ stdout: '   ', stderr: '' });
    assert.deepEqual(await cli.playlistInfo('https://example.com/pl'), []);

    mockExec = async () => ({ stdout: JSON.stringify([{ id: 1 }, null, { id: 2 }]), stderr: '' });
    const arrPl = await cli.playlistInfo('https://example.com/pl', { from: 1, count: 5 });
    assert.equal(arrPl.length, 2);

    mockExec = async () => ({ stdout: 'not-json\n{"id":10}\n{"id":11}\n', stderr: '' });
    const ndPl = await cli.playlistInfo('https://example.com/pl');
    assert.equal(ndPl.length, 2);

    mockExec = async () => ({ stdout: '{"error":"playlist blocked"}\n', stderr: '' });
    await assert.rejects(() => cli.playlistInfo('https://example.com/pl'), /playlist blocked/);

    // torrentInfo
    mockExec = async () => ({
      stdout: JSON.stringify({ name: 'iso', info_hash: 'abc', size: 1024, files: [{ path: 'a' }] }),
      stderr: '',
    });
    const tor = await cli.torrentInfo('magnet:?xt=urn:btih:1234');
    assert.equal(tor.name, 'iso');
    assert.equal(tor.size, 1024);

    // updateHelpers JSON & non-JSON
    mockExec = async () => ({ stdout: JSON.stringify({ updated: true }), stderr: '' });
    const updJson = await cli.updateHelpers();
    assert.equal(updJson.ok, true);
    assert.deepEqual(updJson.details, { updated: true });

    mockExec = async () => ({ stdout: 'yt-dlp is up to date', stderr: '' });
    const updTxt = await cli.updateHelpers();
    assert.equal(updTxt.ok, true);
    assert.equal(updTxt.details, null);

    // videoGet invalid name guard
    await assert.rejects(() => cli.videoGet('https://example.com/v', { name: '../escape.mp4' }), /Invalid name/);
    await assert.rejects(() => cli.videoGet('https://example.com/v', { name: '-bad.mp4' }), /Invalid name/);
  });
});
