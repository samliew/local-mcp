// @ts-check
import assert from 'node:assert/strict';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import {
  buildClientConfigPayload,
  getDefaultClientConfigPath,
  isPathGitignored,
  isServiceEnabledInConfig,
  isWorkspaceLocalConfigPath,
  mergeJsoncConfigPreservingComments,
  parseStrictJsonPreserveSafety,
  runClientConfigCommand,
  writeClientConfigFile,
} from '../../src/shared/client-config-generator.js';

describe('MCP Client Config Generator', () => {
  it('resolves OS-aware default paths for every supported client', () => {
    const winClaude = getDefaultClientConfigPath('claude-desktop', {
      platform: 'win32',
      homedir: 'C:\\Users\\Sam',
      env: { APPDATA: 'C:\\Users\\Sam\\AppData\\Roaming' },
    });
    assert.ok(winClaude?.includes('Claude'));
    assert.ok(winClaude?.endsWith('claude_desktop_config.json'));

    const macClaude = getDefaultClientConfigPath('claude-desktop', {
      platform: 'darwin',
      homedir: '/Users/sam',
      env: {},
    });
    assert.ok(macClaude?.includes('Application Support'));

    const linuxClaude = getDefaultClientConfigPath('claude-desktop', {
      platform: 'linux',
      homedir: '/home/sam',
      env: { XDG_CONFIG_HOME: '/home/sam/.cfg' },
    });
    assert.equal(linuxClaude, path.join('/home/sam/.cfg', 'Claude', 'claude_desktop_config.json'));

    const cursorLocal = getDefaultClientConfigPath('cursor', { cwd: '/repo', global: false });
    assert.equal(cursorLocal, path.join('/repo', '.cursor', 'mcp.json'));
    const cursorGlobal = getDefaultClientConfigPath('cursor', { homedir: '/home/sam', global: true });
    assert.equal(cursorGlobal, path.join('/home/sam', '.cursor', 'mcp.json'));

    assert.ok(getDefaultClientConfigPath('windsurf', { homedir: '/home/sam' })?.includes('windsurf'));
    assert.ok(getDefaultClientConfigPath('vscode', { cwd: '/repo' })?.endsWith(path.join('.vscode', 'mcp.json')));
    assert.ok(getDefaultClientConfigPath('antigravity', { homedir: '/home/sam' })?.includes('antigravity'));
    assert.equal(getDefaultClientConfigPath('generic'), null);
    assert.throws(() => getDefaultClientConfigPath('unknown-client'), /Unsupported client/);
  });

  it('builds payloads with redacted vs revealed tokens across clients and services', () => {
    const secret = 'lmcp_super_secret_token_1234567890';
    const claudeRedacted = buildClientConfigPayload({
      client: 'claude-desktop',
      service: 'shared',
      gatewayPort: 8932,
      token: secret,
      reveal: false,
    });
    assert.equal(claudeRedacted.rootKey, 'mcpServers');
    assert.ok(!claudeRedacted.url.includes(secret));

    const vscodeRevealed = buildClientConfigPayload({
      client: 'vscode',
      service: 'folder',
      gatewayPort: 8932,
      token: secret,
      reveal: true,
    });
    assert.equal(vscodeRevealed.rootKey, 'servers');
    assert.equal(vscodeRevealed.serverName, 'local-mcp-folder');
    assert.ok(vscodeRevealed.url.endsWith(`/folder/mcp/${secret}`));

    const generic = buildClientConfigPayload({
      client: 'generic',
      service: 'db',
      publicBaseUrl: 'https://host.ts.net/',
      token: secret,
      reveal: true,
    });
    assert.equal(generic.rootKey, 'endpoints');
    assert.equal(generic.url, `https://host.ts.net/db/mcp/${secret}`);

    assert.throws(() => buildClientConfigPayload({ client: 'bad' }), /Unsupported client/);
    assert.throws(() => buildClientConfigPayload({ client: 'vscode', service: 'bad' }), /Unsupported service/);
  });

  it('strips UTF-8 BOM only and fails closed on JSONC comments or trailing commas', () => {
    const withBom = '\uFEFF{"mcpServers":{"existing":{"url":"http://localhost"}}}';
    const parsed = parseStrictJsonPreserveSafety(withBom, 'test.json');
    assert.ok(parsed.mcpServers);
    assert.deepEqual(parseStrictJsonPreserveSafety('   ', 'empty.json'), {});

    assert.throws(
      () => parseStrictJsonPreserveSafety('{\n// user comment\n"mcpServers":{}\n}', 'commented.json'),
      /JSONC comments/
    );
    assert.throws(
      () => parseStrictJsonPreserveSafety('{"mcpServers":{},}', 'trailing.json'),
      /JSONC comments or trailing commas/
    );
    assert.throws(() => parseStrictJsonPreserveSafety('[]', 'array.json'), /top-level JSON object/);
  });

  it('merges atomically with .bak backup and enforces workspace secret-leak guard', async (t) => {
    const tmp = await createTempDir('lmcp-cc-', t);
    try {
      const target = path.join(tmp, 'claude_desktop_config.json');
      await writeFile(target, JSON.stringify({ mcpServers: { other: { url: 'http://other' } } }, null, 2), 'utf8');

      const built = buildClientConfigPayload({
        client: 'claude-desktop',
        token: 'lmcp_tok_1234567890',
        reveal: true,
      });
      const res = await writeClientConfigFile({
        targetPath: target,
        client: 'claude-desktop',
        serverName: built.serverName,
        rootKey: built.rootKey,
        payload: built.payload,
        reveal: true,
      });
      assert.ok(res.backupPath && res.backupPath.endsWith('.bak'));
      const merged = JSON.parse(await readFile(target, 'utf8'));
      assert.ok(merged.mcpServers.other);
      assert.ok(merged.mcpServers['local-mcp']);

      // Workspace secret-leak guard blocks --write --reveal into non-gitignored .vscode/mcp.json
      const wsTarget = path.join(tmp, '.vscode', 'mcp.json');
      assert.equal(isWorkspaceLocalConfigPath(wsTarget), true);
      const vsBuilt = buildClientConfigPayload({ client: 'vscode', token: 'lmcp_tok_1234567890', reveal: true });
      await assert.rejects(
        () =>
          writeClientConfigFile({
            targetPath: wsTarget,
            client: 'vscode',
            serverName: vsBuilt.serverName,
            rootKey: vsBuilt.rootKey,
            payload: vsBuilt.payload,
            reveal: true,
            force: false,
            isGitignoredFn: () => false,
          }),
        /non-gitignored workspace config/
      );

      // Allowed when gitignored or --force
      const wsRes = await writeClientConfigFile({
        targetPath: wsTarget,
        client: 'vscode',
        serverName: vsBuilt.serverName,
        rootKey: vsBuilt.rootKey,
        payload: vsBuilt.payload,
        reveal: true,
        force: true,
        isGitignoredFn: () => false,
      });
      assert.equal(wsRes.backupPath, null);
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('handles runClientConfigCommand print, disabled-service warning, confirm cancel, and gitignore helper', async () => {
    assert.equal(isServiceEnabledInConfig('shared', { db: { enabled: false } }), true);
    assert.equal(isServiceEnabledInConfig('db', { db: { enabled: false } }), false);
    assert.equal(
      isPathGitignored('/tmp/x', () => ''),
      true
    );
    assert.equal(
      isPathGitignored('/tmp/x', () => {
        throw new Error('not ignored');
      }),
      false
    );

    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    const disabled = await runClientConfigCommand({
      client: 'vscode',
      service: 'db',
      servicesConfig: { db: { enabled: false } },
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    assert.equal(disabled.ok, false);
    assert.equal(disabled.exitCode, 1);
    assert.match(err[0], /disabled in config\.json/);

    const printed = await runClientConfigCommand({
      client: 'cursor',
      service: 'shared',
      token: 'lmcp_secret_abc1234567',
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    assert.equal(printed.ok, true);
    assert.ok(out[0].includes('"mcpServers"'));

    const cancelled = await runClientConfigCommand({
      client: 'cursor',
      write: true,
      customPath: path.join(os.tmpdir(), 'unused-cursor-mcp.json'),
      confirmFn: async () => false,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.exitCode, 1);
  });

  it('preserves JSONC comments and trailing commas when writing client configs', async (t) => {
    const tmp = await createTempDir('lmcp-jsonc-', t);
    try {
      const target = path.join(tmp, 'mcp.json');
      const original = [
        '{',
        '  // User comment that must be preserved',
        '  "servers": {',
        '    /* Block comment */',
        '    "existing": { "url": "http://localhost:9999" },',
        '  },',
        '}',
      ].join('\n');
      await writeFile(target, original, 'utf8');

      const { backupPath } = await writeClientConfigFile({
        targetPath: target,
        client: 'vscode',
        serverName: 'local-mcp',
        rootKey: 'servers',
        payload: { servers: { 'local-mcp': { type: 'http', url: 'http://127.0.0.1:8932/mcp' } } },
      });
      assert.ok(backupPath);
      const updated = await readFile(target, 'utf8');
      assert.ok(updated.includes('// User comment that must be preserved'));
      assert.ok(updated.includes('/* Block comment */'));
      assert.ok(updated.includes('"existing"'));
      assert.ok(updated.includes('"local-mcp"'));

      assert.throws(
        () => mergeJsoncConfigPreservingComments('[]', 'servers', 'local-mcp', {}, 'arr.json'),
        /top-level JSON object/
      );
      assert.throws(
        () => mergeJsoncConfigPreservingComments('{ broken', 'servers', 'local-mcp', {}, 'bad.json'),
        /Invalid JSON\/JSONC/
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('supports ssh service, normalizes relative workspace paths, passes -- to git check-ignore, and chmods .bak to 0o600', async (t) => {
    const sshCfg = buildClientConfigPayload({
      client: 'cursor',
      service: 'ssh',
      gatewayPort: 8932,
      token: 'lmcp_ssh_tok_1234567890',
      reveal: true,
    });
    assert.equal(sshCfg.serverName, 'local-mcp-ssh');
    assert.equal(sshCfg.url, 'http://127.0.0.1:8932/ssh/mcp/lmcp_ssh_tok_1234567890');

    assert.equal(isWorkspaceLocalConfigPath('.cursor/mcp.json'), true);
    assert.equal(isWorkspaceLocalConfigPath('./.cursor/mcp.json'), true);
    assert.equal(isWorkspaceLocalConfigPath('.vscode/mcp.json'), true);
    assert.equal(isWorkspaceLocalConfigPath('.cursor\\mcp.json'), true);
    assert.equal(isWorkspaceLocalConfigPath('/home/user/.cursor/mcp.json'), true);
    assert.equal(isWorkspaceLocalConfigPath('other/mcp.json'), false);

    /** @type {string[][]} */
    const gitArgCalls = [];
    assert.equal(
      isPathGitignored('-leading-dash.json', (_file, args) => {
        gitArgCalls.push(args);
        return '';
      }),
      true
    );
    assert.deepEqual(gitArgCalls[0], ['check-ignore', '-q', '--', '-leading-dash.json']);

    if (process.platform !== 'win32') {
      const tmp = await createTempDir('lmcp-bak-mode-', t);
      try {
        const target = path.join(tmp, 'config.json');
        await writeFile(target, '{"mcpServers":{}}\n', { encoding: 'utf8', mode: 0o644 });
        const res = await writeClientConfigFile({
          targetPath: target,
          client: 'cursor',
          serverName: 'local-mcp-ssh',
          rootKey: 'mcpServers',
          payload: sshCfg.payload,
        });
        assert.ok(res.backupPath);
        const st = await stat(res.backupPath);
        assert.equal(st.mode & 0o777, 0o600);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    }
  });
});
