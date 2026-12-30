// @ts-check
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ConnectionStore,
  maskWebhookUrl,
  validateActionPathTemplate,
  parseServiceAccountJson,
  validateAllowedOrigin,
  validateBaseUrl,
  validateConnectorAction,
  validateConnectorHeaders,
} from '../../src/local-connector/connection-store.js';
import { mergeConnectorSettings } from '../../src/shared/settings-store.js';
import {
  TokenBucketLimiter,
  decide,
  detectGraphqlOperationType,
  isWriteMethod,
  matchAllowlist,
  normalizeRequestPath,
  sanitizeConnectorArgsForAudit,
} from '../../src/local-connector/policy.js';

describe('Local Connector policy engine', () => {
  it('normalizes valid paths and blocks traversal, encoded slashes, backslashes, and schemes', () => {
    assert.equal(normalizeRequestPath(''), '/');
    assert.equal(normalizeRequestPath('/v1//items/./123?foo=bar#frag'), '/v1/items/123');
    assert.equal(normalizeRequestPath('/a/b/../c'), '/a/c');
    assert.throws(() => normalizeRequestPath('/a/../../etc/passwd'), /traversal/i);
    assert.throws(() => normalizeRequestPath('/a%2fb'), /encoded slashes/i);
    assert.throws(() => normalizeRequestPath('/a%5cb'), /encoded slashes/i);
    assert.throws(() => normalizeRequestPath('/a%00b'), /encoded slashes/i);
    assert.throws(() => normalizeRequestPath('/a\\b'), /encoded slashes|backslashes/i);
    assert.throws(() => normalizeRequestPath('https://evil.example/x'), /relative/i);
    assert.throws(() => normalizeRequestPath('//evil.example/x'), /relative/i);
    assert.throws(() => normalizeRequestPath('/bad%ZZ'), /malformed/i);
    assert.throws(() => normalizeRequestPath('/line\nbreak'), /control/i);
  });

  it('classifies HTTP methods into read vs write', () => {
    assert.equal(isWriteMethod('GET'), false);
    assert.equal(isWriteMethod('head'), false);
    assert.equal(isWriteMethod('OPTIONS'), false);
    assert.equal(isWriteMethod('POST'), true);
    assert.equal(isWriteMethod('PUT'), true);
    assert.equal(isWriteMethod('PATCH'), true);
    assert.equal(isWriteMethod('DELETE'), true);
  });

  it('detects GraphQL operation types and fails closed on malformed or batched mutations', () => {
    assert.equal(detectGraphqlOperationType({ query: '{ viewer { login } }' }), 'query');
    assert.equal(
      detectGraphqlOperationType({
        query: '# mutation fake\nquery GetUser { user(note: "mutation { delete }") { id } }',
      }),
      'query'
    );
    assert.equal(
      detectGraphqlOperationType({
        query: 'query Q { item(desc: """mutation { boom }""") { id } }',
      }),
      'query'
    );
    assert.equal(detectGraphqlOperationType({ query: 'mutation { createIssue { id } }' }), 'mutation');
    assert.equal(detectGraphqlOperationType({ query: 'subscription { events { id } }' }), 'subscription');
    assert.equal(detectGraphqlOperationType({ query: '{ unbalanced {' }), 'unknown');
    assert.equal(detectGraphqlOperationType('mutation { a }', 'application/graphql'), 'mutation');
    assert.equal(detectGraphqlOperationType('query { a }', 'application/graphql'), 'query');
    assert.equal(detectGraphqlOperationType([{ query: '{ a }' }, { query: 'mutation { b }' }]), 'mutation');
    assert.equal(detectGraphqlOperationType([{ query: '{ a }' }, { query: '{ b }' }]), 'query');
    assert.equal(detectGraphqlOperationType({ notQuery: 1 }, 'application/json', false), null);
    assert.equal(detectGraphqlOperationType({ notQuery: 1 }, 'application/json', true), 'unknown');
  });

  it('matches pathAllowlist globs (* single segment, ** multi segment, method prefixes)', () => {
    const patterns = ['GET /repos/*', 'POST /repos/*/issues', '/public/**'];
    assert.equal(matchAllowlist(patterns, 'GET', '/repos/local-mcp'), true);
    assert.equal(matchAllowlist(patterns, 'GET', '/repos/local-mcp/extra'), false);
    assert.equal(matchAllowlist(patterns, 'POST', '/repos/local-mcp/issues'), true);
    assert.equal(matchAllowlist(patterns, 'DELETE', '/repos/local-mcp/issues'), false);
    assert.equal(matchAllowlist(patterns, 'DELETE', '/public/a/b/c'), true);
    assert.equal(matchAllowlist([], 'GET', '/anything'), false);

    // Query-bearing patterns stay active in decide() while decision.normalizedPath stays query-free
    const qConn = /** @type {any} */ ({
      id: 'qapi',
      name: 'Query API',
      kind: 'rest',
      baseUrl: 'https://api.example.com',
      enabled: true,
      readOnly: false,
      requireApproval: 'always',
      pathAllowlist: ['GET /v1/items?type=read', 'GET /v1/search?q=*'],
    });
    const matchedQuery = decide({
      conn: qConn,
      method: 'GET',
      path: '/v1/items?type=read#frag',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(matchedQuery.allowlisted, true);
    assert.equal(matchedQuery.needsApproval, false);
    assert.equal(matchedQuery.normalizedPath, '/v1/items');

    const unmatchedQuery = decide({
      conn: qConn,
      method: 'GET',
      path: '/v1/items?type=delete',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(unmatchedQuery.allowlisted, false);
    assert.equal(unmatchedQuery.needsApproval, true);
    assert.equal(
      decide({
        conn: qConn,
        method: 'GET',
        path: '/v1/other/../items?type=read',
        globalReadOnly: false,
        serviceReadOnly: false,
      }).allowlisted,
      true
    );
    assert.equal(
      decide({
        conn: qConn,
        method: 'GET',
        path: '/v1/items/../secret?type=read',
        globalReadOnly: false,
        serviceReadOnly: false,
      }).allowlisted,
      false
    );
  });

  it('enforces decide() precedence: disabled > allowlist > Read-Only > approval', () => {
    /** @type {any} */
    const baseConn = {
      id: 'gh',
      name: 'GitHub',
      kind: 'rest',
      baseUrl: 'https://api.github.com',
      enabled: true,
      readOnly: false,
      requireApproval: 'writes',
      pathAllowlist: [],
    };

    assert.equal(
      decide({
        conn: { ...baseConn, enabled: false },
        method: 'GET',
        path: '/user',
        globalReadOnly: false,
        serviceReadOnly: false,
      }).allowed,
      false
    );
    // Allowlist bypasses connection readOnly & approval, while global/service Read-Only always denies writes
    const allowlistedWrite = decide({
      conn: { ...baseConn, readOnly: true, pathAllowlist: ['POST /issues'] },
      method: 'POST',
      path: '/issues',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(allowlistedWrite.allowed, true);
    assert.equal(allowlistedWrite.allowlisted, true);
    assert.equal(allowlistedWrite.needsApproval, false);

    assert.equal(
      decide({ conn: baseConn, method: 'POST', path: '/issues', globalReadOnly: true, serviceReadOnly: false }).allowed,
      false
    );
    assert.equal(
      decide({ conn: baseConn, method: 'POST', path: '/issues', globalReadOnly: false, serviceReadOnly: true }).allowed,
      false
    );
    assert.equal(
      decide({
        conn: { ...baseConn, readOnly: true },
        method: 'POST',
        path: '/issues',
        globalReadOnly: false,
        serviceReadOnly: false,
      }).allowed,
      false
    );
    // GraphQL query allowed in Read-Only mode, GraphQL mutation denied
    assert.equal(
      decide({
        conn: { ...baseConn, kind: 'graphql' },
        method: 'POST',
        path: '/graphql',
        body: { query: '{ viewer { login } }' },
        globalReadOnly: true,
        serviceReadOnly: false,
      }).allowed,
      true
    );
    assert.equal(
      decide({
        conn: { ...baseConn, kind: 'graphql' },
        method: 'POST',
        path: '/graphql',
        body: { query: 'mutation { createIssue { id } }' },
        globalReadOnly: true,
        serviceReadOnly: false,
      }).allowed,
      false
    );
    // Approval modes: writes, always, off
    const readDec = decide({
      conn: baseConn,
      method: 'GET',
      path: '/user',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(readDec.allowed, true);
    assert.equal(readDec.needsApproval, false);

    const writeDec = decide({
      conn: baseConn,
      method: 'POST',
      path: '/issues',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(writeDec.allowed, true);
    assert.equal(writeDec.needsApproval, true);

    const alwaysDec = decide({
      conn: { ...baseConn, requireApproval: 'always' },
      method: 'GET',
      path: '/user',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(alwaysDec.allowed, true);
    assert.equal(alwaysDec.needsApproval, true);

    const offDec = decide({
      conn: { ...baseConn, requireApproval: 'off' },
      method: 'POST',
      path: '/issues',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(offDec.allowed, true);
    assert.equal(offDec.needsApproval, false);
  });

  it('enforces TokenBucketLimiter rate limits with refill, delete, and idle pruning', () => {
    let now = 1_000_000;
    const limiter = new TokenBucketLimiter(() => now);
    assert.equal(limiter.consume('c1', 2).allowed, true);
    assert.equal(limiter.consume('c1', 2).allowed, true);
    const blocked = limiter.consume('c1', 2);
    assert.equal(blocked.allowed, false);
    assert.ok((blocked.retryAfterMs ?? 0) > 0);
    now += 31_000; // > half a minute -> +1 token refilled
    assert.equal(limiter.consume('c1', 2).allowed, true);

    assert.equal(limiter.delete('c1'), true);
    assert.equal(limiter.delete('c1'), false);
    assert.equal(limiter.consume('c2', 1).allowed, true);
    now += 20 * 60_000;
    assert.equal(limiter.prune(), 1);
  });

  it('redacts sensitive fields in sanitizeConnectorArgsForAudit', () => {
    const out = sanitizeConnectorArgsForAudit(
      'connection_call',
      {
        connectionId: 'gh',
        headers: { Authorization: 'Bearer super-secret-token-1234', 'X-Custom': 'ok' },
        body: { apiKey: 'sk-1234567890abcdef', note: 'hello' },
        webhookUrl: 'https://discord.com/api/webhooks/123456/secret-token-value',
      },
      ['sk-1234567890abcdef']
    );
    const serialized = JSON.stringify(out);
    assert.ok(!serialized.includes('super-secret-token-1234'));
    assert.ok(!serialized.includes('sk-1234567890abcdef'));
    assert.ok(!serialized.includes('secret-token-value'));
    assert.equal(out.connectionId, 'gh');
    assert.equal(out.body, '[BODY]');
    assert.equal(out.headers, '[REDACTED]');
  });

  it('validates connector headers, baseUrl, action path templates, actions, and webhook masking', () => {
    assert.equal(maskWebhookUrl(''), '');
    assert.equal(maskWebhookUrl('https://hooks.example.com/secret/abc'), 'https://hooks.example.com/…');
    assert.equal(maskWebhookUrl('not-a-url'), 'not-a-url');

    assert.deepEqual(validateConnectorHeaders(undefined), {});
    assert.throws(() => validateConnectorHeaders(['bad']), /must be an object/i);
    assert.throws(() => validateConnectorHeaders({ 'Bad Header': '1' }), /Invalid header name/i);
    assert.throws(() => validateConnectorHeaders({ Authorization: 'Bearer x' }), /forbidden/i);
    assert.throws(() => validateConnectorHeaders({ 'Proxy-Auth': 'x' }), /forbidden/i);
    assert.throws(() => validateConnectorHeaders({ 'X-Test': 'a\r\nb' }), /control characters/i);
    assert.deepEqual(validateConnectorHeaders({ 'X-Test': ' ok ' }), { 'X-Test': 'ok' });

    assert.equal(validateBaseUrl('', true), '');
    assert.throws(() => validateBaseUrl(''), /required/i);
    assert.throws(() => validateBaseUrl('not-url'), /Invalid baseUrl/i);
    assert.throws(() => validateBaseUrl('ftp://example.com'), /Unsupported baseUrl protocol/i);
    assert.throws(() => validateBaseUrl('https://user:pass@example.com'), /embedded credentials/i);
    assert.equal(validateBaseUrl('https://api.example.com///'), 'https://api.example.com');

    assert.throws(() => validateActionPathTemplate('no-slash'), /must start with/i);
    assert.throws(() => validateActionPathTemplate(`/${'a'.repeat(513)}`), /512/);
    assert.throws(() => validateActionPathTemplate('/a\\b'), /control characters/i);
    assert.throws(() => validateActionPathTemplate('/a/../b'), /traversal/i);
    assert.throws(() => validateActionPathTemplate('/a/{bad'), /placeholder/i);
    assert.equal(validateActionPathTemplate('/repos/{owner}/{repo}'), '/repos/{owner}/{repo}');

    assert.throws(() => validateConnectorAction(/** @type {any} */ (null)), /must be an object/i);
    assert.throws(() => validateConnectorAction({ id: 'BAD ID', name: 'x', pathTemplate: '/a' }), /Invalid action id/i);
    assert.throws(() => validateConnectorAction({ id: 'ok', name: '', pathTemplate: '/a' }), /name is required/i);
    assert.throws(
      () => validateConnectorAction({ id: 'ok', name: 'Ok', method: 'TRACE', pathTemplate: '/a' }),
      /Unsupported HTTP method/i
    );
    assert.throws(
      () =>
        validateConnectorAction({ id: 'ok', name: 'Ok', method: 'GET', pathTemplate: '/a', requireApproval: 'bad' }),
      /Invalid requireApproval/i
    );
    const act = validateConnectorAction({
      id: 'list-items',
      name: 'List Items',
      description: 'Desc',
      method: 'POST',
      pathTemplate: '/items/{id}',
      defaultHeaders: { 'X-Api': '1' },
      defaultBody: { ok: true },
      readOnly: false,
      requireApproval: 'always',
    });
    assert.equal(act.id, 'list-items');
    assert.equal(act.requireApproval, 'always');
  });

  it('validates allowedOrigins, multi-origin decide(), audit redaction, and parseServiceAccountJson', () => {
    assert.equal(validateAllowedOrigin('https://*.googleapis.com'), 'https://*.googleapis.com');
    assert.equal(validateAllowedOrigin('https://API.Example.com:8443'), 'https://api.example.com:8443');
    assert.throws(() => validateAllowedOrigin('http://api.example.com'), /HTTPS/i);
    assert.throws(() => validateAllowedOrigin('https://*'), /Invalid allowedOrigin/i);
    assert.throws(() => validateAllowedOrigin('https://*.com'), /at least two valid DNS labels/i);
    assert.throws(() => validateAllowedOrigin('https://*.googleapis.com:8443'), /wildcard port|port/i);
    assert.throws(() => validateAllowedOrigin('https://api.example.com/path'), /path|query|fragment/i);

    const multiConn = {
      id: 'gcp',
      name: 'GCP',
      kind: 'rest',
      enabled: true,
      readOnly: false,
      requireApproval: 'writes',
      baseUrl: 'https://www.googleapis.com',
      allowedOrigins: ['https://*.googleapis.com'],
      pathAllowlist: ['GET /storage/**'],
    };
    const okMulti = decide({
      conn: /** @type {any} */ (multiConn),
      method: 'GET',
      path: 'https://storage.googleapis.com/storage/v1/b',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(okMulti.allowed, true);
    assert.equal(okMulti.allowlisted, true);

    const badMulti = decide({
      conn: /** @type {any} */ (multiConn),
      method: 'GET',
      path: 'https://evil-googleapis.com/storage/v1/b',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(badMulti.allowed, false);

    const credUrlDecision = decide({
      conn: /** @type {any} */ (multiConn),
      method: 'GET',
      path: 'https://user:pass@storage.googleapis.com/storage/v1/b',
      globalReadOnly: false,
      serviceReadOnly: false,
    });
    assert.equal(credUrlDecision.allowed, false);
    assert.match(String(credUrlDecision.reason || ''), /embedded credentials/i);

    const sanitized = sanitizeConnectorArgsForAudit(
      'connection_call',
      {
        privateKey: '-----BEGIN PRIVATE KEY-----abc',
        serviceAccountJson: '{"private_key":"secret"}',
        assertion: 'eyJ.eyJ.sig',
      },
      []
    );
    assert.equal(sanitized.privateKey, '[REDACTED]');
    assert.equal(sanitized.serviceAccountJson, '[REDACTED]');
    assert.equal(sanitized.assertion, '[REDACTED]');

    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const parsed = parseServiceAccountJson(
      JSON.stringify({
        type: 'service_account',
        client_email: 'svc@demo.iam.gserviceaccount.com',
        private_key: privateKey,
        private_key_id: 'k1',
      })
    );
    assert.equal(parsed.serviceAccountEmail, 'svc@demo.iam.gserviceaccount.com');
    assert.equal(parsed.privateKeyId, 'k1');
    assert.equal(parsed.tokenUrl, 'https://oauth2.googleapis.com/token');

    assert.throws(() => parseServiceAccountJson('not-json'), /Invalid Service Account JSON/i);
    assert.throws(() => parseServiceAccountJson(JSON.stringify({ type: 'authorized_user' })), /service_account/i);
    assert.throws(
      () =>
        parseServiceAccountJson(
          JSON.stringify({
            type: 'service_account',
            client_email: 'svc@demo.iam.gserviceaccount.com',
            private_key: 'not-a-pem',
          })
        ),
      /PEM private key/i
    );
  });

  it('blocks forbidden idempotency.headerName values in ConnectionStore and settings-store', async () => {
    const store = new ConnectionStore({
      settingsStore: /** @type {any} */ ({
        get: () => ({ services: { connector: { connections: [], defaultRateLimitPerMin: 60 } } }),
        update: async () => {},
      }),
    });

    for (const forbidden of ['Authorization', 'Cookie', 'Host', 'Proxy-Authorization']) {
      await assert.rejects(
        () =>
          store.upsert({
            id: 'idem-bad',
            name: 'Idem Bad',
            kind: 'rest',
            baseUrl: 'https://api.example.com',
            idempotency: { autoHeader: true, headerName: forbidden },
          }),
        /Forbidden idempotency headerName/i
      );
    }

    const merged = mergeConnectorSettings({
      connections: [
        {
          id: 'idem-norm',
          name: 'Idem Norm',
          kind: 'rest',
          baseUrl: 'https://api.example.com',
          idempotency: { autoHeader: true, headerName: 'Authorization' },
        },
      ],
    });
    assert.equal(merged.connections[0]?.idempotency?.headerName, 'Idempotency-Key');
  });
});
