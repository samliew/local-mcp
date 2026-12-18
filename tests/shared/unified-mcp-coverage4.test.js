// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { UnifiedMcpGateway } from '../../src/shared/unified-mcp.js';

test('UnifiedMcpGateway getStatus returns shared id and stops cleanly', async () => {
  const registry = new ServiceRegistry();
  const unified = new UnifiedMcpGateway({ registry });
  assert.equal(unified.getStatus().id, 'shared');
  await unified.stop();
});
