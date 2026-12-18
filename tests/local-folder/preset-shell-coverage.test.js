// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  buildScrubbedEnv,
  createPresetAndShellTools,
  suggestPresetsForMount,
} from '../../src/local-folder/tools/preset-shell-tools.js';

describe('preset-shell-tools.js coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ps-cov-'));
    await writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('buildScrubbedEnv strips secrets and suggestPresetsForMount detects package.json', async () => {
    const env = buildScrubbedEnv();
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.LMCP_TOKEN, undefined);

    const presets = await suggestPresetsForMount(tmpDir);
    assert.ok(Array.isArray(presets));
    assert.ok(presets.length >= 1);
  });

  it('createPresetAndShellTools enforces shellEnabled guard on execute_command', async () => {
    const { tools } = createPresetAndShellTools(/** @type {any} */ ({}));
    const execTool = tools.find((t) => t.name === 'execute_command');
    assert.ok(execTool);

    const ctx = /** @type {any} */ ({
      mounts: {
        resolveMount: () => ({ name: 'ws', rootPath: tmpDir }),
      },
      getSecurity: () => ({ readOnly: false, secretGuardEnabled: true, shellEnabled: false }),
      recordAudit: () => {},
    });

    await assert.rejects(() => execTool.handler({ mount: 'ws', command: 'echo hi' }, ctx), /shell|disabled/i);
  });
});
