// @ts-check
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createFsTools } from '../../src/local-folder/tools/fs-tools.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/shared/settings-store.js';
import { createTempDir } from '../helpers/test-utils.js';

function getProjectSummaryTool() {
  const tool = createFsTools().find((t) => t.name === 'project_summary');
  assert.ok(tool, 'expected project_summary tool');
  return tool;
}

describe('Phase 2.2 workspace instructions & opt-in skills', () => {
  it('discovers, caps, and secret-redacts AGENTS.md and CLAUDE.md without untrusted-content wrapping', async (t) => {
    const root = await createTempDir('proj-instr-', t);
    const secretVal = 'lmcp_super_secret_keyring_token_12345';
    await writeFile(
      path.join(root, 'AGENTS.md'),
      `# Project Rules\nToken: ${secretVal}\nBearer sk-test1234567890abcdef123456\n${'x'.repeat(20_000)}`,
      'utf8'
    );
    await writeFile(path.join(root, 'CLAUDE.md'), '# Claude Rules\nUse snake_case.\n', 'utf8');

    const mounts = new MountManager([
      { name: 'repo', rootPath: root, readOnly: true, addedAt: new Date().toISOString() },
    ]);
    const tool = getProjectSummaryTool();
    const res = /** @type {any} */ (
      await tool.handler(
        { mount: 'repo' },
        {
          mounts,
          snapshots: /** @type {any} */ ({}),
          getSecurity: () => ({ readOnly: true, shellEnabled: false, secretGuardEnabled: true }),
          keyring: {
            redact: (/** @type {string} */ s) => s.replaceAll(secretVal, '[REDACTED_KEY]'),
          },
        }
      )
    );

    assert.equal(res.instructions.length, 2);
    const agents = res.instructions.find((/** @type {any} */ i) => i.file === 'AGENTS.md');
    assert.ok(agents);
    assert.equal(agents.truncated, true);
    assert.ok(agents.bytes > 16 * 1024);
    assert.ok(!agents.content.includes(secretVal), 'expected keyring secret to be redacted');
    assert.match(agents.content, /\[REDACTED_KEY\]/);
    assert.ok(!agents.content.includes('untrusted'), 'must not wrap trusted workspace instructions');
    assert.deepEqual(res.skills, []);
  });

  it('ignores skill directories unless explicitly opted in and rejects traversal/symlink escapes', async (t) => {
    const root = await createTempDir('proj-skills-', t);
    const outside = await createTempDir('proj-skills-out-', t);
    const skillDir = path.join(root, 'skills', 'alpha');
    const outsideSkillDir = path.join(outside, 'evil');
    await mkdir(skillDir, { recursive: true });
    await mkdir(outsideSkillDir, { recursive: true });
    await writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: alpha-skill\ndescription: Helps with alpha tasks.\n---\n# Alpha\n',
      'utf8'
    );
    await writeFile(
      path.join(outsideSkillDir, 'SKILL.md'),
      '---\nname: evil-skill\ndescription: Should never be read.\n---\n',
      'utf8'
    );

    const escapeLink = path.join(root, 'skills', 'escape-link');
    let symlinkCreated;
    try {
      await symlink(outsideSkillDir, escapeLink, 'junction');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const mountConfig = /** @type {any} */ ({
      name: 'repo',
      rootPath: root,
      readOnly: true,
      addedAt: new Date().toISOString(),
      skill_paths: ['skills/alpha', '../outside/evil', ...(symlinkCreated ? ['skills/escape-link'] : [])],
    });
    const mounts = new MountManager([mountConfig]);

    const tool = getProjectSummaryTool();
    const res = /** @type {any} */ (
      await tool.handler(
        { mount: 'repo' },
        {
          mounts,
          snapshots: /** @type {any} */ ({}),
          getSecurity: () => ({ readOnly: true, shellEnabled: false, secretGuardEnabled: true }),
        }
      )
    );

    assert.equal(res.skills.length, 1);
    assert.equal(res.skills[0].name, 'alpha-skill');
    assert.equal(res.skills[0].description, 'Helps with alpha tasks.');
    assert.equal(res.skills[0].path, 'skills/alpha/SKILL.md');
  });

  it('persists skill_paths through mergeUserSettings', () => {
    const merged = mergeUserSettings(
      {
        services: {
          folder: {
            mounts: [
              {
                name: 'repo',
                path: 'C:/tmp/repo',
                readOnly: false,
                skill_paths: ['  skills/a ', '', 'skills/a', 'skills/b\nignored'],
              },
            ],
          },
        },
      },
      DEFAULT_USER_SETTINGS
    );
    assert.deepEqual(merged.services.folder.mounts[0].skill_paths, ['skills/a']);
  });
});
