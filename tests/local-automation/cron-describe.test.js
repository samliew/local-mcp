// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CRON_PRESETS, describeCronExpression } from '../../src/local-automation/cron-describe.js';

describe('describeCronExpression and CRON_PRESETS', () => {
  it('formats valid 5-field cron expressions into plain English', () => {
    const weekdays = describeCronExpression('0 9 * * 1-5');
    assert.ok(weekdays && /09:00/i.test(weekdays) && /Monday through Friday/i.test(weekdays), `Got: ${weekdays}`);

    const every15 = describeCronExpression('*/15 * * * *');
    assert.ok(every15 && /15 minutes/i.test(every15), `Got: ${every15}`);
  });

  it('returns null for blank or invalid cron expressions', () => {
    assert.equal(describeCronExpression(''), null);
    assert.equal(describeCronExpression(null), null);
    assert.equal(describeCronExpression('not a valid cron'), null);
  });

  it('every preset in CRON_PRESETS parses cleanly', () => {
    assert.ok(CRON_PRESETS.length >= 5);
    for (const preset of CRON_PRESETS) {
      const desc = describeCronExpression(preset.cron);
      assert.ok(desc, `Preset ${preset.label} (${preset.cron}) should produce a human description`);
    }
  });
});
