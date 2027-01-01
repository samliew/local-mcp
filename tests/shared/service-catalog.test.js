// @ts-check
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SELF_REPAIR_SERVICE_IDS,
  SERVICE_BY_ID,
  SERVICE_CATALOG,
  SERVICE_IDS,
  WORKFLOW_TARGET_SERVICE_IDS,
  getServiceMeta,
} from '../../src/shared/service-catalog.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXPECTED_IDS = [
  'browser',
  'folder',
  'terminal',
  'desktop',
  'download',
  'connector',
  'db',
  'automation',
  'ssh',
  'agents',
];

describe('service-catalog', () => {
  it('defines all 10 managed services in canonical order and freezes metadata', () => {
    assert.deepEqual(SERVICE_IDS, EXPECTED_IDS);
    assert.equal(SERVICE_CATALOG.length, 10);
    assert.equal(Object.isFrozen(SERVICE_CATALOG), true);
    assert.equal(Object.isFrozen(SERVICE_IDS), true);
    assert.equal(Object.isFrozen(SERVICE_BY_ID), true);
    assert.equal(Object.isFrozen(SELF_REPAIR_SERVICE_IDS), true);
    assert.equal(Object.isFrozen(WORKFLOW_TARGET_SERVICE_IDS), true);

    assert.deepEqual(SELF_REPAIR_SERVICE_IDS, EXPECTED_IDS);
    assert.deepEqual(WORKFLOW_TARGET_SERVICE_IDS, EXPECTED_IDS);

    for (const svc of SERVICE_CATALOG) {
      assert.equal(Object.isFrozen(svc), true);
      assert.equal(svc.route, `/${svc.id}`);
      assert.equal(svc.mcpPath, `/${svc.id}`);
      assert.equal(svc.settingsKey, svc.id);
      assert.equal(svc.supportsSelfRepair, true);
      assert.equal(svc.supportsWorkflowTarget, true);
      assert.match(svc.label, /^Local /);
      assert.match(svc.accentColor, /^#[0-9a-f]{6}$/);
      assert.strictEqual(SERVICE_BY_ID[svc.id], svc);
    }
  });

  it('matches labels and accent colors defined in common.scss and service-self-repair.js', async () => {
    const scss = await readFile(path.join(REPO_ROOT, 'src/shared/css/common.scss'), 'utf8');
    const selfRepairSrc = await readFile(path.join(REPO_ROOT, 'src/shared/service-self-repair.js'), 'utf8');

    const rootMatch = scss.match(/:root\s*\{([^}]*)\}/);
    const rootTokens = new Map();
    if (rootMatch) {
      for (const m of rootMatch[1].matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-f]{3,6})\s*;/gi)) {
        rootTokens.set(m[1].toLowerCase(), m[2].toLowerCase());
      }
    }

    for (const svc of SERVICE_CATALOG) {
      const accentRe = new RegExp(
        `\\[data-service='${svc.id}'\\]\\s*\\{\\s*--svc-accent:\\s*(#[0-9a-f]{6}|var\\(--[a-z0-9-]+\\));`,
        'i'
      );
      const match = scss.match(accentRe);
      assert.ok(match, `Expected CSS accent color for ${svc.id}`);
      const rawValue = match[1].toLowerCase();
      const varMatch = rawValue.match(/^var\((--[a-z0-9-]+)\)$/);
      const resolved = varMatch ? rootTokens.get(varMatch[1]) : rawValue;
      assert.equal(resolved, svc.accentColor.toLowerCase());

      assert.ok(
        selfRepairSrc.includes(`${svc.id}: '${svc.label}'`),
        `Expected SERVICE_LABELS entry for ${svc.id}: '${svc.label}'`
      );
    }
  });

  it('getServiceMeta returns metadata for valid IDs and null for unknown or prototype keys', () => {
    assert.equal(getServiceMeta('ssh')?.label, 'Local SSH');
    assert.equal(getServiceMeta('db')?.label, 'Local DB');
    assert.equal(getServiceMeta('unknown'), null);
    assert.equal(getServiceMeta(''), null);
    assert.equal(getServiceMeta(null), null);
    assert.equal(getServiceMeta(undefined), null);
    assert.equal(getServiceMeta('__proto__'), null);
    assert.equal(getServiceMeta('toString'), null);
    assert.equal(getServiceMeta('constructor'), null);
  });
});
