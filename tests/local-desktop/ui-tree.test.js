// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  actOnUiElement,
  ELEMENT_REF_TTL_MS,
  findMatchingUiNodes,
  invalidateUiTreeCache,
  queryOsUiTree,
  resolveUiElementRef,
  sanitizeUiTree,
} from '../../src/local-desktop/ui-tree.js';

test('Phase 10: sanitizeUiTree masks password/secure fields and enforces depth/node caps', () => {
  const raw = [
    {
      role: 'Window',
      name: 'Sign In',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      children: [
        {
          role: 'AXSecureTextField',
          name: 'Password',
          value: 'hunter2',
          bounds: { x: 100, y: 200, width: 200, height: 30 },
        },
        {
          role: 'Edit',
          name: 'PIN',
          isPassword: true,
          value: '9999',
          bounds: { x: 100, y: 250, width: 200, height: 30 },
        },
        {
          role: 'Button',
          name: 'Continue',
          bounds: { x: 100, y: 300, width: 120, height: 40 },
        },
      ],
    },
  ];

  const clean = sanitizeUiTree(raw, { maxDepth: 4, maxNodes: 50 });
  assert.equal(clean.nodeCount, 4);
  assert.equal(clean.truncated, false);
  const children = clean.nodes[0].children ?? [];
  assert.equal(children[0].value, '[REDACTED]');
  assert.equal(children[1].value, '[REDACTED]');
  assert.equal(children[2].name, 'Continue');

  // Node cap truncation
  const capped = sanitizeUiTree(raw, { maxDepth: 4, maxNodes: 2 });
  assert.equal(capped.nodeCount, 2);
  assert.equal(capped.truncated, true);
});

test('Phase 10: queryOsUiTree handles mocked Win32, macOS & headless Linux gracefully', async () => {
  const winRes = await queryOsUiTree({
    platform: 'win32',
    execFn: async () => ({
      stdout: JSON.stringify([
        { role: 'ControlType.Button', name: 'Save', bounds: { x: 10, y: 20, width: 80, height: 30 } },
      ]),
    }),
  });
  assert.equal(winRes.supported, true);
  assert.equal(winRes.backend, 'win32-uia');
  assert.equal(winRes.nodes[0].name, 'Save');

  const macRes = await queryOsUiTree({
    platform: 'darwin',
    execFn: async () => ({
      stdout: JSON.stringify([{ role: 'AXWindow', name: 'Terminal' }]),
    }),
  });
  assert.equal(macRes.supported, true);
  assert.equal(macRes.backend, 'darwin-ax');

  const linuxHeadless = await queryOsUiTree({
    platform: 'linux',
    execFn: async () => ({
      stdout: JSON.stringify({ supported: false, reason: 'AT-SPI unavailable: no DISPLAY' }),
    }),
  });
  assert.equal(linuxHeadless.supported, false);
  assert.match(String(linuxHeadless.reason), /AT-SPI unavailable/);
});

test('Phase 10: findMatchingUiNodes resolves exact/contains centres and detects multi-match ambiguity', () => {
  const tree = [
    {
      role: 'Window',
      name: 'Dialog',
      children: [
        { role: 'Button', name: 'Submit Order', bounds: { x: 100, y: 100, width: 100, height: 40 } },
        { role: 'Button', name: 'Submit Feedback', bounds: { x: 300, y: 100, width: 100, height: 40 } },
      ],
    },
  ];
  const multi = findMatchingUiNodes(tree, 'Submit', 'contains');
  assert.equal(multi.length, 2);

  const exact = findMatchingUiNodes(tree, 'Submit Order', 'exact');
  assert.equal(exact.length, 1);
  assert.equal(exact[0].x, 150);
  assert.equal(exact[0].y, 120);
});

test('P0 #5: queryOsUiTree caches results for 1000 ms and invalidateUiTreeCache() clears it', async () => {
  invalidateUiTreeCache();
  let calls = 0;
  const execFn = async () => {
    calls += 1;
    return {
      stdout: JSON.stringify([{ role: 'Button', name: `Btn-${calls}`, bounds: { x: 0, y: 0, width: 50, height: 20 } }]),
    };
  };
  const first = await queryOsUiTree({ platform: 'win32', execFn, useCache: true });
  const second = await queryOsUiTree({ platform: 'win32', execFn, useCache: true });
  assert.equal(calls, 1, 'second call within TTL should hit cache');
  assert.equal(first.nodes[0].name, 'Btn-1');
  assert.equal(second.nodes[0].name, 'Btn-1');

  invalidateUiTreeCache();
  const third = await queryOsUiTree({ platform: 'win32', execFn, useCache: true });
  assert.equal(calls, 2, 'call after invalidateUiTreeCache() should re-query');
  assert.equal(third.nodes[0].name, 'Btn-2');
});

