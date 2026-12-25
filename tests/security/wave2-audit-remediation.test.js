// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { extractSqlIdentifiers, FORBIDDEN_READ_FUNCTIONS, validateReadOnlySql } from '../../src/shared/sql-guard.js';
import { assertNoBlockedTablesInSql } from '../../src/local-db/drivers/driver-manager.js';
import { validateDuckDbSqlPolicy } from '../../src/local-db/drivers/duckdb-driver.js';
import { validateMysqlConnectionString } from '../../src/local-db/drivers/mysql-driver.js';
import { isSelfFederationUrl } from '../../src/local-connector/mcp-federation.js';
import { WebhookSecretStore } from '../../src/local-automation/webhook-trigger.js';
import { buildMinimalSubprocessEnv } from '../../src/shared/subprocess-env.js';
import { buildPlaywrightArgs, buildPlaywrightEnv } from '../../src/local-browser/playwright-manager.js';

describe('Wave 2 audit remediation regressions', () => {
  it('SH-08 / SE-15: blocks Postgres file/dblink functions, MySQL comment tricks, and schema-qualified blockedTables', () => {
    for (const fn of ['PG_STAT_FILE', 'LO_IMPORT', 'LO_EXPORT', 'LO_GET', 'LO_FROM_BYTEA', 'DBLINK', 'DBLINK_EXEC']) {
      assert.equal(FORBIDDEN_READ_FUNCTIONS.has(fn), true, `Missing ${fn}`);
    }
    const pgRes = validateReadOnlySql("SELECT pg_stat_file('/etc/passwd')", { dialect: 'postgres' });
    assert.equal(pgRes.ok, false);

    const mysqlIdents = extractSqlIdentifiers('SELECT /*!50000 secret_tbl */ FROM `users` # ignored_tbl', {
      dialect: 'mysql',
    });
    assert.equal(mysqlIdents.includes('secret_tbl'), true);
    assert.equal(mysqlIdents.includes('ignored_tbl'), false);

    assert.throws(
      () => assertNoBlockedTablesInSql('SELECT * FROM public.secrets', ['public.secrets'], 'postgres'),
      /blockedTables/i
    );
    assert.throws(
      () => assertNoBlockedTablesInSql('SELECT /*!50000 * FROM secrets */', ['secrets'], 'mysql'),
      /blockedTables/i
    );
  });

  it('SE-04: DuckDB policy rejects string-literal replacement scans', () => {
    assert.throws(
      () => validateDuckDbSqlPolicy("SELECT * FROM '/etc/passwd'", { allowMountedFiles: true, mountedRoots: ['/tmp'] }),
      /replacement scans/i
    );
  });

  it('SE-05: MySQL connection string validation rejects multipleStatements, localInfile, flags, and JSON/weak ssl', () => {
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?multipleStatements=true', false),
      /forbidden/i
    );
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?localInfile=true', false),
      /forbidden/i
    );
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?flags=+FOUND_ROWS', false),
      /forbidden/i
    );
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?ssl={"rejectUnauthorized":false}', true),
      /JSON|weaken/i
    );
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?sslmode=skip-verify', true),
      /conflicts with TLS/i
    );
    assert.doesNotThrow(() => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db', true));
  });

  it('SE-07: isSelfFederationUrl catches loopback variants via isLocalHostIp', () => {
    const blocked = new Set([8931, 8933]);
    assert.equal(isSelfFederationUrl('http://127.0.0.2:8931/mcp', blocked), true);
    assert.equal(isSelfFederationUrl('http://[::ffff:127.0.0.1]:8931/mcp', blocked), true);
    assert.equal(isSelfFederationUrl('https://api.example.com:8931/mcp', blocked), false);
  });

  it('SE-10: webhook replay detection cannot be bypassed by mutating unsigned deliveryId', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lmcp-w2-wh-'));
    try {
      const store = new WebhookSecretStore(path.join(dir, 'secrets.json'));
      const secret = store.generateSecret('wf-1');
      const body = Buffer.from('{"hello":"world"}', 'utf8');
      const ts = String(Math.floor(Date.now() / 1000));
      const sig =
        'sha256=' +
        crypto
          .createHmac('sha256', secret)
          .update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]))
          .digest('hex');

      const first = store.verifySignature('wf-1', body, sig, ts, { deliveryId: 'deliv-a' });
      assert.equal(first.ok, true);

      const forgedReplay = store.verifySignature('wf-1', body, sig, ts, { deliveryId: 'deliv-b-forged' });
      assert.equal(forgedReplay.ok, false);
      assert.equal(forgedReplay.reason, 'replay_detected');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('SC-09 / SC-31: subprocess env allowlist strips ambient secrets and Playwright blocks --cdp-endpoint', () => {
    const fakeEnv = {
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      OPENAI_API_KEY: 'sk-secret-123',
      GITHUB_TOKEN: 'ghp_secret',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      GIT_SSH_COMMAND: 'evil',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/pw',
    };
    const minEnv = buildMinimalSubprocessEnv({ GIT_TERMINAL_PROMPT: '0' }, fakeEnv);
    assert.equal(minEnv.PATH, '/usr/bin');
    assert.equal(minEnv.SystemRoot, 'C:\\Windows');
    assert.equal(minEnv.GIT_TERMINAL_PROMPT, '0');
    assert.equal('OPENAI_API_KEY' in minEnv, false);
    assert.equal('GITHUB_TOKEN' in minEnv, false);
    assert.equal('NODE_OPTIONS' in minEnv, false);
    assert.equal('GIT_SSH_COMMAND' in minEnv, false);

    const pwEnv = buildPlaywrightEnv('ext-tok', fakeEnv);
    assert.equal(pwEnv?.PLAYWRIGHT_MCP_EXTENSION_TOKEN, 'ext-tok');
    assert.equal(pwEnv?.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw');
    assert.equal('OPENAI_API_KEY' in (pwEnv ?? {}), false);

    assert.throws(
      () =>
        buildPlaywrightArgs(
          /** @type {any} */ ({
            port: 8932,
            browserMode: 'managed',
            browserEngine: 'chromium',
            cdpEndpoint: '',
            allowRemoteCdp: false,
            stealthPreset: 'off',
            storageStatePath: '',
            profileDir: '',
            headless: true,
            sharedBrowserContext: false,
            playwrightExtraArgs: ['--cdp-endpoint=http://169.254.169.254'],
            playwrightIgnoreRoots: [],
            playwrightNavigationTimeoutMs: 30_000,
            playwrightActionTimeoutMs: 10_000,
            playwrightSettleTimeoutMs: 0,
            playwrightCaps: [],
            playwrightViewportSize: '',
            playwrightConsoleLevel: 'info',
            playwrightRedactUrlParams: true,
            playwrightBlockServiceWorkers: false,
            playwrightBackground: false,
            playwrightNoTabGroup: false,
            playwrightOutputDir: '',
          })
        ),
      /--cdp-endpoint/i
    );
  });
});
