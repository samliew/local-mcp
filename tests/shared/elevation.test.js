// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildManualElevationCommand,
  classifyElevationError,
  encodePowerShellCommand,
  escapeAppleScriptDoubleQuoted,
  escapePosixSingleQuoted,
  escapePowerShellSingleQuoted,
  getSystemPowerShellPath,
  isElevated,
  isInteractiveSession,
  quoteWindowsCommandLineArg,
  runElevated,
  spawnElevatedDetached,
  validateBinaryContainment,
} from '../../src/shared/elevation.js';

describe('shared elevation helper', () => {
  it('getSystemPowerShellPath() uses absolute SystemRoot/WINDIR path and defaults to C:\\Windows', () => {
    assert.equal(
      getSystemPowerShellPath({ SystemRoot: 'D:\\Win' }),
      'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    );
    assert.equal(
      getSystemPowerShellPath({ WINDIR: 'E:\\Windows' }),
      'E:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    );
    assert.equal(getSystemPowerShellPath({}), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });

  it('encodePowerShellCommand() encodes UTF-16LE Base64', () => {
    const encoded = encodePowerShellCommand('Write-Output "hi"');
    assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), 'Write-Output "hi"');
  });

  it('quoting helpers escape quotes safely and reject CR/LF/NUL', () => {
    assert.equal(escapePowerShellSingleQuoted("C:\\a'b\\app.exe"), "'C:\\a''b\\app.exe'");
    assert.equal(escapePosixSingleQuoted("/opt/it's/bin"), "'/opt/it'\\''s/bin'");
    assert.equal(escapeAppleScriptDoubleQuoted('cmd "a" \\ b'), '"cmd \\"a\\" \\\\ b"');

    for (const bad of ['a\rb', 'a\nb', 'a\0b']) {
      assert.throws(() => escapePowerShellSingleQuoted(bad), /control character/);
      assert.throws(() => escapePosixSingleQuoted(bad), /control character/);
      assert.throws(() => escapeAppleScriptDoubleQuoted(bad), /control character/);
    }
  });

  it('isElevated() checks POSIX geteuid and Windows Administrator role', async () => {
    assert.equal(await isElevated({ platform: 'linux', geteuidFn: () => 0 }), true);
    assert.equal(await isElevated({ platform: 'linux', geteuidFn: () => 1000 }), false);
    assert.equal(
      await isElevated({
        platform: 'linux',
        geteuidFn: () => {
          throw new Error('fail');
        },
      }),
      false
    );

    const winTrue = await isElevated({
      platform: 'win32',
      execFileFn: async (file, args) => {
        assert.match(file, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
        assert.ok(args.includes('-EncodedCommand'));
        return { stdout: 'True\r\n' };
      },
    });
    assert.equal(winTrue, true);

    const winFalse = await isElevated({
      platform: 'win32',
      execFileFn: async () => ({ stdout: 'False\r\n' }),
    });
    assert.equal(winFalse, false);

    const winErr = await isElevated({
      platform: 'win32',
      execFileFn: async () => {
        throw new Error('ps error');
      },
    });
    assert.equal(winErr, false);
  });

  it('isInteractiveSession() detects interactive sessions across win32, darwin, and linux', async () => {
    assert.equal(
      await isInteractiveSession({ platform: 'win32', execFileFn: async () => ({ stdout: 'True\n' }) }),
      true
    );
    assert.equal(
      await isInteractiveSession({ platform: 'win32', execFileFn: async () => ({ stdout: 'False\n' }) }),
      false
    );
    assert.equal(
      await isInteractiveSession({
        platform: 'win32',
        execFileFn: async () => {
          throw new Error('boom');
        },
      }),
      false
    );

    assert.equal(
      await isInteractiveSession({
        platform: 'darwin',
        execFileFn: async (file, args) => {
          assert.equal(file, 'launchctl');
          assert.deepEqual(args, ['managername']);
          return { stdout: 'Aqua\n' };
        },
      }),
      true
    );
    assert.equal(
      await isInteractiveSession({ platform: 'darwin', execFileFn: async () => ({ stdout: 'Background\n' }) }),
      false
    );
    assert.equal(
      await isInteractiveSession({
        platform: 'darwin',
        execFileFn: async () => {
          throw new Error('no launchctl');
        },
      }),
      false
    );

    assert.equal(await isInteractiveSession({ platform: 'linux', env: { DISPLAY: ':0' } }), true);
    assert.equal(await isInteractiveSession({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } }), true);
    assert.equal(await isInteractiveSession({ platform: 'linux', env: {} }), false);
  });

  it('classifyElevationError() distinguishes cancel/policy/non-interactive/password/access/failed without bare 1223', () => {
    assert.equal(classifyElevationError(new Error('Process exited with code 1223 on port'), null), 'failed');
    assert.equal(classifyElevationError(null, 1223), 'cancelled');
    assert.equal(classifyElevationError(null, -128), 'cancelled');
    assert.equal(classifyElevationError(null, 126), 'cancelled');
    assert.equal(classifyElevationError(new Error('The operation was canceled by the user.'), null), 'cancelled');
    assert.equal(classifyElevationError(new Error('Win32 error 1223'), null), 'cancelled');
    assert.equal(classifyElevationError(new Error('0x800704c7'), null), 'cancelled');
    assert.equal(classifyElevationError(null, 1260), 'policy_blocked');
    assert.equal(classifyElevationError(new Error('Blocked by group policy'), null), 'policy_blocked');
    assert.equal(classifyElevationError(new Error('Session 0 non-interactive'), null), 'non_interactive');
    assert.equal(classifyElevationError(new Error('sudo: a password is required'), 1), 'password_required');
    assert.equal(classifyElevationError(null, 5), 'access_denied');
    assert.equal(classifyElevationError(null, 740), 'access_denied');
    assert.equal(classifyElevationError(null, 127), 'access_denied');
    assert.equal(classifyElevationError(Object.assign(new Error('nope'), { code: 'EPERM' }), null), 'access_denied');
    assert.equal(classifyElevationError(new Error('Access is denied'), null), 'access_denied');
    assert.equal(classifyElevationError(new Error('unknown crash'), 1), 'failed');
  });

  it('buildManualElevationCommand() generates clean platform commands and rejects unsafe specs', () => {
    const winSvc = buildManualElevationCommand(
      { kind: 'start_service', serviceName: 'Mesh Agent' },
      { platform: 'win32' }
    );
    assert.equal(winSvc.command, "Start-Service -Name 'Mesh Agent'");
    assert.ok(winSvc.steps.length >= 2);

    const darwinSvc = buildManualElevationCommand(
      { kind: 'start_service', serviceName: 'meshagent' },
      { platform: 'darwin' }
    );
    assert.equal(darwinSvc.command, "sudo launchctl kickstart -k 'system/meshagent'");

    const linuxSvc = buildManualElevationCommand(
      { kind: 'start_service', serviceName: 'meshagent' },
      { platform: 'linux' }
    );
    assert.equal(linuxSvc.command, "sudo systemctl start 'meshagent'");

    const winBin = buildManualElevationCommand(
      { kind: 'exec_binary', filePath: "C:\\Program Files\\Sam's\\agent.exe", args: ['-fullinstall'] },
      { platform: 'win32' }
    );
    assert.equal(
      winBin.command,
      "Start-Process -FilePath 'C:\\Program Files\\Sam''s\\agent.exe' -ArgumentList @('-fullinstall') -Verb RunAs -Wait"
    );

    const posixBin = buildManualElevationCommand(
      { kind: 'exec_binary', filePath: '/opt/mesh/agent', args: ['-fullinstall'] },
      { platform: 'linux' }
    );
    assert.equal(posixBin.command, "sudo '/opt/mesh/agent' '-fullinstall'");

    assert.throws(
      () => buildManualElevationCommand({ kind: 'start_service', serviceName: 'bad;rm -rf /' }),
      /Invalid service name/
    );
    assert.throws(
      () => buildManualElevationCommand({ kind: 'exec_binary', filePath: '/bin/ok\nwhoami' }),
      /Invalid executable path/
    );
    assert.throws(
      () => buildManualElevationCommand({ kind: 'exec_binary', filePath: '/bin/ok', args: ['a\0b'] }),
      /Invalid argument/
    );
    assert.throws(
      () => buildManualElevationCommand(/** @type {any} */ ({ kind: 'raw_shell', command: 'id' })),
      /Unsupported elevation spec/
    );
  });

  it('runElevated() enforces lstat non-symlink and realpath containment for allowedDirs', async () => {
    const tmpBase = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-elev-')));
    try {
      const allowedDir = path.join(tmpBase, 'allowed');
      const outsideDir = path.join(tmpBase, 'outside');
      await mkdir(allowedDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });

      const goodBin = path.join(allowedDir, 'agent.bin');
      const outsideBin = path.join(outsideDir, 'evil.bin');
      await writeFile(goodBin, 'ok', 'utf8');
      await writeFile(outsideBin, 'no', 'utf8');

      const outsideRes = await runElevated(
        { kind: 'exec_binary', filePath: outsideBin, allowedDirs: [allowedDir] },
        { platform: 'linux', geteuidFn: () => 0 }
      );
      assert.equal(outsideRes.ok, false);
      assert.equal(outsideRes.errorKind, 'access_denied');
      assert.match(outsideRes.stderr, /outside the allowed directories/);

      const missingRes = await runElevated(
        { kind: 'exec_binary', filePath: path.join(allowedDir, 'missing.bin'), allowedDirs: [allowedDir] },
        { platform: 'linux', geteuidFn: () => 0 }
      );
      assert.equal(missingRes.ok, false);
      assert.match(missingRes.stderr, /could not be inspected/);

      const dirAsBin = await runElevated(
        { kind: 'exec_binary', filePath: allowedDir, allowedDirs: [tmpBase] },
        { platform: 'linux', geteuidFn: () => 0 }
      );
      assert.equal(dirAsBin.ok, false);
      assert.match(dirAsBin.stderr, /not a regular file/);

      const linkPath = path.join(allowedDir, 'link.bin');
      try {
        await symlink(goodBin, linkPath);
        const symRes = await runElevated(
          { kind: 'exec_binary', filePath: linkPath, allowedDirs: [allowedDir] },
          { platform: 'linux', geteuidFn: () => 0 }
        );
        assert.equal(symRes.ok, false);
        assert.match(symRes.stderr, /symbolic link/);
      } catch {
        // Symlink creation may require privilege on some Windows hosts; covered via mock below.
        const mockSymRes = await runElevated(
          { kind: 'exec_binary', filePath: goodBin, allowedDirs: [allowedDir] },
          {
            platform: 'linux',
            geteuidFn: () => 0,
            lstatFn: async () => ({ isSymbolicLink: () => true, isFile: () => false }),
          }
        );
        assert.equal(mockSymRes.ok, false);
        assert.match(mockSymRes.stderr, /symbolic link/);
      }

      const okRes = await runElevated(
        { kind: 'exec_binary', filePath: goodBin, args: ['--check'], allowedDirs: [allowedDir] },
        {
          platform: process.platform,
          geteuidFn: () => 0,
          execFileFn: async (file, args) => {
            if (process.platform === 'win32') {
              const idx = args.indexOf('-EncodedCommand');
              if (idx >= 0) return { stdout: 'True' };
            }
            assert.equal(file, goodBin);
            assert.deepEqual(args, ['--check']);
            return { stdout: 'done' };
          },
        }
      );
      assert.equal(okRes.ok, true);
      assert.equal(okRes.method, 'direct');
      assert.equal(okRes.stdout, 'done');

      const directFail = await runElevated(
        { kind: 'exec_binary', filePath: goodBin, args: ['--bad'], allowedDirs: [allowedDir] },
        {
          platform: 'linux',
          geteuidFn: () => 0,
          realpathFn: async (p) => p.replace(/\\/g, '/'),
          execFileFn: async () => {
            throw Object.assign(new Error('exec failed'), { code: 2, stderr: 'boom' });
          },
        }
      );
      assert.equal(directFail.ok, false);
      assert.equal(directFail.method, 'direct');
      assert.equal(directFail.exitCode, 2);

      // realpath error on target rejects safely
      const realpathFail = await runElevated(
        { kind: 'exec_binary', filePath: goodBin, allowedDirs: [allowedDir] },
        {
          platform: process.platform,
          geteuidFn: () => 0,
          realpathFn: async () => {
            throw new Error('ELOOP');
          },
        }
      );
      assert.equal(realpathFail.ok, false);
      assert.match(realpathFail.stderr, /could not be resolved/);
    } finally {
      await rm(tmpBase, { recursive: true, force: true });
    }
  });

  it('runElevated() handles win32 Session 0, direct admin, runas success, and temp status cleanup on cancel', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-elev-win-')));
    try {
      // Session 0 fails fast without creating temp files
      const nonInt = await runElevated(
        { kind: 'start_service', serviceName: 'Mesh Agent' },
        {
          platform: 'win32',
          tmpDir,
          execFileFn: async (_file, args) => {
            const idx = args.indexOf('-EncodedCommand');
            const script = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
            if (script.includes('IsInRole')) return { stdout: 'False' };
            return { stdout: 'False' };
          },
        }
      );
      assert.equal(nonInt.ok, false);
      assert.equal(nonInt.errorKind, 'non_interactive');
      assert.equal((await readdir(tmpDir)).length, 0);

      // Already elevated runs direct
      const direct = await runElevated(
        { kind: 'start_service', serviceName: 'Mesh Agent' },
        {
          platform: 'win32',
          tmpDir,
          execFileFn: async (_file, args) => {
            const idx = args.indexOf('-EncodedCommand');
            const script = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
            if (script.includes('IsInRole')) return { stdout: 'True' };
            assert.match(script, /Start-Service -Name 'Mesh Agent'/);
            return { stdout: 'started' };
          },
        }
      );
      assert.equal(direct.ok, true);
      assert.equal(direct.method, 'direct');

      // RunAs success checks -WindowStyle Hidden and null $p check
      const runasOk = await runElevated(
        { kind: 'exec_binary', filePath: 'C:\\Mesh\\agent.exe', args: ['-fullinstall'] },
        {
          platform: 'win32',
          tmpDir,
          execFileFn: async (_file, args) => {
            const idx = args.indexOf('-EncodedCommand');
            const script = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
            if (script.includes('IsInRole')) return { stdout: 'False' };
            if (script.includes('SessionId')) return { stdout: 'True' };
            assert.match(script, /if \(-not \$p\)/);
            assert.match(script, /-WindowStyle Hidden/);
            assert.match(script, /\[int\]\$p\.ExitCode/);
            return { stdout: '' };
          },
        }
      );
      assert.equal(runasOk.ok, true);
      assert.equal(runasOk.method, 'runas');
      assert.equal((await readdir(tmpDir)).length, 0);

      // RunAs cancelled reads nativeErrorCode from status JSON and deletes temp file in finally
      /** @type {string} */
      let seenStatusFile = '';
      const runasCancel = await runElevated(
        { kind: 'start_service', serviceName: 'Mesh Agent' },
        {
          platform: 'win32',
          tmpDir,
          windowStyleHidden: false,
          execFileFn: async (_file, args) => {
            const idx = args.indexOf('-EncodedCommand');
            const script = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
            if (script.includes('IsInRole')) return { stdout: 'False' };
            if (script.includes('SessionId')) return { stdout: 'True' };
            assert.doesNotMatch(script, /-WindowStyle Hidden/);
            const match = /Set-Content -LiteralPath '([^']+)'/.exec(script);
            assert.ok(match);
            seenStatusFile = match[1];
            await writeFile(
              seenStatusFile,
              JSON.stringify({ nativeErrorCode: 1223, error: 'The operation was canceled by the user.' }),
              'utf8'
            );
            const err = Object.assign(new Error('exit 1223'), { code: 1 });
            throw err;
          },
        }
      );
      assert.equal(runasCancel.ok, false);
      assert.equal(runasCancel.method, 'runas');
      assert.equal(runasCancel.errorKind, 'cancelled');
      assert.equal(runasCancel.exitCode, 1223);
      assert.equal(existsSync(seenStatusFile), false);

      // RunAs reads exitCode: 5 (access_denied) from status JSON and cleans up
      const runasDenied = await runElevated(
        { kind: 'start_service', serviceName: 'Mesh Agent' },
        {
          platform: 'win32',
          tmpDir,
          execFileFn: async (_file, args) => {
            const idx = args.indexOf('-EncodedCommand');
            const script = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
            if (script.includes('IsInRole')) return { stdout: 'False' };
            if (script.includes('SessionId')) return { stdout: 'True' };
            const match = /Set-Content -LiteralPath '([^']+)'/.exec(script);
            assert.ok(match);
            await writeFile(match[1], JSON.stringify({ exitCode: 5, error: 'Access is denied' }), 'utf8');
            throw Object.assign(new Error('exit 5'), { code: 1 });
          },
        }
      );
      assert.equal(runasDenied.ok, false);
      assert.equal(runasDenied.errorKind, 'access_denied');
      assert.equal(runasDenied.exitCode, 5);
      assert.equal((await readdir(tmpDir)).length, 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runElevated() handles Linux sudo-n -> pkexec and macOS sudo-n -> osascript fallbacks', async () => {
    // Linux sudo -n success
    const linuxSudoOk = await runElevated(
      { kind: 'start_service', serviceName: 'meshagent' },
      {
        platform: 'linux',
        geteuidFn: () => 1000,
        execFileFn: async (file, args) => {
          assert.equal(file, 'sudo');
          assert.deepEqual(args, ['-n', 'systemctl', 'start', 'meshagent']);
          return { stdout: '' };
        },
      }
    );
    assert.equal(linuxSudoOk.ok, true);
    assert.equal(linuxSudoOk.method, 'sudo-n');

    // Linux sudo -n password required -> pkexec success
    const linuxPkexec = await runElevated(
      { kind: 'start_service', serviceName: 'meshagent' },
      {
        platform: 'linux',
        env: { DISPLAY: ':0' },
        geteuidFn: () => 1000,
        execFileFn: async (file, args) => {
          if (file === 'sudo') throw Object.assign(new Error('sudo: a password is required'), { code: 1 });
          assert.equal(file, 'pkexec');
          assert.deepEqual(args, ['systemctl', 'start', 'meshagent']);
          return { stdout: 'ok' };
        },
      }
    );
    assert.equal(linuxPkexec.ok, true);
    assert.equal(linuxPkexec.method, 'pkexec');

    // Linux sudo -n password required + headless -> non_interactive
    const linuxHeadless = await runElevated(
      { kind: 'start_service', serviceName: 'meshagent' },
      {
        platform: 'linux',
        env: {},
        geteuidFn: () => 1000,
        execFileFn: async () => {
          throw Object.assign(new Error('sudo: a password is required'), { code: 1 });
        },
      }
    );
    assert.equal(linuxHeadless.ok, false);
    assert.equal(linuxHeadless.errorKind, 'non_interactive');

    // Linux sudo -n non-password failure stops without pkexec
    const linuxOtherErr = await runElevated(
      { kind: 'start_service', serviceName: 'meshagent' },
      {
        platform: 'linux',
        env: { DISPLAY: ':0' },
        geteuidFn: () => 1000,
        execFileFn: async (file) => {
          assert.equal(file, 'sudo');
          throw Object.assign(new Error('Unit meshagent.service not found.'), { code: 5 });
        },
      }
    );
    assert.equal(linuxOtherErr.ok, false);
    assert.equal(linuxOtherErr.method, 'sudo-n');

    // macOS sudo -n password required -> osascript double-escaped
    const macOk = await runElevated(
      { kind: 'start_service', serviceName: 'meshagent' },
      {
        platform: 'darwin',
        geteuidFn: () => 501,
        execFileFn: async (file, args) => {
          if (file === 'sudo') throw Object.assign(new Error('sudo: a password is required'), { code: 1 });
          if (file === 'launchctl') return { stdout: 'Aqua\n' };
          assert.equal(file, 'osascript');
          assert.equal(args[0], '-e');
          assert.match(
            args[1],
            /^do shell script "'launchctl' 'kickstart' '-k' 'system\/meshagent'" with administrator privileges$/
          );
          return { stdout: '' };
        },
      }
    );
    assert.equal(macOk.ok, true);
    assert.equal(macOk.method, 'osascript');

    // macOS osascript -128 cancel
    const macCancel = await runElevated(
      { kind: 'start_service', serviceName: 'meshagent' },
      {
        platform: 'darwin',
        geteuidFn: () => 501,
        execFileFn: async (file) => {
          if (file === 'sudo') throw Object.assign(new Error('sudo: a password is required'), { code: 1 });
          if (file === 'launchctl') return { stdout: 'Aqua\n' };
          throw Object.assign(new Error('User canceled. (-128)'), { code: -128 });
        },
      }
    );
    assert.equal(macCancel.ok, false);
    assert.equal(macCancel.method, 'osascript');
    assert.equal(macCancel.errorKind, 'cancelled');

    // Linux pkexec failure
    const linuxPkexecFail = await runElevated(
      { kind: 'start_service', serviceName: 'meshagent' },
      {
        platform: 'linux',
        env: { DISPLAY: ':0' },
        geteuidFn: () => 1000,
        execFileFn: async (file) => {
          if (file === 'sudo') throw Object.assign(new Error('sudo: a password is required'), { code: 1 });
          throw Object.assign(new Error('dismissed'), { code: 126 });
        },
      }
    );
    assert.equal(linuxPkexecFail.ok, false);
    assert.equal(linuxPkexecFail.method, 'pkexec');
    assert.equal(linuxPkexecFail.errorKind, 'cancelled');

    // Linux sudo missing (ENOENT) falls through to pkexec
    const linuxSudoMissing = await runElevated(
      { kind: 'start_service', serviceName: 'meshagent' },
      {
        platform: 'linux',
        env: { DISPLAY: ':0' },
        geteuidFn: () => 1000,
        execFileFn: async (file) => {
          if (file === 'sudo') throw Object.assign(new Error('spawn sudo ENOENT'), { code: 'ENOENT' });
          assert.equal(file, 'pkexec');
          return { stdout: 'ok' };
        },
      }
    );
    assert.equal(linuxSudoMissing.ok, true);
    assert.equal(linuxSudoMissing.method, 'pkexec');

    // Test default fallback check on win32 missing allowed dir inside containment
    assert.equal(classifyElevationError({ code: 1260 }), 'policy_blocked');
    assert.equal(classifyElevationError({ message: 'no display' }, null), 'non_interactive');
    assert.equal(classifyElevationError(null, null, 'permission denied'), 'access_denied');
  });

  it('quoteWindowsCommandLineArg() quotes spaces, quotes, backslashes and rejects control chars', () => {
    assert.equal(quoteWindowsCommandLineArg(''), '""');
    assert.equal(quoteWindowsCommandLineArg('plain'), 'plain');
    assert.equal(quoteWindowsCommandLineArg('arg with space'), '"arg with space"');
    assert.equal(quoteWindowsCommandLineArg('a"b'), '"a\\"b"');
    assert.throws(() => quoteWindowsCommandLineArg('bad\narg'), /control character/);
  });

  it('spawnElevatedDetached() handles direct, non-win32, non-interactive, containment, koffi, and PowerShell fallback', async () => {
    // Direct bypass when already elevated
    const direct = await spawnElevatedDetached(
      { kind: 'exec_binary', filePath: 'C:\\node.exe', args: ['worker.js'] },
      { platform: 'linux', geteuidFn: () => 0 }
    );
    assert.equal(direct.ok, true);
    assert.equal(direct.method, 'direct');

    // Non-win32 rejected when unelevated
    const nonWin = await spawnElevatedDetached(
      { kind: 'exec_binary', filePath: '/usr/bin/node', args: ['worker.js'] },
      { platform: 'linux', geteuidFn: () => 1000 }
    );
    assert.equal(nonWin.ok, false);

    // Script containment rejection via exported validateBinaryContainment
    const tmpBase = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-det-')));
    try {
      const allowedDir = path.join(tmpBase, 'allowed');
      const outsideDir = path.join(tmpBase, 'outside');
      await mkdir(allowedDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      const outsideScript = path.join(outsideDir, 'worker.js');
      await writeFile(outsideScript, '// worker', 'utf8');

      const vErr = await validateBinaryContainment(outsideScript, [allowedDir]);
      assert.match(vErr ?? '', /outside the allowed/);

      const scriptBlocked = await spawnElevatedDetached(
        { kind: 'exec_binary', filePath: 'C:\\node.exe', args: [outsideScript] },
        { platform: 'win32', scriptPath: outsideScript, allowedScriptDirs: [allowedDir] }
      );
      assert.equal(scriptBlocked.ok, false);
      assert.equal(scriptBlocked.errorKind, 'access_denied');
    } finally {
      await rm(tmpBase, { recursive: true, force: true });
    }

    // Non-interactive win32 fails fast
    const nonInt = await spawnElevatedDetached(
      { kind: 'exec_binary', filePath: 'C:\\node.exe', args: ['worker.js'] },
      {
        platform: 'win32',
        execFileFn: async () => ({ stdout: 'False\r\n' }),
      }
    );
    assert.equal(nonInt.ok, false);
    assert.equal(nonInt.errorKind, 'non_interactive');

    // shellExecuteFn success and UAC cancel
    const okShell = await spawnElevatedDetached(
      { kind: 'exec_binary', filePath: 'C:\\node.exe', args: ['worker.js'] },
      {
        platform: 'win32',
        execFileFn: async (_f, args) => {
          const decoded = Buffer.from(args[args.length - 1], 'base64').toString('utf16le');
          return { stdout: decoded.includes('IsInRole') ? 'False\r\n' : 'True\r\n' };
        },
        shellExecuteFn: async () => ({ ok: true, hInstance: 42, pid: 1234 }),
      }
    );
    assert.equal(okShell.ok, true);
    assert.equal(okShell.method, 'runas');
    assert.equal(okShell.pid, 1234);

    const cancelShell = await spawnElevatedDetached(
      { kind: 'exec_binary', filePath: 'C:\\node.exe', args: ['worker.js'] },
      {
        platform: 'win32',
        execFileFn: async (_f, args) => {
          const decoded = Buffer.from(args[args.length - 1], 'base64').toString('utf16le');
          return { stdout: decoded.includes('IsInRole') ? 'False\r\n' : 'True\r\n' };
        },
        shellExecuteFn: async () => ({ ok: false, errorCode: 1223, error: 'Canceled by user' }),
      }
    );
    assert.equal(cancelShell.ok, false);
    assert.equal(cancelShell.errorKind, 'cancelled');

    // PowerShell fallback when koffi is unavailable
    const psTmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-ps-det-')));
    try {
      const psOk = await spawnElevatedDetached(
        { kind: 'exec_binary', filePath: 'C:\\node.exe', args: ['worker.js'] },
        {
          platform: 'win32',
          tmpDir: psTmp,
          loadKoffiFn: async () => {
            throw new Error('no koffi');
          },
          execFileFn: async (_f, args) => {
            const decoded = Buffer.from(args[args.length - 1], 'base64').toString('utf16le');
            if (decoded.includes('IsInRole')) return { stdout: 'False\r\n' };
            if (decoded.includes('UserInteractive')) return { stdout: 'True\r\n' };
            return { stdout: '4567\r\n' };
          },
        }
      );
      assert.equal(psOk.ok, true);
      assert.equal(psOk.pid, 4567);
    } finally {
      await rm(psTmp, { recursive: true, force: true });
    }
  });

  it('spawnElevatedDetached captures elevated PID via koffi ShellExecuteExW (SEE_MASK_NOCLOSEPROCESS)', async () => {
    let closedHandle = false;
    const fakeKoffi = {
      struct: () => ({}),
      sizeof: () => 112,
      load: (/** @type {string} */ dll) => ({
        func: (/** @type {string} */ sig) => {
          const fn = sig.split('(')[0].trim().split(/\s+/).pop() || sig;
          return (/** @type {unknown[]} */ ...args) => {
            if (dll === 'shell32.dll' && fn === 'ShellExecuteExW') {
              const sei = /** @type {Record<string, unknown>} */ (args[0]);
              sei.hProcess = { handle: 1 };
              return true;
            }
            if (dll === 'kernel32.dll' && fn === 'GetProcessId') return 7788;
            if (dll === 'kernel32.dll' && fn === 'CloseHandle') {
              closedHandle = true;
              return true;
            }
            return 0;
          };
        },
      }),
    };

    const res = await spawnElevatedDetached(
      { kind: 'exec_binary', filePath: 'C:\\node.exe', args: ['worker.js'] },
      {
        platform: 'win32',
        loadKoffiFn: async () => fakeKoffi,
        execFileFn: async (_f, args) => {
          const decoded = Buffer.from(args[args.length - 1], 'base64').toString('utf16le');
          return { stdout: decoded.includes('IsInRole') ? 'False\r\n' : 'True\r\n' };
        },
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.method, 'runas');
    assert.equal(res.pid, 7788);
    assert.equal(closedHandle, true);
  });
});
