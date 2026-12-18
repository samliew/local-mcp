// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { formatDoctorReport } from '../../src/shared/doctor.js';

test('formatDoctorReport formats ok, warn, and fail checks', () => {
  const out = formatDoctorReport({
    ok: false,
    checks: [
      { name: 'Node.js', status: 'pass', detail: 'v22.0.0' },
      { name: 'Tailscale', status: 'warn', detail: 'Stopped' },
      { name: 'Config', status: 'fail', detail: 'Missing' },
    ],
  });
  assert.match(out, /Node\.js/);
  assert.match(out, /Tailscale/);
  assert.match(out, /Config/);
});
