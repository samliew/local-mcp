// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePresetPlaceholders, resolvePresetArgs, runPresetProcess } from '../../src/shared/preset-runner.js';

describe('Phase 4 — Parameterised Command Presets ({{param:default}})', () => {
  it('extracts strict placeholders and preserves Go/Docker literal templates', () => {
    const ph = parsePresetPlaceholders([
      'ps',
      '--format',
      '{{.Names}}',
      '--filter',
      'name={{service:web}}',
      '--tag',
      '{{tag}}',
      '--again',
      '{{service}}',
      '{{ $invalid }}',
    ]);
    assert.deepEqual(ph, [
      { name: 'service', defaultValue: 'web', required: false },
      { name: 'tag', defaultValue: undefined, required: true },
    ]);
  });

  it('resolves parameters per argv element with default fallback and preserves literal braces', () => {
    const resolved = resolvePresetArgs(
      ['ps', '--format', '{{.Names}}', '--filter', 'name={{service:web}}', '{{tag}}'],
      { tag: 'v2.1.0' }
    );
    assert.deepEqual(resolved, ['ps', '--format', '{{.Names}}', '--filter', 'name=web', 'v2.1.0']);
  });

  it('fails closed when required parameters are missing', () => {
    assert.throws(
      () => resolvePresetArgs(['checkout', '{{branch}}', '{{remote}}'], { branch: 'main' }),
      /Missing required preset parameter\(s\): remote/
    );
  });

  it('rejects control characters and leading-dash option injection unless explicitly allowed', () => {
    assert.throws(
      () => resolvePresetArgs(['checkout', '{{branch}}'], { branch: 'main\nrm -rf /' }),
      /disallowed control characters/
    );
    assert.throws(
      () => resolvePresetArgs(['checkout', '{{branch}}'], { branch: 'main\0bad' }),
      /disallowed control characters/
    );
    for (const bad of ['main\tbad', 'main\x07bad', 'main\x1b[31m', 'main\x7fbad']) {
      assert.throws(
        () => resolvePresetArgs(['checkout', '{{branch}}'], { branch: bad }),
        /disallowed control characters/
      );
    }
    assert.throws(
      () => resolvePresetArgs(['checkout', '{{branch}}'], { branch: '--upload-pack=evil' }),
      /cannot start with "-"/
    );
    const allowed = resolvePresetArgs(
      ['log', '{{flag}}'],
      { flag: '--oneline' },
      { flag: { allowLeadingDash: true, pattern: '^--[a-z-]+$' } }
    );
    assert.deepEqual(allowed, ['log', '--oneline']);
    assert.throws(
      () =>
        resolvePresetArgs(
          ['checkout', '{{branch}}'],
          { branch: 'bad branch!' },
          { branch: { pattern: '^[A-Za-z0-9._/-]+$' } }
        ),
      /does not match required pattern/
    );
  });

  it('executes substituted values safely with shell: false argv isolation', async () => {
    const payload = 'hello; echo SHOULD_NOT_RUN && $(whoami)';
    const { stdout } = await runPresetProcess(
      {
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '{{msg:default}}', '{{.Literal}}'],
      },
      {
        cwd: process.cwd(),
        params: { msg: payload },
      }
    );
    const parsed = JSON.parse(stdout);
    assert.deepEqual(parsed, [payload, '{{.Literal}}']);
  });
});
