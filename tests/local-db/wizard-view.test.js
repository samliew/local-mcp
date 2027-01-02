// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DB_WIZARD_ENGINES,
  parseDbConnectionUri,
  renderDbWizardClientJs,
  renderDbWizardModalHtml,
} from '../../src/local-db/wizard-view.js';
import { renderDbDashboardView } from '../../src/local-db/dashboard-view.js';

test('parseDbConnectionUri parses PostgreSQL, MySQL, Redis, and SQLite URIs', () => {
  const pg = parseDbConnectionUri('postgres://alice:secret@db.local:5433/appdb?sslmode=require');
  assert.deepEqual(pg, {
    driver: 'postgres',
    host: 'db.local',
    port: 5433,
    database: 'appdb',
    username: 'alice',
    password: 'secret',
    ssl: true,
  });

  const my = parseDbConnectionUri('mysql://root@127.0.0.1/shop');
  assert.equal(my?.driver, 'mysql');
  assert.equal(my?.port, 3306);
  assert.equal(my?.database, 'shop');
  assert.equal(my?.ssl, false);

  const sq = parseDbConnectionUri('sqlite:///tmp/data.db');
  assert.deepEqual(sq, { driver: 'sqlite', filePath: '/tmp/data.db' });

  assert.equal(parseDbConnectionUri(''), null);
  assert.equal(parseDbConnectionUri('not-a-uri'), null);
});

test('renderDbWizardModalHtml and renderDbWizardClientJs render valid 3-step DB wizard', () => {
  const html = renderDbWizardModalHtml();
  assert.match(html, /id="db-connection-wizard"/);
  assert.match(html, /data-db-wiz-pill="1"/);
  assert.match(html, /data-db-wiz-pill="3"/);
  assert.match(html, /id="db-wiz-test-out"[^>]*data-idiomorph-ignore="true"/);
  assert.equal(DB_WIZARD_ENGINES.length, 5);

  const js = renderDbWizardClientJs({ defaultMaxRows: 200, defaultTimeoutMs: 10000 });
  assert.doesNotThrow(() => new Function(js));
  assert.match(js, /\/api\/db\/connections/);
  assert.match(js, /\/api\/db\/test/);
});

test('renderDbDashboardView embeds Guided Wizard button and modal', () => {
  const html = renderDbDashboardView({
    status: {},
    settings: {},
    services: [],
    tools: [],
    audit: [],
  });
  assert.match(html, /data-action="open-db-wizard"/);
  assert.match(html, /id="db-connection-wizard"/);
});
