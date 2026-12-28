// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { findMatchingUiNodes, queryOsUiTree, sanitizeUiTree } from '../../src/local-desktop/ui-tree.js';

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