test('Phase 2: sanitizeUiTree assigns ephemeral element_id refs, enforces TTL/invalidation, and guards passwords', async () => {
  invalidateUiTreeCache();
  const baseNow = 1_000_000;
  const clean = sanitizeUiTree(
    [
      {
        role: 'Window',
        name: 'Auth',
        children: [
          {
            role: 'Button',
            name: 'Submit',
            automationId: 'btnSubmit',
            bounds: { x: 10, y: 20, width: 80, height: 30 },
          },
          {
            role: 'Edit',
            name: 'Secret',
            isPassword: true,
            value: 'pw123',
            bounds: { x: 10, y: 60, width: 120, height: 24 },
          },
        ],
      },
    ],
    { now: baseNow, backend: 'win32-uia' }
  );

  assert.ok(clean.snapshot_id.startsWith('snap_'));
  const btn = clean.nodes[0].children?.[0];
  const pw = clean.nodes[0].children?.[1];
  assert.ok(btn?.element_id);
  assert.ok(pw?.element_id);
  assert.equal(pw?.value, '[REDACTED]');

  const resolved = resolveUiElementRef(clean.snapshot_id, String(btn?.element_id), { now: baseNow + 1_000 });
  assert.equal(resolved.ref.name, 'Submit');
  assert.equal(resolved.ref.automationId, 'btnSubmit');

  // Expired ref fails closed with STALE_ELEMENT_REF
  assert.throws(
    () => resolveUiElementRef(clean.snapshot_id, String(btn?.element_id), { now: baseNow + ELEMENT_REF_TTL_MS + 1 }),
    /STALE_ELEMENT_REF/
  );

  // Re-create snapshot and verify password refusal without allowPasswordAction
  const clean2 = sanitizeUiTree([{ role: 'Edit', name: 'Secret', isPassword: true, value: 'pw123' }], {
    now: baseNow,
    backend: 'win32-uia',
  });
  await assert.rejects(
    () =>
      actOnUiElement({
        snapshotId: clean2.snapshot_id,
        elementId: String(clean2.nodes[0].element_id),
        action: 'set_value',
        value: 'new-secret',
        platform: 'win32',
        now: baseNow + 100,
        execFn: async () => ({ stdout: '{"ok":true}' }),
      }),
    /PASSWORD_ELEMENT_BLOCKED/
  );

  // Invalidation clears snapshot refs
  invalidateUiTreeCache();
  assert.throws(
    () => resolveUiElementRef(clean2.snapshot_id, String(clean2.nodes[0].element_id), { now: baseNow + 100 }),
    /STALE_ELEMENT_REF/
  );
});

test('Phase 2: actOnUiElement dispatches safely across win32, darwin, and linux without shell interpolation', async () => {
  const baseNow = 2_000_000;
  const payload = 'hello $(whoami); rm -rf /';

  // Win32
  const winSnap = sanitizeUiTree([{ role: 'Edit', name: 'Search', automationId: 'searchBox' }], { now: baseNow });
  /** @type {any[]} */
  const winCalls = [];
  const winRes = await actOnUiElement({
    snapshotId: winSnap.snapshot_id,
    elementId: String(winSnap.nodes[0].element_id),
    action: 'set_value',
    value: payload,
    platform: 'win32',
    now: baseNow + 10,
    execFn: async (file, args, opts) => {
      winCalls.push({ file, args, opts });
      return { stdout: '{"ok":true}' };
    },
  });
  assert.equal(winRes.ok, true);
  assert.equal(winRes.backend, 'win32-uia');
  assert.equal(winRes.valueLength, payload.length);
  assert.equal(winCalls[0].file, 'powershell.exe');
  assert.equal(winCalls[0].opts.shell, false);
  assert.equal(winCalls[0].opts.env.LMCP_ACT_VALUE, payload);

  // Darwin
  const macSnap = sanitizeUiTree([{ role: 'AXButton', name: 'Save' }], { now: baseNow });
  /** @type {any[]} */
  const macCalls = [];
  const macRes = await actOnUiElement({
    snapshotId: macSnap.snapshot_id,
    elementId: String(macSnap.nodes[0].element_id),
    action: 'invoke',
    platform: 'darwin',
    now: baseNow + 10,
    execFn: async (file, args, opts) => {
      macCalls.push({ file, args, opts });
      return { stdout: '{"ok":true}' };
    },
  });
  assert.equal(macRes.ok, true);
  assert.equal(macRes.backend, 'darwin-ax');
  assert.equal(macCalls[0].file, 'osascript');
  assert.equal(macCalls[0].args[4], 'invoke');
  assert.equal(macCalls[0].args[5], 'Save');

  // Linux
  const linSnap = sanitizeUiTree([{ role: 'push button', name: 'Apply' }], { now: baseNow });
  /** @type {any[]} */
  const linCalls = [];
  const linRes = await actOnUiElement({
    snapshotId: linSnap.snapshot_id,
    elementId: String(linSnap.nodes[0].element_id),
    action: 'focus',
    platform: 'linux',
    now: baseNow + 10,
    execFn: async (file, args, opts) => {
      linCalls.push({ file, args, opts });
      return { stdout: '{"ok":true}' };
    },
  });
  assert.equal(linRes.ok, true);
  assert.equal(linRes.backend, 'linux-atspi');
  assert.equal(linCalls[0].file, 'python3');
  assert.equal(JSON.parse(linCalls[0].opts.env.LMCP_ACT_PAYLOAD).action, 'focus');
});
