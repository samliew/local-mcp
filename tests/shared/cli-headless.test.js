// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildLinuxSystemdUnit,
  buildMacosLaunchAgentPlist,
  buildWindowsSchedulerArgs,
  escapeSystemdArg,
  escapeXml,
  installStartup,
  uninstallStartup,
} from '../../src/shared/startup-installer.js';
import { runAuditCommand, runConfigCommand, runKeysCommand, runLogsCommand } from '../../src/shared/cli-headless.js';
import { AuditLog } from '../../src/shared/audit-log.js';

test('Phase 11: startup-installer escapes XML, systemd paths with spaces/quotes, and rejects control chars', async () => {
  assert.equal(escapeXml('<a&"b\'c>'), '&lt;a&amp;&quot;b&apos;c&gt;');
  assert.equal(escapeSystemdArg('/opt/My App/"bin"/node'), '"/opt/My App/\\"bin\\"/node"');

  const plist = buildMacosLaunchAgentPlist({
    nodeBin: '/usr/local/bin/node',
    cliScript: '/Users/Test & Co/local-mcp/bin/local-mcp.js',
    extraArgs: ['--no-funnel'],
    logsDir: '/Users/Test & Co/.local-mcp/logs',
  });
  assert.ok(plist.includes('<string>/Users/Test &amp; Co/local-mcp/bin/local-mcp.js</string>'));
  assert.ok(plist.includes('<key>KeepAlive</key>'));

  const unit = buildLinuxSystemdUnit({
    nodeBin: '/usr/bin/node',
    cliScript: '/home/user/My Projects/local-mcp/bin/local-mcp.js',
    extraArgs: ['--no-funnel'],
  });
  assert.ok(
    unit.includes(
      'ExecStart=/usr/bin/node "/home/user/My Projects/local-mcp/bin/local-mcp.js" start --daemon-child --no-funnel'
    )
  );

  const schArgs = buildWindowsSchedulerArgs({
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    cliScript: 'C:\\Users\\Sam\\local-mcp\\bin\\local-mcp.js',
    extraArgs: ['--no-funnel'],
  });
  assert.equal(schArgs[0], '/Create');
  assert.ok(schArgs.includes('ONLOGON'));

  assert.throws(
    () => buildMacosLaunchAgentPlist({ nodeBin: '/usr/bin/node\n', cliScript: '/a.js' }),
    /must not contain newline/i
  );
  assert.throws(
    () => buildLinuxSystemdUnit({ nodeBin: '/usr/bin/node', cliScript: '/a\0.js' }),
    /must not contain newline/i
  );

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-p11-startup-'));
  try {
    /** @type {string[]} */
    const calls = [];
    const mockExec = async (/** @type {string} */ file, /** @type {string[]} */ args) => {
      calls.push(`${file} ${args.join(' ')}`);
      return { stdout: '', stderr: '' };
    };

    const macPath = path.join(tmp, 'com.samliew.local-mcp.plist');
    const macRes = await installStartup({
      platform: 'darwin',
      cliScript: '/tmp/local-mcp.js',
      plistPath: macPath,
      logsDir: tmp,
      execFileFn: mockExec,
    });
    assert.equal(macRes.method, 'launchd');
    assert.ok((await readFile(macPath, 'utf8')).includes('com.samliew.local-mcp'));
    const macUn = await uninstallStartup({ platform: 'darwin', plistPath: macPath, execFileFn: mockExec });
    assert.equal(macUn.removed, true);

    const linPath = path.join(tmp, 'local-mcp.service');
    const linRes = await installStartup({
      platform: 'linux',
      cliScript: '/tmp/local-mcp.js',
      unitPath: linPath,
      execFileFn: mockExec,
    });
    assert.equal(linRes.method, 'systemd-user');
    const linUn = await uninstallStartup({ platform: 'linux', unitPath: linPath, execFileFn: mockExec });
    assert.equal(linUn.removed, true);
    assert.ok(calls.some((c) => c.startsWith('systemctl --user daemon-reload')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Phase 11: headless CLI keys, config, audit, and logs never leak secrets unexpectedly', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-p11-cli-'));
  try {
    const keysFile = path.join(tmp, 'keys.json');
    const configFile = path.join(tmp, 'config.json');
    const logsDir = path.join(tmp, 'logs');

    // Keys create / list / revoke
    const created = await runKeysCommand(
      ['keys', 'create', '--name', 'CI Bot', '--expires', '30d', '--rate-limit', '60', '--json'],
      { keysFile }
    );
    const createdJson = JSON.parse(created.output);
    assert.ok(typeof createdJson.secret === 'string' && createdJson.secret.length >= 32);
    assert.equal(createdJson.key.name, 'CI Bot');

    const listed = await runKeysCommand(['keys', 'list', '--json'], { keysFile });
    assert.ok(!listed.output.includes(createdJson.secret), 'keys list must never leak raw secret');

    const revoked = await runKeysCommand(['keys', 'revoke', createdJson.key.id, '--json'], { keysFile });
    assert.equal(JSON.parse(revoked.output).revokedId, createdJson.key.id);

    // Config set / get / diff / profile
    await runConfigCommand(['config', 'set', 'readOnlyMode', 'true', '--json'], { configFile });
    const got = await runConfigCommand(['config', 'get', 'readOnlyMode', '--json'], { configFile });
    assert.equal(JSON.parse(got.output).value, true);

    const diff = await runConfigCommand(['config', 'diff', '--json'], { configFile });
    const diffJson = JSON.parse(diff.output);
    assert.ok(diffJson.diffs.some((/** @type {any} */ d) => d.key === 'readOnlyMode' && d.value === true));

    const profApply = await runConfigCommand(['config', 'profile', 'apply', 'compact', '--json'], { configFile });
    assert.equal(JSON.parse(profApply.output).toolsetProfile, 'compact');

    // Audit export
    const logger = new AuditLog({ logDir: logsDir });
    logger.record({
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'mcp',
      path: '/mcp',
      rpcMethod: 'tools/call',
      toolName: 'git_status',
      argsSummary: '{}',
      statusCode: 200,
      durationMs: 12,
      outcome: 'allowed',
      note: null,
    });
    await logger.flush();
    const auditOut = await runAuditCommand(['audit', '--tool', 'git_status', '--format', 'csv'], { logsDir });
    assert.ok(auditOut.output.includes('git_status'));

    // Logs redaction
    await writeFile(
      path.join(logsDir, 'daemon.log'),
      'Started proxy\nURL: http://127.0.0.1:8932/mcp/lmcp_at_supersecrettoken12345\n',
      'utf8'
    );
    const logsOut = await runLogsCommand(['logs', '--lines', '10', '--json'], { logsDir });
    const logsJson = JSON.parse(logsOut.output);
    assert.equal(logsJson.lines.length, 2);
    assert.ok(!logsOut.output.includes('lmcp_at_supersecrettoken12345'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
