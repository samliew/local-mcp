// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildHumanScrollEvalScript,
  CAREFUL_HUMAN_CONFIG,
  DEFAULT_HUMAN_CONFIG,
  defaultScrollNotchPx,
  gapFactor,
  getNearbyKey,
  keyGap,
  keyHold,
  planScrollNotches,
  planStroke,
  planTypingSequence,
  resolveHumanConfig,
  sleepHuman,
  strokeDuration,
} from '../../src/local-browser/humanize.js';

describe('humanize branch coverage', () => {
  it('covers resolveHumanConfig, gapFactor, keyGap, keyHold, getNearbyKey, and sleepHuman abort', async () => {
    assert.equal(resolveHumanConfig('off'), null);
    assert.ok(resolveHumanConfig('default', { typing_delay: 100 }));
    assert.ok(resolveHumanConfig('careful'));
    assert.throws(() => resolveHumanConfig('invalid_mode'), /Unknown humanize mode/);

    assert.equal(gapFactor('', 'a'), 1);
    assert.equal(gapFactor(' ', 'a'), 1.3);
    assert.equal(gapFactor('a', ' '), 0.9);
    assert.equal(gapFactor('a', 'A'), 1.05);
    assert.equal(gapFactor('a', 'l'), 0.85);
    assert.equal(gapFactor('a', 's'), 1.1);
    assert.equal(gapFactor('©', '™'), 1);

    assert.ok(keyHold(DEFAULT_HUMAN_CONFIG) >= 15);
    assert.ok(keyGap({ ...DEFAULT_HUMAN_CONFIG, typing_pause_chance: 1 }, ' ', 'a') >= 10);
    assert.ok(keyGap({ ...DEFAULT_HUMAN_CONFIG, typing_delay: 0, typing_pause_chance: 0 }, 'a', 'b') >= 10);

    assert.equal(getNearbyKey('!'), '!');
    assert.notEqual(getNearbyKey('a'), '');
    const nearbyUpper = getNearbyKey('A');
    assert.equal(nearbyUpper, nearbyUpper.toUpperCase());

    // sleepHuman normal, zero, pre-aborted, and mid-sleep abort
    await sleepHuman(0);
    await sleepHuman(2);
    const ac1 = new AbortController();
    ac1.abort();
    await assert.rejects(() => sleepHuman(50, ac1.signal), /aborted/i);

    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(), 5);
    await assert.rejects(() => sleepHuman(200, ac2.signal), /aborted/i);
  });

  it('covers planStroke, planTypingSequence, defaultScrollNotchPx, planScrollNotches with overshoot, and buildHumanScrollEvalScript', () => {
    assert.ok(strokeDuration(0, DEFAULT_HUMAN_CONFIG) > 0);
    const zeroStroke = planStroke(10, 10, 10, 10, DEFAULT_HUMAN_CONFIG);
    assert.ok(Array.isArray(zeroStroke));

    const overshootStroke = planStroke(0, 0, 500, 300, { ...CAREFUL_HUMAN_CONFIG, mouse_overshoot_chance: 1.0 }, 120);
    assert.ok(overshootStroke.length >= 3);

    const typed = planTypingSequence(
      'Hello World 123',
      { ...DEFAULT_HUMAN_CONFIG, mistype_chance: 1.0, typing_pause_chance: 1.0 },
      true
    );
    assert.ok(typed.some((k) => k.kind === 'typo'));
    assert.ok(typed.some((k) => k.kind === 'char'));

    const noTypos = planTypingSequence('abc', DEFAULT_HUMAN_CONFIG, false);
    assert.ok(noTypos.every((k) => k.kind === 'char'));

    assert.equal(defaultScrollNotchPx('darwin'), 40);
    assert.equal(defaultScrollNotchPx('win32'), 100);
    assert.equal(defaultScrollNotchPx('linux'), 120);

    assert.deepEqual(planScrollNotches(0, DEFAULT_HUMAN_CONFIG), []);
    const notches = planScrollNotches(
      500,
      { ...DEFAULT_HUMAN_CONFIG, scroll_overshoot_chance: 1.0, scroll_overshoot_px: [120, 180], scroll_notch_px: 50 },
      'linux'
    );
    assert.ok(notches.some((n) => n.deltaY > 0));
    assert.ok(notches.some((n) => n.deltaY < 0));

    const negNotches = planScrollNotches(-200, { ...DEFAULT_HUMAN_CONFIG, scroll_overshoot_chance: 0 }, 'win32');
    assert.ok(negNotches.every((n) => n.deltaY < 0));

    const script = buildHumanScrollEvalScript(2, 100, { ...DEFAULT_HUMAN_CONFIG, scroll_notch_px: 60 }, 'darwin');
    assert.match(script, /async \(\) =>/);
  });
});
