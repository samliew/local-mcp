// @ts-check
import { createTempDir } from '../helpers/test-utils.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_DEVICE_GROUP_CONSENT,
  DEFAULT_DEVICE_GROUP_DESC,
  DEFAULT_DEVICE_GROUP_NAME,
  buildMeshCentralConfig,
  ensureDefaultDeviceGroup,
  ensureMeshCentralBootstrapped,
  extractLoginTokenKey,
  hasInternalMeshCentralCerts,
  inspectMeshCentralWebCert,
  provisionTailscaleMeshCentralCert,
  resolveDefaultMeshCentralBaseDir,
  resolveMeshCentralPaths,
  syncMeshCentralConfigFile,
} from '../../scripts/setup-meshcentral.mjs';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';
import { parseConfig } from '../../src/shared/config.js';
import {
  DEFAULT_MESHCENTRAL_SETTINGS,
  SettingsStore,
  mergeMeshCentralSettings,
} from '../../src/shared/settings-store.js';
import {
  buildManualAgentCommand,
  buildWindowsElevatedCommand,
  findLocalMeshAgentBinary,
  installLocalMeshAgent,
  uninstallLocalMeshAgent,
} from '../../src/local-desktop/meshagent-installer.js';

describe('MeshCentral Phase 1: settings, bootstrap, and Secret Guard', () => {
  it('applies required MeshCentral defaults and enforces strict validation ranges', async () => {
    assert.deepEqual(DEFAULT_MESHCENTRAL_SETTINGS, {
      enabled: true,
      port: 4430,
      lanOnly: true,
      externalHost: '',
      defaultNodeId: '',
      defaultDurationMinutes: 60,
      interactiveControl: true,
      allowFileSharing: true,
      consentMode: 'notify',
      loginUser: 'admin',
      allowPowerActions: false,
      allowDestructivePower: false,
    });

    const merged = mergeMeshCentralSettings({
      enabled: false,
      port: 4443,
      lanOnly: false,
      externalHost: 'https://desktop.example.test/',
      defaultNodeId: 'node//abc123',
      defaultDurationMinutes: 9999,
      interactiveControl: false,
      allowFileSharing: false,
      consentMode: /** @type {any} */ ('PROMPT'),
      loginUser: 'operator.admin',
    });
    assert.equal(merged.enabled, false);
    assert.equal(merged.port, 4443);
    assert.equal(merged.lanOnly, false);
    assert.equal(merged.externalHost, 'desktop.example.test');
    assert.equal(merged.defaultNodeId, 'node//abc123');
    assert.equal(merged.defaultDurationMinutes, 480);
    assert.equal(merged.interactiveControl, false);
    assert.equal(merged.allowFileSharing, false);
    assert.equal(merged.consentMode, 'prompt');
    assert.equal(merged.loginUser, 'operator.admin');

    // Out-of-range port (<1024 / >65535), consentMode 'none', duration <5, and invalid values are rejected/clamped
    const invalid = mergeMeshCentralSettings({
      port: 443,
      defaultDurationMinutes: 1,
      externalHost: 'bad host\nwith spaces',
      consentMode: /** @type {any} */ ('none'),
      loginUser: 'bad user; rm -rf',
    });
    assert.equal(invalid.port, 4430);
    assert.equal(invalid.defaultDurationMinutes, 5);
    assert.equal(invalid.externalHost, '');
    assert.equal(invalid.consentMode, 'notify');
    assert.equal(invalid.loginUser, 'admin');
    assert.equal(invalid.allowPowerActions, false);
    assert.equal(invalid.allowDestructivePower, false);

    // allowDestructivePower is forced false whenever allowPowerActions is false
    const powerLocked = mergeMeshCentralSettings({ allowDestructivePower: true });
    assert.equal(powerLocked.allowPowerActions, false);
    assert.equal(powerLocked.allowDestructivePower, false);

    const powerEnabled = mergeMeshCentralSettings({ allowPowerActions: true, allowDestructivePower: true });
    assert.equal(powerEnabled.allowPowerActions, true);
    assert.equal(powerEnabled.allowDestructivePower, true);

    const powerDisabled = mergeMeshCentralSettings({ allowPowerActions: false }, powerEnabled);
    assert.equal(powerDisabled.allowPowerActions, false);
    assert.equal(powerDisabled.allowDestructivePower, false);

    const tmpDir = await createTempDir('lmcp-mc-settings-');
    try {
      const configFile = path.join(tmpDir, 'config.json');
      const store = new SettingsStore(configFile);
      await store.update({
        services: {
          desktop: {
            meshcentral: {
              port: 4435,
              defaultDurationMinutes: 45,
              consentMode: 'prompt',
            },
          },
        },
      });
      const reloaded = await new SettingsStore(configFile).load();
      assert.equal(reloaded.services.desktop.meshcentral.port, 4435);
      assert.equal(reloaded.services.desktop.meshcentral.defaultDurationMinutes, 45);
      assert.equal(reloaded.services.desktop.meshcentral.consentMode, 'prompt');
      assert.equal(reloaded.services.desktop.meshcentral.allowFileSharing, true);

      const cfgDefault = parseConfig(['--data-dir', tmpDir], {});
      assert.equal(cfgDefault.meshcentralDir, path.join(path.resolve(tmpDir), 'meshcentral'));
      assert.equal(cfgDefault.services.desktop.meshcentral.port, 4435);

      const customMcDir = path.join(tmpDir, 'custom-mc');
      const cfgCustom = parseConfig(['--data-dir', tmpDir], { LOCAL_MCP_MESHCENTRAL_DIR: customMcDir });
      assert.equal(cfgCustom.meshcentralDir, path.resolve(customMcDir));
      assert.equal(
        resolveDefaultMeshCentralBaseDir({ LOCAL_MCP_MESHCENTRAL_DIR: customMcDir }),
        path.resolve(customMcDir)
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds hardened config.json with SelfUpdate:false and preserves SessionKey & unmanaged keys on merge', async () => {
    const first = buildMeshCentralConfig({ port: 4430, lanOnly: true }, { filesDir: '/tmp/mc/meshcentral-files' });
    const s1 = /** @type {Record<string, unknown>} */ (first.settings);
    const d1 = /** @type {Record<string, Record<string, unknown>>} */ (first.domains);
    assert.equal(s1.Port, 4430);
    assert.equal(s1.RedirPort, 0);
    assert.equal(s1.MpsPort, 0);
    assert.equal(s1.ExactPorts, true);
    assert.equal(s1.AllowLoginToken, true);
    assert.equal(s1.LanOnly, true);
    assert.equal(s1.SelfUpdate, false);
    assert.equal(s1.filespath, '/tmp/mc/meshcentral-files');
    assert.deepEqual(s1.autoBackup, {
      backupPath: path.join('/tmp/mc', 'meshcentral-backups'),
      keepLastDaysBackup: 3,
    });
    assert.match(String(s1.SessionKey), /^[0-9a-f]{128}$/);
    assert.equal(d1[''].newAccounts, false);
    assert.equal(d1[''].allowFraming, false);

    // Preserves explicit autoBackup: false opt-out
    const disabledBackup = buildMeshCentralConfig(
      { port: 4430 },
      { filesDir: '/tmp/mc/meshcentral-files', existingConfig: { settings: { autoBackup: false } } }
    );
    assert.equal(/** @type {Record<string, unknown>} */ (disabledBackup.settings).autoBackup, false);

    const tmpDir = await createTempDir('lmcp-mc-merge-');
    try {
      const paths = resolveMeshCentralPaths(tmpDir);
      const created = await syncMeshCentralConfigFile(paths, { port: 4430, lanOnly: true });
      assert.equal(created.created, true);
      assert.equal(created.updated, false);
      assert.equal(existsSync(paths.backupsDir), true);

      // Add an unmanaged custom key and autoBackup option, then verify sync preserves both SessionKey, custom keys, and redirects backupPath
      const raw = JSON.parse(await readFile(paths.configFile, 'utf8'));
      const originalSessionKey = raw.settings.SessionKey;
      raw.settings.CustomOperatorFlag = 'keep-me';
      raw.settings.autoBackup = { keepLastDaysBackup: 5 };
      await writeFile(paths.configFile, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

      const merged = await syncMeshCentralConfigFile(paths, {
        port: 4444,
        lanOnly: false,
        externalHost: 'host.lan',
      });
      assert.equal(merged.created, false);
      assert.equal(merged.updated, true);

      const saved = JSON.parse(await readFile(paths.configFile, 'utf8'));
      assert.equal(saved.settings.SessionKey, originalSessionKey);
      assert.equal(saved.settings.CustomOperatorFlag, 'keep-me');
      assert.equal(saved.settings.Port, 4444);
      assert.equal(saved.settings.LanOnly, false);
      assert.equal(saved.settings.SelfUpdate, false);
      assert.equal(saved.settings.Cert, 'host.lan');
      assert.deepEqual(saved.settings.autoBackup, {
        keepLastDaysBackup: 5,
        backupPath: paths.backupsDir,
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts hexadecimal login token key from noisy stdout and rejects invalid output', () => {
    const fakeKey = 'ab'.repeat(80);
    const extracted = extractLoginTokenKey(`MeshCentral starting...\n${fakeKey}\n`);
    assert.equal(extracted, fakeKey);
    assert.throws(() => extractLoginTokenKey('no key here'), /valid hexadecimal login token key/);
  });

  it('bootstraps config.json, admin account, and mcp-loginkey.txt idempotently with isolated cwd', async () => {
    const tmpDir = await createTempDir('lmcp-mc-boot-');
    try {
      const fakeKey = 'cd'.repeat(80);
      /** @type {Array<{ file: string, args: string[], cwd?: string }>} */
      const calls = [];
      const paths = resolveMeshCentralPaths(tmpDir);

      const mockExec = async (
        /** @type {string} */ file,
        /** @type {string[]} */ args,
        /** @type {{ cwd?: string }} */ opts
      ) => {
        calls.push({ file, args, cwd: opts.cwd });
        if (args.includes('--createaccount')) {
          await writeFile(paths.dbFile, '{"_id":"user//admin"}\n', 'utf8');
          return { stdout: 'Done.\n', stderr: '' };
        }
        if (args.includes('--adminaccount')) {
          return { stdout: 'Done.\n', stderr: '' };
        }
        if (args.includes('--logintokenkey')) {
          return { stdout: `${fakeKey}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };

      const first = await ensureMeshCentralBootstrapped({
        baseDir: tmpDir,
        execFileFn: mockExec,
      });
      assert.equal(first.createdConfig, true);
      assert.equal(first.updatedConfig, false);
      assert.equal(first.createdAccount, true);
      assert.equal(first.createdLoginKey, true);
      assert.equal(first.skipped, false);
      assert.equal(existsSync(paths.configFile), true);
      assert.equal(existsSync(paths.loginKeyFile), true);
      assert.equal((await readFile(paths.loginKeyFile, 'utf8')).trim(), fakeKey);

      if (process.platform !== 'win32') {
        const st = await stat(paths.loginKeyFile);
        assert.equal(st.mode & 0o777, 0o600);
      }

      assert.equal(calls.length, 3);
      for (const c of calls) {
        assert.equal(c.cwd, paths.baseDir);
        assert.ok(c.args.includes('--datapath'));
        assert.ok(c.args.includes('--filespath'));
      }
      assert.ok(calls[0].args.includes('--createaccount'));
      assert.ok(calls[0].args.includes('--pass'));
      assert.ok(calls[1].args.includes('--adminaccount'));
      assert.ok(calls[2].args.includes('--logintokenkey'));

      // Second run is strictly idempotent and performs zero subprocess calls
      const second = await ensureMeshCentralBootstrapped({
        baseDir: tmpDir,
        execFileFn: mockExec,
      });
      assert.equal(second.createdConfig, false);
      assert.equal(second.updatedConfig, false);
      assert.equal(second.createdAccount, false);
      assert.equal(second.createdLoginKey, false);
      assert.equal(calls.length, 3);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('ensures the default "Local MCP" device group with consent 69 via meshctrl.js', async () => {
    const tmpDir = await createTempDir('lmcp-mc-grp-');
    try {
      let groups = /** @type {Array<{ _id: string, name: string }>} */ ([]);
      /** @type {string[][]} */
      const invocations = [];
      const mockExec = async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
        invocations.push(args);
        if (args.includes('ListDeviceGroups')) {
          return { stdout: JSON.stringify(groups), stderr: '' };
        }
        if (args.includes('AddDeviceGroup')) {
          groups = [{ _id: 'mesh//localmcp', name: DEFAULT_DEVICE_GROUP_NAME }];
          return { stdout: 'Done.\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };

      const created = await ensureDefaultDeviceGroup({ baseDir: tmpDir, execFileFn: mockExec });
      assert.equal(created.created, true);
      assert.equal(created.groupName, DEFAULT_DEVICE_GROUP_NAME);
      assert.equal(created.meshId, 'mesh//localmcp');
      assert.equal(invocations.length, 3);
      assert.ok(invocations[1].includes('AddDeviceGroup'));
      assert.ok(invocations[1].includes(DEFAULT_DEVICE_GROUP_DESC));
      assert.ok(invocations[1].includes(String(DEFAULT_DEVICE_GROUP_CONSENT)));

      const existing = await ensureDefaultDeviceGroup({ baseDir: tmpDir, execFileFn: mockExec });
      assert.equal(existing.created, false);
      assert.equal(existing.meshId, 'mesh//localmcp');
      assert.equal(invocations.length, 4);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks MeshCentral runtime directories and mcp-loginkey.txt in Secret Guard', () => {
    assert.equal(checkSecretGuard('mcp-loginkey.txt').blocked, true);
    assert.equal(checkSecretGuard('nested/mcp-loginkey.txt').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-data/config.json').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-data/meshcentral.db').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-files/shared/secret.bin').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-backups/meshcentral-autobackup-2026-12-15.zip').blocked, true);
    assert.equal(checkSecretGuard('scripts/setup-meshcentral.mjs').blocked, false);
  });

  it('provisions trusted Tailscale TLS certs atomically with KeepCerts:true once internal certs exist', async () => {
    /**
     * Minimal ASN.1 DER helpers for generating offline X.509v3 test certificates
     * with native `node:crypto` (no `node-forge` dependency required).
     */
    const derLen = (/** @type {number} */ len) => {
      if (len < 0x80) return Buffer.from([len]);
      const bytes = [];
      let n = len;
      while (n > 0) {
        bytes.unshift(n & 0xff);
        n >>= 8;
      }
      return Buffer.from([0x80 | bytes.length, ...bytes]);
    };
    const derTag = (/** @type {number} */ tag, /** @type {Buffer} */ body) =>
      Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
    const derSeq = (/** @type {Buffer[]} */ items) => derTag(0x30, Buffer.concat(items));
    const derSet = (/** @type {Buffer[]} */ items) => derTag(0x31, Buffer.concat(items));
    const derInt = (/** @type {Buffer} */ bytes) => derTag(0x02, bytes);
    const derOid = (/** @type {number[]} */ bytes) => derTag(0x06, Buffer.from(bytes));
    const derUtf8 = (/** @type {string} */ s) => derTag(0x0c, Buffer.from(s, 'utf8'));
    const derBitStr = (/** @type {Buffer} */ b) => derTag(0x03, Buffer.concat([Buffer.from([0x00]), b]));
    const derOctet = (/** @type {Buffer} */ b) => derTag(0x04, b);
    const derTime = (/** @type {Date} */ d) => {
      const iso = d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
      return derTag(0x17, Buffer.from(iso, 'ascii'));
    };
    const rdn = (/** @type {number[]} */ oid, /** @type {string} */ val) =>
      derSet([derSeq([derOid(oid), derUtf8(val)])]);
    const sha256RsaAlg = derSeq([
      derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
      Buffer.from([0x05, 0x00]),
    ]);

    /**
     * Generates a synthetic X.509 cert + private key pair offline via native `node:crypto`.
     *
     * @param {{ cn: string, issuerOrg: string, issuerCn: string, daysValid: number }} opts
     * @returns {{ certPem: string, keyPem: string }}
     */
    const makeTestCert = ({ cn, issuerOrg, issuerCn, daysValid }) => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
      const spki = /** @type {Buffer} */ (publicKey.export({ type: 'spki', format: 'der' }));
      const keyPem = /** @type {string} */ (privateKey.export({ type: 'pkcs8', format: 'pem' }));
      const notBefore = new Date(Date.now() - 60_000);
      const notAfter = new Date(Date.now() + daysValid * 86_400_000);
      const issuer = derSeq([rdn([0x55, 0x04, 0x0a], issuerOrg), rdn([0x55, 0x04, 0x03], issuerCn)]);
      const subject = derSeq([rdn([0x55, 0x04, 0x03], cn)]);
      const sanExt = derSeq([derOid([0x55, 0x1d, 0x11]), derOctet(derSeq([derTag(0x82, Buffer.from(cn, 'ascii'))]))]);
      const tbs = derSeq([
        derTag(0xa0, derInt(Buffer.from([0x02]))),
        derInt(Buffer.from([0x01])),
        sha256RsaAlg,
        issuer,
        derSeq([derTime(notBefore), derTime(notAfter)]),
        subject,
        spki,
        derTag(0xa3, derSeq([sanExt])),
      ]);
      const sig = crypto.sign('sha256', tbs, privateKey);
      const certDer = derSeq([tbs, sha256RsaAlg, derBitStr(sig)]);
      const b64 =
        certDer
          .toString('base64')
          .match(/.{1,64}/g)
          ?.join('\n') ?? '';
      return {
        certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
        keyPem,
      };
    };

    const tmpDir = await createTempDir('lmcp-mc-tscert-');
    try {
      const paths = resolveMeshCentralPaths(tmpDir);
      await mkdir(paths.dataDir, { recursive: true });
      await syncMeshCentralConfigFile(paths, { port: 4430 });

      // 1. Fresh dir without MeshCentral's 4 internal RSA cert pairs defers cleanly
      assert.equal(hasInternalMeshCentralCerts(paths), false);
      const deferred = await provisionTailscaleMeshCentralCert({
        paths,
        execFileFn: async () => {
          throw new Error('should not be called before internal certs exist');
        },
      });
      assert.equal(deferred.provisioned, false);
      assert.equal(deferred.skipped, true);
      assert.equal(deferred.reason, 'internal_certs_missing');

      // Seed the 4 internal RSA cert pairs
      for (const name of [
        'root-cert-public.crt',
        'root-cert-private.key',
        'mpsserver-cert-public.crt',
        'mpsserver-cert-private.key',
        'agentserver-cert-public.crt',
        'agentserver-cert-private.key',
        'codesign-cert-public.crt',
        'codesign-cert-private.key',
      ]) {
        await writeFile(path.join(paths.dataDir, name), 'stub\n', 'utf8');
      }
      assert.equal(hasInternalMeshCentralCerts(paths), true);

      // 2. Tailscale unavailable -> graceful skip
      const unavailable = await provisionTailscaleMeshCentralCert({
        paths,
        execFileFn: async () => {
          throw new Error('ENOENT tailscale');
        },
      });
      assert.equal(unavailable.provisioned, false);
      assert.equal(unavailable.skipped, true);
      assert.equal(unavailable.reason, 'tailscale_unavailable');

      // 3. Successful Tailscale cert provisioning writes cert+key atomically and enables KeepCerts:true
      const { certPem, keyPem } = makeTestCert({
        cn: 'sam-pc.tail.ts.net',
        issuerOrg: "Let's Encrypt",
        issuerCn: 'YE2',
        daysValid: 80,
      });
      /** @type {string[][]} */
      const tsCalls = [];
      const mockTailscaleExec = async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
        tsCalls.push(args);
        if (args[0] === 'status') {
          return { stdout: JSON.stringify({ Self: { DNSName: 'sam-pc.tail.ts.net.' } }), stderr: '' };
        }
        if (args[0] === 'cert') {
          const cf = args[args.indexOf('--cert-file') + 1];
          const kf = args[args.indexOf('--key-file') + 1];
          await writeFile(cf, certPem, 'utf8');
          await writeFile(kf, keyPem, 'utf8');
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };

      const res1 = await provisionTailscaleMeshCentralCert({
        paths,
        execFileFn: mockTailscaleExec,
      });
      assert.equal(res1.provisioned, true);
      assert.equal(res1.updated, true);
      assert.equal(res1.dnsName, 'sam-pc.tail.ts.net');
      assert.equal(res1.reason, 'provisioned');
      assert.equal(res1.certInfo?.isTailscale, true);
      assert.equal(res1.certInfo?.trusted, true);
      assert.equal(res1.certInfo?.commonName, 'sam-pc.tail.ts.net');
      assert.match(String(res1.certInfo?.issuer), /Let's Encrypt/);

      const savedCfg = JSON.parse(await readFile(paths.configFile, 'utf8'));
      assert.equal(savedCfg.settings.KeepCerts, true);
      if (process.platform !== 'win32') {
        const keyStat = await stat(paths.webKeyFile);
        assert.equal(keyStat.mode & 0o777, 0o600);
      }

      // 4. Subsequent call skips `tailscale cert` while cert still has >30 days remaining
      const callsBefore = tsCalls.length;
      const res2 = await provisionTailscaleMeshCentralCert({
        paths,
        execFileFn: mockTailscaleExec,
      });
      assert.equal(res2.provisioned, true);
      assert.equal(res2.updated, false);
      assert.equal(res2.reason, 'already_valid');
      assert.equal(tsCalls.length, callsBefore + 1); // Only `status --json`, no `cert` call

      // 5. ensureMeshCentralBootstrapped also invokes Tailscale cert provisioning when internal certs exist
      await writeFile(paths.dbFile, '{"_id":"user//admin"}\n', 'utf8');
      await writeFile(paths.loginKeyFile, `${'ef'.repeat(80)}\n`, 'utf8');
      const bootRes = await ensureMeshCentralBootstrapped({
        baseDir: tmpDir,
        execFileFn: async () => ({ stdout: '', stderr: '' }),
        tailscaleExecFileFn: mockTailscaleExec,
      });
      assert.equal(bootRes.tailscaleCert?.provisioned, true);
      assert.equal(bootRes.tailscaleCert?.dnsName, 'sam-pc.tail.ts.net');

      // 6. inspectMeshCentralWebCert identifies self-signed MeshCentralRoot certs as untrusted
      const selfSigned = makeTestCert({
        cn: 'un-configured',
        issuerOrg: 'unknown',
        issuerCn: 'MeshCentralRoot-c09660',
        daysValid: 365,
      });
      await writeFile(paths.webCertFile, selfSigned.certPem, 'utf8');
      const selfInfo = inspectMeshCentralWebCert(paths);
      assert.equal(selfInfo.exists, true);
      assert.equal(selfInfo.trusted, false);
      assert.equal(selfInfo.isTailscale, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// Merged from tests/local-desktop/meshagent-installer-branches.test.js
{
  /**
   * @param {{
   *   enabled?: boolean,
   *   installed?: boolean,
   *   state?: string,
   *   postCertState?: string,
   *   hasProvisionMethod?: boolean,
   *   provisionResult?: any,
   *   provisionThrows?: boolean,
   *   restartThrows?: boolean,
   * }} [opts]
   */
  function makeManager(opts = {}) {
    let state = opts.state ?? 'running';
    let restarted = false;
    /** @type {any} */
    let lastLocalNodeInfo = null;
    const mgr = {
      getPaths: () => ({
        installersDir: '/tmp/mc/installers',
        loginKeyFile: '/tmp/mc/key.hex',
      }),
      getSettings: () => ({ enabled: opts.enabled ?? true }),
      getSnapshot: () => ({
        enabled: opts.enabled ?? true,
        installed: opts.installed ?? true,
        state,
      }),
      setLocalNodeInfo: (/** @type {any} */ info) => {
        lastLocalNodeInfo = info;
      },
      restart: async () => {
        restarted = true;
        if (opts.restartThrows) throw new Error('restart failed');
        if (opts.postCertState) state = opts.postCertState;
      },
      ...(opts.hasProvisionMethod
        ? {
            provisionTailscaleCert: async () => {
              if (opts.provisionThrows) throw new Error('cert failed');
              return opts.provisionResult ?? { provisioned: true, updated: true, dnsName: 'box.ts.net', reason: 'ok' };
            },
          }
        : {}),
      _getMeta: () => ({ restarted, lastLocalNodeInfo }),
    };
    return mgr;
  }

  /**
   * @param {{
   *   devicesSeq?: Array<Array<{ nodeId: string, isLocalHost: boolean, online: boolean }> | Error>,
   *   downloadThrows?: boolean,
   *   downloadPath?: string,
   * }} [opts]
   */
  function makeClient(opts = {}) {
    let calls = 0;
    const seq = opts.devicesSeq ?? [[{ nodeId: 'node//1', isLocalHost: true, online: true }]];
    return {
      ensureLocalMcpGroup: async () => ({ groupId: 'mesh//1', name: 'Local MCP' }),
      downloadAgent: async () => {
        if (opts.downloadThrows) throw new Error('download failed with /tmp/mc/key.hex');
        return { filePath: opts.downloadPath ?? 'C:\\mc\\meshagent64.exe' };
      },
      listDevices: async () => {
        const idx = Math.min(calls, seq.length - 1);
        calls += 1;
        const item = seq[idx];
        if (item instanceof Error) throw item;
        return item;
      },
    };
  }

  describe('meshagent-installer branch coverage', () => {
    it('covers buildWindowsElevatedCommand and buildManualAgentCommand validation and platforms', () => {
      assert.throws(() => buildWindowsElevatedCommand('', '-fullinstall'), /Invalid MeshAgent binary path/);
      assert.throws(() => buildWindowsElevatedCommand('C:\\bad\npath.exe', '-fullinstall'), /Invalid MeshAgent/);
      assert.throws(
        () => buildWindowsElevatedCommand('C:\\agent.exe', /** @type {any} */ ('-badflag')),
        /Unsupported MeshAgent installer flag/
      );

      const escaped = buildWindowsElevatedCommand("C:\\O'Brien\\agent.exe", '-fulluninstall');
      assert.match(escaped, /O''Brien/);
      assert.match(escaped, /-fulluninstall/);

      const winInstall = buildManualAgentCommand({
        action: 'install',
        installersDir: 'C:\\mc\\installers',
        platform: 'win32',
      });
      assert.match(winInstall, /Start-Process/);
      assert.match(winInstall, /meshagent64-LocalMCP\.exe/);

      const winUninstall = buildManualAgentCommand({
        action: 'uninstall',
        installersDir: 'C:\\mc\\installers',
        platform: 'win32',
      });
      assert.match(winUninstall, /Program Files\\Mesh Agent\\MeshAgent\.exe/);

      const linuxInstall = buildManualAgentCommand({
        action: 'install',
        filePath: "/opt/it's/meshagent",
        installersDir: '/opt/mc',
        platform: 'linux',
      });
      assert.match(linuxInstall, /chmod \+x/);
      assert.match(linuxInstall, /sudo/);

      assert.throws(
        () =>
          buildManualAgentCommand({
            action: 'install',
            filePath: '/opt/bad\nbin',
            installersDir: '/opt/mc',
            platform: 'linux',
          }),
        /Invalid MeshAgent binary path/
      );
    });

    it('covers findLocalMeshAgentBinary across win32, linux, symlink/stat errors, and readdir errors', async () => {
      // Windows default install path hit
      const winDefault = await findLocalMeshAgentBinary({
        installersDir: 'C:\\mc',
        platform: 'win32',
        existsSyncFn: (p) => p.includes('Program Files'),
      });
      assert.match(String(winDefault), /MeshAgent\.exe$/);

      // Symlink skipped, stat throws skipped, regular file matched
      const linuxFound = await findLocalMeshAgentBinary({
        installersDir: '/opt/installers',
        platform: 'linux',
        existsSyncFn: () => true,
        readdirFn: async () => ['readme.txt', 'meshagent-link', 'meshagent-err', 'meshagent-good'],
        lstatFn: async (p) => {
          if (p.endsWith('meshagent-link')) {
            return { isSymbolicLink: () => true, isFile: () => false };
          }
          if (p.endsWith('meshagent-err')) {
            throw new Error('EACCES');
          }
          return { isSymbolicLink: () => false, isFile: () => true };
        },
        realpathFn: async (p) => p,
      });
      assert.match(String(linuxFound), /meshagent-good$/);

      // Directory read failure returns null
      const errRes = await findLocalMeshAgentBinary({
        installersDir: '/opt/installers',
        platform: 'linux',
        existsSyncFn: () => true,
        readdirFn: async () => {
          throw new Error('ENOENT');
        },
      });
      assert.equal(errRes, null);
    });

    it('covers installLocalMeshAgent loopback, prerequisites, TLS cert reload, non-win32, win32 polling, and failures', async () => {
      // Non-loopback
      const nonLoop = await installLocalMeshAgent({
        manager: null,
        client: null,
        isLoopback: false,
        platform: 'linux',
      });
      assert.equal(nonLoop.statusCode, 403);
      assert.equal(nonLoop.reason, 'loopback_required');

      // Missing manager/client
      const noMgr = await installLocalMeshAgent({
        manager: null,
        client: null,
        isLoopback: true,
        platform: 'win32',
      });
      assert.equal(noMgr.statusCode, 409);
      assert.equal(noMgr.reason, 'prerequisites_missing');

      // Disabled / not installed / stopped
      const disabled = await installLocalMeshAgent({
        manager: /** @type {any} */ (makeManager({ enabled: false })),
        client: /** @type {any} */ (makeClient()),
        isLoopback: true,
        platform: 'win32',
      });
      assert.equal(disabled.statusCode, 409);

      const notInstalled = await installLocalMeshAgent({
        manager: /** @type {any} */ (makeManager({ enabled: true, installed: false, state: 'not_installed' })),
        client: /** @type {any} */ (makeClient()),
        isLoopback: true,
        platform: 'win32',
      });
      assert.equal(notInstalled.statusCode, 409);

      const stopped = await installLocalMeshAgent({
        manager: /** @type {any} */ (makeManager({ enabled: true, state: 'stopped' })),
        client: /** @type {any} */ (makeClient()),
        isLoopback: true,
        platform: 'win32',
      });
      assert.equal(stopped.statusCode, 409);

      // TLS cert reload causes non-running post-cert state -> 500
      const postCertFail = await installLocalMeshAgent({
        manager: /** @type {any} */ (makeManager({ postCertState: 'stopped' })),
        client: /** @type {any} */ (makeClient()),
        isLoopback: true,
        platform: 'win32',
        provisionTailscaleCertFn: /** @type {any} */ (
          async () => ({
            provisioned: true,
            updated: true,
            dnsName: 'host.ts.net',
            reason: 'updated',
            certPath: null,
            keyPath: null,
          })
        ),
        execFileFn: async () => ({ stdout: '', stderr: '' }),
      });
      assert.equal(postCertFail.statusCode, 500);
      assert.match(String(postCertFail.error), /did not return to running state/);

      // Non-win32 returns manual_elevation_required when sudo -n requires password and session is non-interactive
      const prevDisplay = process.env.DISPLAY;
      const prevWayland = process.env.WAYLAND_DISPLAY;
      delete process.env.DISPLAY;
      delete process.env.WAYLAND_DISPLAY;
      let linuxRes;
      try {
        linuxRes = await installLocalMeshAgent({
          manager: /** @type {any} */ (makeManager()),
          client: /** @type {any} */ (makeClient({ downloadPath: '/tmp/mc/meshagent' })),
          isLoopback: true,
          platform: 'linux',
          provisionTailscaleCertFn: async () => {
            throw new Error('best-effort cert failure');
          },
          execFileFn: async (file) => {
            if (file === 'sudo') {
              const err = new Error('sudo: a password is required');
              throw Object.assign(err, { code: 1, stderr: 'sudo: a password is required' });
            }
            return { stdout: '', stderr: '' };
          },
          runElevatedFn: undefined,
        });
      } finally {
        if (prevDisplay !== undefined) process.env.DISPLAY = prevDisplay;
        if (prevWayland !== undefined) process.env.WAYLAND_DISPLAY = prevWayland;
      }
      assert.equal(linuxRes.statusCode, 409);
      assert.equal(linuxRes.reason, 'manual_elevation_required');

      // Win32 happy path with transient poll error + delayed online
      const mgr = makeManager();
      /** @type {(file: string, args: string[]) => Promise<{ stdout: string, stderr: string }>} */
      const winRunAsExec = async (_file, args) => {
        const idx = args.indexOf('-EncodedCommand');
        if (idx !== -1 && typeof args[idx + 1] === 'string') {
          const decoded = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };
      const winOk = await installLocalMeshAgent({
        manager: /** @type {any} */ (mgr),
        client: /** @type {any} */ (
          makeClient({
            devicesSeq: [
              new Error('transient'),
              [{ nodeId: 'node//1', isLocalHost: true, online: false }],
              [{ nodeId: 'node//1', isLocalHost: true, online: true }],
            ],
          })
        ),
        isLoopback: true,
        platform: 'win32',
        execFileFn: winRunAsExec,
        pollAttempts: 3,
        pollIntervalMs: 1,
      });
      assert.equal(winOk.ok, true);
      assert.equal(winOk.agentOnline, true);
      assert.equal(mgr._getMeta().lastLocalNodeInfo.localNodeId, 'node//1');
    });

    it('covers uninstallLocalMeshAgent fallback download, missing binary, non-win32, still-online, and exec failure', async () => {
      // Non-loopback
      const nonLoop = await uninstallLocalMeshAgent({
        manager: null,
        client: null,
        isLoopback: false,
        platform: 'win32',
      });
      assert.equal(nonLoop.statusCode, 403);

      // Binary missing & fallback download fails -> 409
      const missing = await uninstallLocalMeshAgent({
        manager: /** @type {any} */ (makeManager()),
        client: /** @type {any} */ (makeClient({ downloadThrows: true })),
        isLoopback: true,
        platform: 'win32',
        existsSyncFn: () => false,
      });
      assert.equal(missing.statusCode, 409);
      assert.equal(missing.reason, 'prerequisites_missing');

      // Binary downloaded via fallback on linux -> manual_elevation_required when sudo -n requires password
      const prevDisplay = process.env.DISPLAY;
      const prevWayland = process.env.WAYLAND_DISPLAY;
      delete process.env.DISPLAY;
      delete process.env.WAYLAND_DISPLAY;
      let linuxManual;
      try {
        linuxManual = await uninstallLocalMeshAgent({
          manager: /** @type {any} */ (makeManager()),
          client: /** @type {any} */ (makeClient({ downloadPath: '/tmp/mc/meshagent' })),
          isLoopback: true,
          platform: 'linux',
          existsSyncFn: () => false,
          execFileFn: async (file) => {
            if (file === 'sudo') {
              throw Object.assign(new Error('sudo: a password is required'), {
                code: 1,
                stderr: 'sudo: a password is required',
              });
            }
            return { stdout: '', stderr: '' };
          },
        });
      } finally {
        if (prevDisplay !== undefined) process.env.DISPLAY = prevDisplay;
        if (prevWayland !== undefined) process.env.WAYLAND_DISPLAY = prevWayland;
      }
      assert.equal(linuxManual.statusCode, 409);
      assert.equal(linuxManual.reason, 'manual_elevation_required');

      /** @type {(file: string, args: string[]) => Promise<{ stdout: string, stderr: string }>} */
      const winUninstallExec = async (_file, args) => {
        const idx = args.indexOf('-EncodedCommand');
        if (idx !== -1 && typeof args[idx + 1] === 'string') {
          const decoded = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };

      // Win32 uninstall but agent remains online -> 500
      const stillOnline = await uninstallLocalMeshAgent({
        manager: /** @type {any} */ (makeManager()),
        client: /** @type {any} */ (
          makeClient({ devicesSeq: [[{ nodeId: 'node//1', isLocalHost: true, online: true }]] })
        ),
        isLoopback: true,
        platform: 'win32',
        existsSyncFn: (p) => p.includes('Program Files'),
        execFileFn: winUninstallExec,
        pollAttempts: 1,
        pollIntervalMs: 0,
      });
      assert.equal(stillOnline.ok, false);
      assert.equal(stillOnline.statusCode, 500);
      assert.equal(stillOnline.uninstalled, false);

      // Win32 uninstall when manager stopped (skips polling) -> 200
      const stoppedOk = await uninstallLocalMeshAgent({
        manager: /** @type {any} */ (makeManager({ state: 'stopped' })),
        client: null,
        isLoopback: true,
        platform: 'win32',
        existsSyncFn: (p) => p.includes('Program Files'),
        execFileFn: winUninstallExec,
      });
      assert.equal(stoppedOk.ok, true);
      assert.equal(stoppedOk.uninstalled, true);

      // Win32 exec failure -> 500 uninstall_failed
      const execFail = await uninstallLocalMeshAgent({
        manager: /** @type {any} */ (makeManager()),
        client: null,
        isLoopback: true,
        platform: 'win32',
        existsSyncFn: (p) => p.includes('Program Files'),
        execFileFn: async (_file, args) => {
          const idx = args.indexOf('-EncodedCommand');
          if (idx !== -1 && typeof args[idx + 1] === 'string') {
            const decoded = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
            if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
            if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
          }
          throw new Error('Unexpected elevation failure');
        },
      });
      assert.equal(execFail.ok, false);
      assert.equal(execFail.statusCode, 500);
      assert.equal(execFail.reason, 'uninstall_failed');
    });
  });
}
