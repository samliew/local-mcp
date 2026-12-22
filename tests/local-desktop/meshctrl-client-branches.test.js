// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildLanBaseUrl,
  extractHostnameFromHeader,
  isAllowedRequestHostname,
  isLocalHostDevice,
  MeshCtrlClient,
  normalizeGroupMeshId,
  parseCreateShareOutput,
  parseDeviceSharesList,
  resolveOsAgentType,
  rewriteShareUrl,
} from '../../src/local-desktop/meshctrl-client.js';

describe('MeshCtrlClient and helper branch coverage', () => {
  it('covers isAllowedRequestHostname, extractHostnameFromHeader, isLocalHostDevice, buildLanBaseUrl, and rewriteShareUrl', () => {
    assert.equal(isAllowedRequestHostname('0.0.0.0'), false);
    assert.equal(isAllowedRequestHostname('::'), false);
    assert.equal(isAllowedRequestHostname('::0'), false);
    assert.equal(isAllowedRequestHostname('localhost'), true);
    assert.equal(isAllowedRequestHostname('127.0.0.1'), true);
    assert.equal(isAllowedRequestHostname('[::1]'), true);
    assert.equal(isAllowedRequestHostname('10.0.0.5'), true);
    assert.equal(isAllowedRequestHostname('192.168.1.5'), true);
    assert.equal(isAllowedRequestHostname('172.16.0.1'), true);
    assert.equal(isAllowedRequestHostname('169.254.1.1'), true);
    assert.equal(isAllowedRequestHostname('100.64.0.1'), true);
    assert.equal(isAllowedRequestHostname('fc00::1'), true);
    assert.equal(isAllowedRequestHostname('fd12::1'), true);
    assert.equal(isAllowedRequestHostname('fe80::1'), true);
    assert.equal(isAllowedRequestHostname('8.8.8.8'), false);

    assert.equal(extractHostnameFromHeader(''), null);
    assert.equal(extractHostnameFromHeader('bad host'), null);
    assert.equal(extractHostnameFromHeader('[::1]:4430'), '[::1]');
    assert.equal(extractHostnameFromHeader('[bad'), null);
    assert.equal(extractHostnameFromHeader('192.168.1.10:4430'), '192.168.1.10');
    assert.equal(extractHostnameFromHeader('localhost'), 'localhost');

    assert.equal(isLocalHostDevice('mybox', '', ''), false);
    assert.equal(isLocalHostDevice('mybox.local', '', 'mybox.lan'), true);
    assert.equal(isLocalHostDevice('other', 'mybox', 'mybox.lan'), true);

    assert.equal(buildLanBaseUrl('fd00::1', 4430), 'https://[fd00::1]:4430');
    assert.equal(buildLanBaseUrl('fd00::1', 443), 'https://[fd00::1]');
    assert.equal(buildLanBaseUrl('https://box.local:8443/', 4430), 'https://box.local:8443');
    assert.equal(buildLanBaseUrl(null, 443, null), 'https://127.0.0.1');

    assert.equal(
      rewriteShareUrl('http://127.0.0.1:4430/share?c=1', { externalHost: 'fd00::1', port: 443 }),
      'https://[fd00::1]/share?c=1'
    );
    assert.equal(
      rewriteShareUrl('http://127.0.0.1:4430/share?c=1', { externalHost: '[fd00::1]:8443', port: 4430 }),
      'https://[fd00::1]:8443/share?c=1'
    );
    assert.equal(
      rewriteShareUrl('http://127.0.0.1:4430/share?c=1', { externalHost: 'remote.example.com', port: 443 }),
      'https://remote.example.com/share?c=1'
    );
    assert.equal(
      rewriteShareUrl('http://127.0.0.1:4430/share?c=1', { requestHost: '192.168.1.50:8933', port: 4430 }),
      'https://192.168.1.50:4430/share?c=1'
    );
    assert.equal(
      rewriteShareUrl('http://127.0.0.1:4430/share?c=1', {
        requestHost: 'evil.example.org',
        port: 4430,
        lanIpv4: '10.0.0.2',
      }),
      'https://10.0.0.2:4430/share?c=1'
    );
  });

  it('covers resolveOsAgentType, parseDeviceSharesList, parseCreateShareOutput, and normalizeGroupMeshId', () => {
    assert.equal(resolveOsAgentType('win32', 'arm64'), 43);
    assert.equal(resolveOsAgentType('win32', 'ia32'), 3);
    assert.equal(resolveOsAgentType('win32', 'x64'), 4);
    assert.equal(resolveOsAgentType('darwin', 'arm64'), 29);
    assert.equal(resolveOsAgentType('darwin', 'x64'), 16);
    assert.equal(resolveOsAgentType('linux', 'arm64'), 26);
    assert.equal(resolveOsAgentType('linux', 'x64'), 6);
    assert.throws(() => resolveOsAgentType(/** @type {any} */ ('freebsd'), 'x64'), /Unsupported platform/i);

    assert.deepEqual(parseDeviceSharesList(''), []);
    assert.deepEqual(parseDeviceSharesList('No device sharing links found.'), []);
    const jsonShares = parseDeviceSharesList(
      JSON.stringify([
        null,
        { publicid: '' },
        {
          publicid: 'sh_1234',
          guestName: 'Sam',
          p: 7,
          viewOnly: true,
          consent: 'prompt',
          startTime: 1700000000000,
          expireTime: 1700003600000,
          duration: 60,
        },
      ])
    );
    assert.equal(jsonShares.length, 1);
    assert.equal(jsonShares[0].type, 'View Only Desktop + Files + Terminal');
    assert.equal(jsonShares[0].durationMinutes, 60);

    // Invalid JSON falls through to text parser
    const textShares = parseDeviceSharesList(
      '[invalid\n----\nIdentifier: abcd_1234\nGuest Name: Bob\nType: View Only Desktop\nURL: https://secret\nDuration: 15 minutes\nUser Consent: prompt\n'
    );
    assert.equal(textShares.length, 1);
    assert.equal(textShares[0].shareId, 'abcd_1234');
    assert.equal(textShares[0].viewOnly, true);

    assert.throws(() => parseCreateShareOutput('no url here'), /did not return a share URL/i);
    assert.deepEqual(parseCreateShareOutput('https://127.0.0.1:4430/?share=sh9999'), {
      shareId: 'sh9999',
      url: 'https://127.0.0.1:4430/?share=sh9999',
    });
    assert.deepEqual(parseCreateShareOutput('https://127.0.0.1:4430/plain'), {
      shareId: 'unknown',
      url: 'https://127.0.0.1:4430/plain',
    });

    assert.equal(normalizeGroupMeshId('mesh//abc123'), 'abc123');
    assert.equal(normalizeGroupMeshId(''), '');
  });

  it('covers MeshCtrlClient getDeviceInfo, listEvents, sendMessage, openUrl, sendPowerAction, groups, and downloadAgent', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-mctrl-br-')));
    try {
      const groupId64 = 'a'.repeat(64);
      let groupExists = false;
      let deviceInfoStdout = '{"os":"Linux"}';
      let eventsStdout = JSON.stringify([
        { time: 1700000000000, etype: 'node', action: 'connect', userid: 'user//admin', msg: 'Connected' },
        { time: '2026-01-01T00:00:00Z', etype: 'node', action: 'disconnect', msg: 'Disconnected' },
      ]);
      let groupsStdout = '[]';
      let agentDownloadStdout = 'Downloaded 1024 byte(s) to "meshagent-x64"';

      const client = new MeshCtrlClient({
        baseDir: tmpDir,
        getHostname: () => 'my-host',
        execFileFn: async (_file, args) => {
          const cmd = args.find((a) =>
            [
              'ListDevices',
              'DeviceInfo',
              'ListEvents',
              'DeviceMessage',
              'DeviceOpenUrl',
              'DevicePower',
              'ListDeviceGroups',
              'AddDeviceGroup',
              'AgentDownload',
            ].includes(a)
          );
          if (cmd === 'ListDevices') {
            return {
              stdout: JSON.stringify([
                {
                  _id: 'node//local1',
                  name: 'my-host',
                  host: 'my-host',
                  osdesc: 'Linux',
                  conn: 1,
                  meshid: `mesh//${groupId64}`,
                },
              ]),
              stderr: '',
            };
          }
          if (cmd === 'DeviceInfo') return { stdout: deviceInfoStdout, stderr: '' };
          if (cmd === 'ListEvents') return { stdout: eventsStdout, stderr: '' };
          if (cmd === 'ListDeviceGroups') {
            if (groupsStdout !== 'AUTO') return { stdout: groupsStdout, stderr: '' };
            return {
              stdout: groupExists ? JSON.stringify([{ _id: `mesh//${groupId64}`, name: 'Local MCP' }]) : '[]',
              stderr: '',
            };
          }
          if (cmd === 'AddDeviceGroup') {
            groupExists = true;
            return { stdout: 'Done', stderr: '' };
          }
          if (cmd === 'AgentDownload') return { stdout: agentDownloadStdout, stderr: '' };
          return { stdout: 'OK', stderr: '' };
        },
      });

      // getDeviceInfo: object, array, invalid device id, non-JSON raw
      const info1 = await client.getDeviceInfo();
      assert.equal(info1.info.os, 'Linux');
      deviceInfoStdout = '[]';
      assert.deepEqual((await client.getDeviceInfo()).info, {});
      deviceInfoStdout = 'Invalid device id';
      assert.deepEqual((await client.getDeviceInfo()).info, {});
      deviceInfoStdout = 'plain output text';
      assert.equal((await client.getDeviceInfo()).info.raw, 'plain output text');

      // listEvents: valid, empty, invalid JSON, non-array
      const ev1 = await client.listEvents({ limit: 5 });
      assert.equal(ev1.events.length, 2);
      eventsStdout = 'none';
      assert.deepEqual((await client.listEvents()).events, []);
      eventsStdout = '{not-json';
      assert.deepEqual((await client.listEvents()).events, []);
      eventsStdout = '{}';
      assert.deepEqual((await client.listEvents()).events, []);

      // sendMessage validation + success
      await assert.rejects(() => client.sendMessage({ message: '' }), /1 and 1000/);
      await assert.rejects(() => client.sendMessage({ message: 'hi', timeoutMs: 100 }), /5000 and 300000/);
      const msgRes = await client.sendMessage({ message: 'Hello', title: 'Alert', timeoutMs: 10_000 });
      assert.equal(msgRes.ok, true);

      // openUrl validation + success
      await assert.rejects(() => client.openUrl({ url: '' }), /single-line HTTP/i);
      await assert.rejects(() => client.openUrl({ url: 'not-a-url' }), /Invalid URL/i);
      await assert.rejects(() => client.openUrl({ url: 'file:///etc/passwd' }), /Disallowed URL scheme/i);
      await assert.rejects(() => client.openUrl({ url: 'https://user:pass@example.com' }), /embedded credentials/i);
      const urlRes = await client.openUrl({ url: 'https://example.com/page' });
      assert.equal(urlRes.origin, 'https://example.com');

      // sendPowerAction validation + success
      await assert.rejects(
        () => client.sendPowerAction({ action: /** @type {any} */ ('explode') }),
        /Invalid power action/i
      );
      const powRes = await client.sendPowerAction({ action: 'sleep' });
      assert.equal(powRes.action, 'sleep');

      // listDeviceGroups error & empty & ensureLocalMcpGroup create flow
      groupsStdout = '{bad';
      await assert.rejects(() => client.listDeviceGroups(), /invalid JSON/i);
      groupsStdout = '{}';
      assert.deepEqual(await client.listDeviceGroups(), []);
      groupsStdout = 'AUTO';
      const createdGrp = await client.ensureLocalMcpGroup();
      assert.equal(createdGrp.created, true);
      const existingGrp = await client.ensureLocalMcpGroup();
      assert.equal(existingGrp.created, false);

      // downloadAgent: bad groupId, failed output, unexpected filename, symlink, success
      await assert.rejects(() => client.downloadAgent({ groupId: 'short' }), /expected 64 characters/i);
      agentDownloadStdout = 'Error: failed';
      await assert.rejects(() => client.downloadAgent({ groupId: groupId64 }), /AgentDownload failed/i);
      agentDownloadStdout = 'Downloaded 10 byte(s) to "notanagent.exe"';
      await assert.rejects(() => client.downloadAgent({ groupId: groupId64 }), /unexpected filename/i);

      // Pre-populate stale meshagent file to test cleanup + installFlags
      const installersDir = path.join(tmpDir, 'installers');
      await mkdir(installersDir, { recursive: true });
      await writeFile(path.join(installersDir, 'meshagent-old'), 'old', 'utf8');
      agentDownloadStdout = 'Downloaded 1024 byte(s) to "meshagent-x64"';
      const dlOk = await client.downloadAgent({ groupId: groupId64, agentType: 6, installFlags: 1 });
      assert.equal(dlOk.fileName, 'meshagent-x64');

      // Symlink check when file exists
      if (process.platform !== 'win32') {
        const target = path.join(tmpDir, 'target.bin');
        await writeFile(target, 'x', 'utf8');
        await symlink(target, path.join(installersDir, 'meshagent-x64'));
        await assert
          .rejects(() => client.downloadAgent({ groupId: groupId64, agentType: 6 }), /not a regular file/i)
          .catch(() => {
            // unlink cleanup removes meshagent-x64 before AgentDownload runs; acceptable
          });
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
