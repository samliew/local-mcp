// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { API_ENDPOINTS } from '../../src/shared/api-docs-catalog.js';
import { renderProviderWizardModalHtml } from '../../src/shared/provider-wizard-view.js';
import {
  SECRET_PROVIDER_IDS,
  VALID_CLOUD_PROVIDER_IDS,
  VALID_LOCAL_RUNNER_IDS,
} from '../../src/shared/settings-store.js';

const ROOT = process.cwd();
const WIZARD_FILES = [
  'src/local-connector/wizard-view.js',
  'src/local-automation/wizard-view.js',
  'src/local-db/wizard-view.js',
  'src/local-ssh/wizard-view.js',
  'src/shared/preset-wizard-view.js',
  'src/shared/connect-wizard-view.js',
  'src/shared/provider-wizard-view.js',
];

describe('Wizard endpoint & provider constant contracts', () => {
  it('every /api/* endpoint called in wizard views exists in api-docs-catalog.js', () => {
    const catalogPaths = new Set();
    for (const ep of API_ENDPOINTS) {
      catalogPaths.add(ep.path);
    }
    const apiPathRe = /['"](\/api\/[a-z0-9/_-]+)['"]/g;
    for (const rel of WIZARD_FILES) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      let m;
      while ((m = apiPathRe.exec(content)) !== null) {
        const apiPath = m[1];
        assert.ok(
          catalogPaths.has(apiPath),
          `Wizard ${rel} references unknown API path "${apiPath}" not found in api-docs-catalog.js`
        );
      }
    }
  });

  it('AI Provider Wizard dropdown options match canonical VALID_*_IDS and SECRET_PROVIDER_IDS', () => {
    const html = renderProviderWizardModalHtml();
    const localSelect = html.match(/<select id="prov-wiz-local-provider"[\s\S]*?<\/select>/);
    const cloudSelect = html.match(/<select id="prov-wiz-cloud-provider"[\s\S]*?<\/select>/);
    assert.ok(localSelect, 'local provider select missing');
    assert.ok(cloudSelect, 'cloud provider select missing');

    const localOpts = [...localSelect[0].matchAll(/<option value="([^"]+)">/g)].map((m) => m[1]);
    const cloudOpts = [...cloudSelect[0].matchAll(/<option value="([^"]+)">/g)].map((m) => m[1]);
    assert.ok(localOpts.length > 0, 'expected local runner options');
    assert.ok(cloudOpts.length > 0, 'expected cloud provider options');

    for (const id of localOpts) {
      assert.ok(
        VALID_LOCAL_RUNNER_IDS.includes(/** @type {any} */ (id)),
        `Local runner option "${id}" is not in VALID_LOCAL_RUNNER_IDS`
      );
    }
    for (const id of cloudOpts) {
      assert.ok(
        VALID_CLOUD_PROVIDER_IDS.includes(/** @type {any} */ (id)),
        `Cloud provider option "${id}" is not in VALID_CLOUD_PROVIDER_IDS`
      );
      assert.ok(
        SECRET_PROVIDER_IDS.includes(/** @type {any} */ (id)),
        `Cloud provider option "${id}" is not in SECRET_PROVIDER_IDS`
      );
    }
  });
});
