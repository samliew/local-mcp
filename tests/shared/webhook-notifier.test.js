// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { buildWebhookRequest, redactWebhookText, WebhookNotifier } from '../../src/shared/webhook-notifier.js';
import { createTempDir, waitFor } from '../helpers/test-utils.js';

/**
 * @param {'http' | 'https'} proto
 * @param {string} host
 * @param {string} [suffix]
 * @returns {string}
 */
function buildUrl(proto, host, suffix = '') {
  return [`${proto}:`, '//', host, suffix].join('');
}

describe('WebhookNotifier & Alert Webhooks (Priority 6B)', () => {
  it('buildWebhookRequest formats ntfy, discord, telegram, and HMAC-signed generic payloads', () => {
    const ts = '2026-12-20T08:00:00.000Z';

    const ntfyUrl = buildUrl('https', 'ntfy.example.test', '/lmcp-alerts');
    const ntfy = buildWebhookRequest(
      { id: 'w1', type: 'ntfy', url: ntfyUrl, secret: 'tk_abc123' },
      { event: 'approval_requested', title: 'Tool Approval', message: 'terminal_exec requested', timestamp: ts }
    );
    assert.equal(ntfy.url, ntfyUrl);
    assert.equal(ntfy.headers.authorization, 'Bearer tk_abc123');
    assert.equal(ntfy.headers.priority, '4');
    assert.equal(ntfy.body, 'terminal_exec requested');

    const discord = buildWebhookRequest(
      {
        id: 'w2',
        type: 'discord',
        url: buildUrl('https', 'discord.example.test', '/api/webhooks/12345/secretTokenXYZ'),
      },
      { event: 'tunnel_failed', title: 'Tunnel Failed', message: 'Quick tunnel down', timestamp: ts }
    );
    const discordJson = JSON.parse(discord.body);
    assert.equal(discordJson.embeds[0].title, 'Tunnel Failed');
    assert.equal(discordJson.embeds[0].color, 0xef4444);

    const tg = buildWebhookRequest(
      {
        id: 'w3',
        type: 'telegram',
        url: 'https://api.telegram.org',
        chatId: '987654',
        secret: '123456:BOT_SECRET',
      },
      { event: 'job_completed', title: 'Job Done', message: 'Build succeeded', timestamp: ts }
    );
    assert.ok(tg.url.includes('/bot123456%3ABOT_SECRET/sendMessage'));
    assert.equal(JSON.parse(tg.body).chat_id, '987654');
    assert.throws(
      () =>
        buildWebhookRequest(
          {
            id: 'w3-bad',
            type: 'telegram',
            url: buildUrl('https', 'evil.example.test'),
            chatId: '987654',
            secret: '123456:BOT_SECRET',
          },
          { event: 'job_completed', title: 'Job Done', message: 'Build succeeded', timestamp: ts }
        ),
      /api\.telegram\.org/
    );

    const generic = buildWebhookRequest(
      { id: 'w4', type: 'generic', url: buildUrl('https', 'hooks.example.test', '/alert'), secret: 'signing-secret' },
      { event: 'test', title: 'Test', message: 'Hello', timestamp: ts }
    );
    const expectedSig = crypto.createHmac('sha256', 'signing-secret').update(generic.body).digest('hex');
    assert.equal(generic.headers['x-lmcp-signature'], `sha256=${expectedSig}`);
    assert.equal(JSON.parse(generic.body).source, 'local-mcp');
  });

  it('redactWebhookText strips secrets, Telegram bot tokens, Discord webhook tokens, and query strings', () => {
    const sample = `Failed ${buildUrl('https', 'tg.example.test', '/bot999:SECRET_TOK/sendMessage')} and ${buildUrl('https', 'tg.example.test', '/bot999%3AENCODED_TOK/sendMessage')} and ${buildUrl('https', 'discord.example.test', '/api/webhooks/123/abcDEF?wait=true')} with mySecretKey and sec%2Fret`;
    const out = redactWebhookText(sample, ['mySecretKey', 'sec/ret']);
    assert.equal(out.includes('SECRET_TOK'), false);
    assert.equal(out.includes('ENCODED_TOK'), false);
    assert.equal(out.includes('abcDEF'), false);
    assert.equal(out.includes('mySecretKey'), false);
    assert.equal(out.includes('sec%2Fret'), false);
    assert.equal(out.includes('wait=true'), false);
    assert.ok(out.includes('/bot[REDACTED]/sendMessage'));
    assert.ok(out.includes('[REDACTED]'));
  });

  it('buildWebhookRequest sanitizes ntfy title header to printable ASCII', () => {
    const ntfyUrl = buildUrl('https', 'ntfy.example.test', '/lmcp-alerts');
    const req = buildWebhookRequest(
      { id: 'w-ascii', type: 'ntfy', url: ntfyUrl },
      { event: 'approval_requested', title: '🚨 Approval — café tool', message: 'Body keeps café 🚀' }
    );
    assert.match(req.headers.title, /^[\x20-\x7e]+$/);
    assert.equal(req.headers.title, 'Approval  caf tool');
    assert.equal(req.body, 'Body keeps café 🚀');

    const emojiOnly = buildWebhookRequest(
      { id: 'w-emoji', type: 'ntfy', url: ntfyUrl },
      { event: 'job_completed', title: '🚀🔥', message: 'ok' }
    );
    assert.equal(emojiOnly.headers.title, 'Local MCP Alert');
  });

  it('blocks private/loopback URLs via SSRF guard, enforces cooldown throttling, and redacts delivery errors', async () => {
    // 1. Real pinnedFetch blocks loopback SSRF cleanly
    const ssrfNotifier = new WebhookNotifier({
      settings: {
        enabled: true,
        events: ['approval_requested'],
        targets: [
          {
            id: 'w-local',
            type: 'generic',
            url: buildUrl('http', '127.0.0.1:9999', '/hook'),
            secret: 'topsecret123',
            enabled: true,
          },
        ],
      },
    });
    const ssrfRes = await ssrfNotifier.sendTest();
    assert.equal(ssrfRes.ok, false);
    assert.equal(ssrfRes.results.length, 1);
    assert.match(String(ssrfRes.results[0].error), /Blocked private\/internal IP/i);
    assert.equal(String(ssrfRes.results[0].error).includes('topsecret123'), false);

    // 2. Cooldown throttling + event filtering with mocked fetchFn
    let now = 1_700_000_000_000;
    /** @type {Array<{ url: string, opts: any }>} */
    const sent = [];
    const notifier = new WebhookNotifier({
      now: () => now,
      cooldownMs: 10_000,
      fetchFn: /** @type {any} */ (
        async (/** @type {string} */ url, /** @type {any} */ opts) => {
          sent.push({ url, opts });
          return { finalUrl: url, status: 200, contentType: 'text/plain', body: Buffer.from('ok') };
        }
      ),
      settings: {
        enabled: true,
        events: ['approval_requested'],
        targets: [{ id: 'w1', type: 'ntfy', url: buildUrl('https', 'ntfy.example.test', '/lmcp-test'), enabled: true }],
      },
    });

    notifier.notify('approval_requested', 'k1', 'Approve', 'tool1');
    notifier.notify('approval_requested', 'k1', 'Approve', 'tool1-dup'); // throttled
    notifier.notify('tunnel_failed', 'k2', 'Tunnel', 'ignored event'); // not subscribed
    await waitFor(() => sent.length >= 1, { timeoutMs: 2000, intervalMs: 5 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].opts.method, 'POST');
    assert.equal(sent[0].opts.maxRedirects, 0);

    // After cooldown expires, same eventKey delivers again
    now += 11_000;
    notifier.notify('approval_requested', 'k1', 'Approve', 'tool1-again');
    await waitFor(() => sent.length >= 2, { timeoutMs: 2000, intervalMs: 5 });
    assert.equal(sent.length, 2);

    // sendTest delivers to specific targetId and returns error for unknown targetId
    const testOk = await notifier.sendTest({ targetId: 'w1' });
    assert.equal(testOk.ok, true);
    assert.equal(testOk.results[0].status, 200);
    const testMissing = await notifier.sendTest({ targetId: 'does-not-exist' });
    assert.equal(testMissing.ok, false);
  });

  it('SettingsStore persists webhook secrets privately and redacts them in getPublic()', async (t) => {
    const tmpDir = await createTempDir('lmcp-wh-settings-', t);
    try {
      const store = new SettingsStore(path.join(tmpDir, 'config.json'));
      const topic1 = buildUrl('https', 'ntfy.example.test', '/topic');
      const topic2 = buildUrl('https', 'ntfy.example.test', '/topic-2');
      await store.update({
        webhooks: {
          enabled: true,
          events: ['approval_requested', 'job_completed'],
          targets: [{ id: 'wh_1', type: 'ntfy', url: topic1, secret: 'my-secret-token', enabled: true }],
        },
      });
      const full = store.get();
      assert.equal(full.webhooks?.enabled, true);
      assert.equal(full.webhooks?.targets[0].secret, 'my-secret-token');

      const pub = store.getPublic();
      assert.equal(pub.webhooks.targets[0].secretConfigured, true);
      assert.equal('secret' in pub.webhooks.targets[0], false);

      // Updating target without re-sending secret preserves existing secret
      await store.update({
        webhooks: {
          targets: [{ id: 'wh_1', type: 'ntfy', url: topic2, enabled: true }],
        },
      });
      assert.equal(store.get().webhooks?.targets[0].secret, 'my-secret-token');
      assert.equal(store.get().webhooks?.targets[0].url, topic2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
