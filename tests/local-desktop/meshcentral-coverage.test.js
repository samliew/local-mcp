// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isLocalPortOpen,
  killMeshCentralTree,
  MESHCENTRAL_NOT_INSTALLED_MESSAGE,
} from '../../src/local-desktop/meshcentral-manager.js';

describe('meshcentral-manager.js coverage2', () => {
  it('MESHCENTRAL_NOT_INSTALLED_MESSAGE, isLocalPortOpen, and killMeshCentralTree handle edge cases', async () => {
    assert.ok(typeof MESHCENTRAL_NOT_INSTALLED_MESSAGE === 'string' && MESHCENTRAL_NOT_INSTALLED_MESSAGE.length > 0);
    assert.equal(await isLocalPortOpen(1, 50), false);
    assert.doesNotThrow(() => killMeshCentralTree(0));
    assert.doesNotThrow(() => killMeshCentralTree(-1));
  });
});
