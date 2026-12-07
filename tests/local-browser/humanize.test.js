// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  buildHumanScrollEvalScript,
  CAREFUL_HUMAN_CONFIG,
  DEFAULT_HUMAN_CONFIG,
  gapFactor,
  keyGap,
  NEARBY_KEYS,
  planScrollNotches,
  planStroke,
  planTypingSequence,
  randLog,
  randLognormal,
  resolveHumanConfig,
  sleepHuman,
} from '../../src/local-browser/humanize.js';

test('resolveHumanConfig handles off, default, careful, overrides, and invalid modes', () => {
  assert.equal(resolveHumanConfig('off'), null);
  const def = resolveHumanConfig('default');
  assert.ok(def);
  assert.equal(def.typing_delay, DEFAULT_HUMAN_CONFIG.typing_delay);
  assert.equal(def.idle_between_actions, false);

  const careful = resolveHumanConfig('careful');
  assert.ok(careful);
  assert.equal(careful.typing_delay, CAREFUL_HUMAN_CONFIG.typing_delay);
  assert.equal(careful.idle_between_actions, true);

  const custom = resolveHumanConfig('default', { typing_delay: 42 });
  assert.ok(custom);
  assert.equal(custom.typing_delay, 42);

  assert.throws(() => resolveHumanConfig('turbo'), /Unknown humanize mode/);
});

test('randLog and randLognormal stay within expected bounds', () => {
  for (let i = 0; i < 100; i++) {
    const v = randLog([60, 175]);
    assert.ok(v >= 30 && v <= 350, `randLog out of clipped bounds: ${v}`);
  }
  assert.equal(randLognormal(0, 0.3), 0);
  assert.equal(randLognormal(150, 0), 150);
  assert.ok(randLognormal(150, 0.3) > 0);
});

test('planStroke produces smooth Bezier points ending exactly on target', () => {
  assert.deepEqual(planStroke(100, 100, 100, 100, DEFAULT_HUMAN_CONFIG), []);

  const pts = planStroke(10, 20, 410, 220, DEFAULT_HUMAN_CONFIG);
  assert.ok(pts.length >= DEFAULT_HUMAN_CONFIG.mouse_min_steps);
  assert.ok(pts.length <= DEFAULT_HUMAN_CONFIG.mouse_max_steps);
  const last = pts[pts.length - 1];
  assert.equal(last[0], 410);
  assert.equal(last[1], 220);
  for (let i = 1; i < pts.length; i++) {
    assert.ok(pts[i][0] !== pts[i - 1][0] || pts[i][1] !== pts[i - 1][1], 'no duplicate consecutive points');
    assert.ok(pts[i][2] >= 0, 'non-negative dt');
  }
});

test('keyGap models hand alternation and NEARBY_KEYS keeps digits as digits', () => {
  // Left-to-right hand ('f' -> 'j') should be faster factor than same-hand ('f' -> 'd')
  assert.ok(gapFactor('f', 'j') < gapFactor('f', 'd'));
  assert.ok(gapFactor(' ', 'a') > 1);
  assert.ok(keyGap(CAREFUL_HUMAN_CONFIG, 'a', 'b') >= 10);

  for (const d of '0123456789') {
    assert.ok(/^\d+$/.test(NEARBY_KEYS[d]), `digit ${d} neighbors must stay digits`);
  }
});

test('planTypingSequence emits typo + correct char metadata when mistype_chance is 1', () => {
  const alwaysTypoCfg = { ...DEFAULT_HUMAN_CONFIG, mistype_chance: 1 };
  const seq = planTypingSequence('hi', alwaysTypoCfg, true);
  assert.equal(seq.length, 2);
  assert.equal(seq[0].kind, 'typo');
  assert.equal(seq[0].text, 'h');
  assert.ok(seq[0].wrongChar && NEARBY_KEYS.h.includes(seq[0].wrongChar));
  assert.ok((seq[0].noticeDelayMs ?? 0) >= 100);

  const noTypoSeq = planTypingSequence('hi', alwaysTypoCfg, false);
  assert.ok(noTypoSeq.every((s) => s.kind === 'char'));
});

test('planScrollNotches sums to requested distance and buildHumanScrollEvalScript parses cleanly', () => {
  const noOvershootCfg = { ...DEFAULT_HUMAN_CONFIG, scroll_overshoot_chance: 0 };
  const notches = planScrollNotches(500, noOvershootCfg, 'win32');
  assert.ok(notches.length >= 4);
  const netDelta = notches.reduce((acc, n) => acc + n.deltaY, 0);
  assert.equal(netDelta, 500);

  const script = buildHumanScrollEvalScript(3, 200, CAREFUL_HUMAN_CONFIG, 'linux');
  assert.doesNotThrow(() => new vm.Script(`(${script})`));
});

test('sleepHuman rejects immediately on aborted signal', async () => {
  const ac = new AbortController();
  ac.abort(new Error('cancelled'));
  await assert.rejects(() => sleepHuman(500, ac.signal), /cancelled/);
});

test('sleepHuman resolves immediately for 0, negative, NaN, and Infinity', async () => {
  const start = Date.now();
  await sleepHuman(0);
  await sleepHuman(-5);
  await sleepHuman(Number.NaN);
  await sleepHuman(Number.POSITIVE_INFINITY);
  assert.ok(Date.now() - start < 200);
});
