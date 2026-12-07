// @ts-check

/**
 * Behavioral humanization primitives ported from CloakHQ/CloakBrowser (MIT).
 * Provides log-normal timing distributions, Fitts' law / cubic-Bezier mouse stroke
 * planning, CHI-2018 keystroke cadence with optional QWERTY-neighbor typo simulation,
 * and notch-based wheel scrolling.
 */

/**
 * @typedef {'off' | 'default' | 'careful'} HumanizeMode
 */

/**
 * @typedef {[number, number]} RangeTuple
 */

/**
 * @typedef {{ x: number, y: number }} Point
 */

/**
 * @typedef {[number, number, number]} MovePoint
 */

/**
 * @typedef {Object} HumanConfig
 * @property {number} typing_delay
 * @property {number} typing_delay_spread
 * @property {number} typing_pause_chance
 * @property {RangeTuple} typing_pause_range
 * @property {RangeTuple} shift_down_delay
 * @property {RangeTuple} shift_up_delay
 * @property {RangeTuple} key_hold
 * @property {RangeTuple} field_switch_delay
 * @property {number} mistype_chance
 * @property {RangeTuple} mistype_delay_notice
 * @property {RangeTuple} mistype_delay_correct
 * @property {number} mouse_time_base
 * @property {number} mouse_time_per_bit
 * @property {number} mouse_time_spread
 * @property {number} mouse_min_steps
 * @property {number} mouse_max_steps
 * @property {number} mouse_wobble_max
 * @property {number} mouse_overshoot_chance
 * @property {RangeTuple} mouse_overshoot_px
 * @property {RangeTuple} click_aim_delay_input
 * @property {RangeTuple} click_aim_delay_button
 * @property {RangeTuple} click_hold_input
 * @property {RangeTuple} click_hold_button
 * @property {RangeTuple} click_input_x_range
 * @property {number} idle_drift_px
 * @property {RangeTuple} idle_pause_range
 * @property {number} scroll_notch_px
 * @property {RangeTuple} scroll_pause_fast
 * @property {RangeTuple} scroll_pause_slow
 * @property {RangeTuple} scroll_accel_steps
 * @property {RangeTuple} scroll_decel_steps
 * @property {number} scroll_overshoot_chance
 * @property {RangeTuple} scroll_overshoot_px
 * @property {RangeTuple} scroll_settle_delay
 * @property {RangeTuple} scroll_target_zone
 * @property {RangeTuple} scroll_pre_move_delay
 * @property {RangeTuple} initial_cursor_x
 * @property {RangeTuple} initial_cursor_y
 * @property {boolean} idle_between_actions
 * @property {RangeTuple} idle_between_duration
 */

/**
 * @typedef {Object} PlannedKeyAction
 * @property {'char' | 'typo'} kind
 * @property {string} text
 * @property {string} [wrongChar]
 * @property {number} delayBeforeMs
 * @property {number} [noticeDelayMs]
 * @property {number} [correctDelayMs]
 */

/**
 * @typedef {Object} PlannedScrollNotch
 * @property {number} deltaY
 * @property {number} delayMs
 */

/** @type {readonly HumanizeMode[]} */
export const VALID_HUMANIZE_MODES = ['off', 'default', 'careful'];

/** @type {HumanConfig} */
export const DEFAULT_HUMAN_CONFIG = {
  typing_delay: 150,
  typing_delay_spread: 70,
  typing_pause_chance: 0.15,
  typing_pause_range: [300, 1000],
  shift_down_delay: [60, 220],
  shift_up_delay: [-60, 30],
  key_hold: [60, 175],
  field_switch_delay: [800, 1500],
  mistype_chance: 0.04,
  mistype_delay_notice: [100, 300],
  mistype_delay_correct: [50, 150],

  mouse_time_base: 160,
  mouse_time_per_bit: 75,
  mouse_time_spread: 0.3,
  mouse_min_steps: 2,
  mouse_max_steps: 200,
  mouse_wobble_max: 1.5,
  mouse_overshoot_chance: 0.35,
  mouse_overshoot_px: [2, 6],

  click_aim_delay_input: [60, 140],
  click_aim_delay_button: [80, 200],
  click_hold_input: [40, 100],
  click_hold_button: [60, 150],
  click_input_x_range: [0.05, 0.3],

  idle_drift_px: 3,
  idle_pause_range: [300, 1000],

  scroll_notch_px: 0,
  scroll_pause_fast: [30, 80],
  scroll_pause_slow: [80, 200],
  scroll_accel_steps: [2, 3],
  scroll_decel_steps: [2, 3],
  scroll_overshoot_chance: 0.1,
  scroll_overshoot_px: [50, 150],
  scroll_settle_delay: [300, 600],
  scroll_target_zone: [0.2, 0.8],
  scroll_pre_move_delay: [100, 300],

  initial_cursor_x: [400, 700],
  initial_cursor_y: [45, 60],

  idle_between_actions: false,
  idle_between_duration: [0.3, 0.8],
};

/** @type {HumanConfig} */
export const CAREFUL_HUMAN_CONFIG = {
  ...DEFAULT_HUMAN_CONFIG,
  typing_delay: 210,
  typing_delay_spread: 100,
  typing_pause_chance: 0.25,
  typing_pause_range: [500, 1200],
  shift_down_delay: [80, 260],
  shift_up_delay: [-50, 40],
  key_hold: [70, 190],
  field_switch_delay: [1000, 2000],
  mistype_chance: 0.05,
  mistype_delay_notice: [150, 400],
  mistype_delay_correct: [80, 200],

  mouse_time_base: 220,
  mouse_time_per_bit: 95,
  mouse_overshoot_chance: 0.45,
  mouse_overshoot_px: [2, 5],

  click_aim_delay_input: [80, 180],
  click_aim_delay_button: [120, 280],
  click_hold_input: [60, 140],
  click_hold_button: [80, 200],

  scroll_pause_fast: [100, 200],
  scroll_pause_slow: [250, 600],
  scroll_settle_delay: [400, 800],
  scroll_pre_move_delay: [150, 400],

  idle_between_actions: true,
  idle_between_duration: [0.4, 1.0],
};

/** @type {Record<'default' | 'careful', HumanConfig>} */
const PRESETS = {
  default: DEFAULT_HUMAN_CONFIG,
  careful: CAREFUL_HUMAN_CONFIG,
};

/**
 * Resolves a `HumanizeMode` and optional overrides into a `HumanConfig` (or `null` when `'off'`).
 *
 * @param {HumanizeMode | string | undefined} mode
 * @param {Partial<HumanConfig>} [overrides]
 * @returns {HumanConfig | null}
 */
export function resolveHumanConfig(mode = 'careful', overrides) {
  const normalized = typeof mode === 'string' ? mode.trim().toLowerCase() : 'careful';
  if (normalized === 'off') {
    return null;
  }
  if (normalized !== 'default' && normalized !== 'careful') {
    throw new Error(`Unknown humanize mode "${String(mode)}". Valid modes: off, default, careful.`);
  }
  const base = PRESETS[normalized];
  return overrides ? { ...base, ...overrides } : { ...base };
}

/**
 * Random float in `[min, max]`.
 *
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function rand(min, max) {
  return min + Math.random() * (max - min);
}

/**
 * Random integer in `[min, max]` (inclusive).
 *
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function randInt(min, max) {
  return Math.floor(rand(min, max + 1));
}

/**
 * Random float from a `[min, max]` tuple.
 *
 * @param {RangeTuple} range
 * @returns {number}
 */
export function randRange(range) {
  return rand(range[0], range[1]);
}

/**
 * Random integer from a `[min, max]` tuple.
 *
 * @param {RangeTuple} range
 * @returns {number}
 */
export function randIntRange(range) {
  return randInt(range[0], range[1]);
}

const Z95 = 1.6449;

/**
 * Standard normal sample via Box-Muller transform.
 *
 * @returns {number}
 */
export function gauss() {
  let u = 0;
  while (u === 0) u = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}

/**
 * Clipped log-normal sample with `range` as approximate 5th/95th percentiles.
 * Falls back to uniform sampling when a bound is not positive.
 *
 * @param {RangeTuple} range
 * @returns {number}
 */
export function randLog(range) {
  let lo = range[0];
  let hi = range[1];
  if (hi < lo) [lo, hi] = [hi, lo];
  if (lo <= 0) return rand(lo, hi);
  if (hi === lo) return lo;
  const mu = (Math.log(lo) + Math.log(hi)) / 2;
  const sigma = (Math.log(hi) - Math.log(lo)) / (2 * Z95);
  return Math.min(hi * 2, Math.max(lo / 2, Math.exp(mu + sigma * gauss())));
}

/**
 * Log-normal sample with the given median and log-space sigma.
 *
 * @param {number} median
 * @param {number} sigma
 * @returns {number}
 */
export function randLognormal(median, sigma) {
  if (median <= 0) return 0;
  if (sigma <= 0) return median;
  return median * Math.exp(sigma * gauss());
}

/**
 * AbortSignal-aware sleep helper for humanized delays.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleepHuman(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  const duration = Math.max(0, Math.round(ms));
  if (duration === 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  }
  return new Promise((resolve, reject) => {
    /** @type {ReturnType<typeof setTimeout>} */
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, duration);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// ---------------------------------------------------------------------------
// Mouse stroke planning (Fitts' law + cubic Bezier + minimum-jerk velocity)
// ---------------------------------------------------------------------------

export const FRAME_MS = 1000 / 60;
/** @type {RangeTuple} */
const PEAK = [0.22, 0.38];

/**
 * Evaluates a cubic Bezier curve at `t` in `[0, 1]`.
 *
 * @param {Point} p0
 * @param {Point} p1
 * @param {Point} p2
 * @param {Point} p3
 * @param {number} t
 * @returns {Point}
 */
export function bezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const uu = u * u;
  const uuu = uu * u;
  const tt = t * t;
  const ttt = tt * t;
  return {
    x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y,
  };
}

/**
 * Generates two random cubic Bezier control points biased into a natural hand arc.
 *
 * @param {Point} start
 * @param {Point} end
 * @param {number} [curvature]
 * @returns {[Point, Point]}
 */
export function randomControlPoints(start, end, curvature = 0.3) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);
  const px = -dy / (dist || 1);
  const py = dx / (dist || 1);
  const bias1 = rand(-curvature, curvature) * dist;
  const bias2 = Math.random() < 0.8 ? bias1 * rand(0.2, 1.2) : rand(-curvature, curvature) * dist;
  return [
    { x: start.x + dx * 0.25 + px * bias1, y: start.y + dy * 0.25 + py * bias1 },
    { x: start.x + dx * 0.75 + px * bias2, y: start.y + dy * 0.75 + py * bias2 },
  ];
}

/**
 * Time-warped minimum-jerk progress curve peaking at `peak` of stroke duration.
 *
 * @param {number} peak
 * @returns {(t: number) => number}
 */
function progressCurve(peak) {
  const k = Math.log(0.5) / Math.log(peak);
  return (t) => {
    const u = Math.pow(t, k);
    return u * u * u * (10 - 15 * u + 6 * u * u);
  };
}

/**
 * Fitts' law stroke duration in milliseconds with log-normal spread.
 *
 * @param {number} dist
 * @param {HumanConfig} cfg
 * @returns {number}
 */
export function strokeDuration(dist, cfg) {
  const median = cfg.mouse_time_base + cfg.mouse_time_per_bit * Math.log2(1 + dist / 8);
  return Math.max(FRAME_MS * 2, randLognormal(median, cfg.mouse_time_spread));
}

/**
 * Plans a mouse stroke from `(sx, sy)` to `(ex, ey)` at ~60 Hz.
 * Returns `[x, y, dt]` points with the final point landing exactly on `(ex, ey)`.
 *
 * @param {number} sx
 * @param {number} sy
 * @param {number} ex
 * @param {number} ey
 * @param {HumanConfig} cfg
 * @param {number} [duration]
 * @returns {MovePoint[]}
 */
export function planStroke(sx, sy, ex, ey, cfg, duration) {
  const dist = Math.hypot(ex - sx, ey - sy);
  if (dist < 0.5) return [];
  const total = duration ?? strokeDuration(dist, cfg);
  const n = Math.max(
    1,
    Math.trunc(Math.max(cfg.mouse_min_steps, Math.min(cfg.mouse_max_steps, Math.round(total / FRAME_MS))))
  );
  const start = { x: sx, y: sy };
  const end = { x: ex, y: ey };
  const [cp1, cp2] = randomControlPoints(start, end, 0.12);
  const curve = progressCurve(rand(PEAK[0], PEAK[1]));
  const ux = (ex - sx) / dist;
  const uy = (ey - sy) / dist;
  const amp = Math.min(cfg.mouse_wobble_max, dist * 0.02) * rand(-1, 1);
  const waves = rand(0.5, 1.5);
  const phase = rand(0, Math.PI);
  /** @type {MovePoint[]} */
  const out = [];
  let lx = sx;
  let ly = sy;
  let tPrev = 0;

  for (let i = 1; i <= n; i++) {
    const t = Math.min(1, (i + (i < n ? rand(-0.2, 0.2) : 0)) / n);
    let x;
    let y;
    if (i === n) {
      x = ex;
      y = ey;
      if (Math.abs(x - lx) < 1 && Math.abs(y - ly) < 1) {
        if (!out.length) break;
        const popped = out.pop();
        if (popped) {
          out.push([x, y, popped[2] + (t - tPrev) * total]);
        }
        break;
      }
    } else {
      const p = bezier(start, cp1, cp2, end, curve(t));
      const w = amp * Math.sin(Math.PI * t) * Math.sin(phase + 2 * Math.PI * waves * t);
      x = Math.round(p.x - uy * w);
      y = Math.round(p.y + ux * w);
      if (Math.abs(x - lx) < 1 && Math.abs(y - ly) < 1) continue;
    }
    out.push([x, y, Math.max(0, (t - tPrev) * total)]);
    lx = x;
    ly = y;
    tPrev = t;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Keyboard cadence & QWERTY neighbor typo simulation
// ---------------------------------------------------------------------------

/** @type {Record<string, string>} */
export const NEARBY_KEYS = {
  a: 'sqwz',
  b: 'vghn',
  c: 'xdfv',
  d: 'sfecx',
  e: 'wrsdf',
  f: 'dgrtcv',
  g: 'fhtyb',
  h: 'gjybn',
  i: 'ujko',
  j: 'hkunm',
  k: 'jloi',
  l: 'kop',
  m: 'njk',
  n: 'bhjm',
  o: 'iklp',
  p: 'ol',
  q: 'wa',
  r: 'edft',
  s: 'awedxz',
  t: 'rfgy',
  u: 'yhji',
  v: 'cfgb',
  w: 'qase',
  x: 'zsdc',
  y: 'tghu',
  z: 'asx',
  1: '2',
  2: '13',
  3: '24',
  4: '35',
  5: '46',
  6: '57',
  7: '68',
  8: '79',
  9: '80',
  0: '9',
};

const LEFT_HAND = new Set('qwertasdfgzxcvb`12345~!@#$%');

/**
 * @param {string} ch
 * @returns {'L' | 'R' | null}
 */
function handOf(ch) {
  const c = ch.toLowerCase();
  if (!c || c.length !== 1 || c.charCodeAt(0) > 127 || /\s/.test(c)) return null;
  return LEFT_HAND.has(c) ? 'L' : 'R';
}

/**
 * Returns a nearby QWERTY key for `ch` (preserving case), or `ch` if unmapped.
 *
 * @param {string} ch
 * @returns {string}
 */
export function getNearbyKey(ch) {
  const lower = ch.toLowerCase();
  const neighbors = NEARBY_KEYS[lower];
  if (!neighbors) return ch;
  const wrong = neighbors[Math.floor(Math.random() * neighbors.length)];
  return ch === ch.toUpperCase() && ch !== ch.toLowerCase() ? wrong.toUpperCase() : wrong;
}

/**
 * Relative inter-key timing factor derived from CHI 2018 136M Keystrokes data.
 *
 * @param {string} prev
 * @param {string} ch
 * @returns {number}
 */
export function gapFactor(prev, ch) {
  if (!prev) return 1;
  if (prev === ' ') return 1.3;
  if (ch === ' ') return 0.9;
  if (prev.toLowerCase() === ch.toLowerCase()) return 1.05;
  const hp = handOf(prev);
  const hc = handOf(ch);
  if (hp && hc) return hp !== hc ? 0.85 : 1.1;
  return 1;
}

/**
 * Milliseconds from pressing `prev` to pressing `ch`, including occasional word-start thinking pauses.
 *
 * @param {HumanConfig} cfg
 * @param {string} prev
 * @param {string} ch
 * @returns {number}
 */
export function keyGap(cfg, prev, ch) {
  const median = Math.max(1, cfg.typing_delay * gapFactor(prev, ch));
  const spread = Math.max(0, cfg.typing_delay_spread);
  const sigma = cfg.typing_delay > 0 ? Math.log1p(spread / cfg.typing_delay) : 0;
  let gap = randLognormal(median, sigma);
  const wordStart = prev === ' ' || prev === '';
  const chance = cfg.typing_pause_chance * (wordStart ? 1 : 0.1);
  if (Math.random() < chance) {
    gap += randRange(cfg.typing_pause_range);
  }
  return Math.max(10, Math.round(gap));
}

/**
 * Log-normal key-hold duration in milliseconds.
 *
 * @param {HumanConfig} cfg
 * @returns {number}
 */
export function keyHold(cfg) {
  return Math.max(15, Math.round(randLog(cfg.key_hold)));
}

/**
 * Plans a per-character typing sequence with realistic gaps and optional QWERTY-neighbor typos.
 *
 * @param {string} text
 * @param {HumanConfig} cfg
 * @param {boolean} [allowTypos]
 * @returns {PlannedKeyAction[]}
 */
export function planTypingSequence(text, cfg, allowTypos = true) {
  /** @type {PlannedKeyAction[]} */
  const plan = [];
  let prev = '';
  for (const ch of text) {
    const delayBeforeMs = prev === '' ? 0 : keyGap(cfg, prev, ch);
    const canTypo = allowTypos && cfg.mistype_chance > 0 && ch.toLowerCase() in NEARBY_KEYS;
    if (canTypo && Math.random() < cfg.mistype_chance) {
      const wrongChar = getNearbyKey(ch);
      if (wrongChar !== ch) {
        plan.push({
          kind: 'typo',
          text: ch,
          wrongChar,
          delayBeforeMs,
          noticeDelayMs: Math.round(randRange(cfg.mistype_delay_notice)),
          correctDelayMs: Math.round(randRange(cfg.mistype_delay_correct)),
        });
        prev = ch;
        continue;
      }
    }
    plan.push({ kind: 'char', text: ch, delayBeforeMs });
    prev = ch;
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Notch-based wheel scrolling
// ---------------------------------------------------------------------------

/**
 * Returns default wheel notch pixel size for a platform.
 *
 * @param {NodeJS.Platform} [platform]
 * @returns {number}
 */
export function defaultScrollNotchPx(platform = process.platform) {
  if (platform === 'darwin') return 40;
  if (platform === 'win32') return 100;
  return 120;
}

/**
 * Plans a human-like sequence of mouse-wheel notches for `totalPx` vertical scroll distance,
 * including acceleration/deceleration pauses and optional overshoot + settle.
 *
 * @param {number} totalPx
 * @param {HumanConfig} cfg
 * @param {NodeJS.Platform} [platform]
 * @returns {PlannedScrollNotch[]}
 */
export function planScrollNotches(totalPx, cfg, platform = process.platform) {
  const notchPx = cfg.scroll_notch_px > 0 ? cfg.scroll_notch_px : defaultScrollNotchPx(platform);
  const sign = totalPx >= 0 ? 1 : -1;
  const absTotal = Math.abs(Math.round(totalPx));
  if (absTotal === 0) return [];

  const overshootPx =
    cfg.scroll_overshoot_chance > 0 && Math.random() < cfg.scroll_overshoot_chance
      ? Math.round(randRange(cfg.scroll_overshoot_px))
      : 0;

  const forwardTarget = absTotal + overshootPx;
  const notchCount = Math.max(1, Math.round(forwardTarget / notchPx));
  const accelSteps = randIntRange(cfg.scroll_accel_steps);
  const decelSteps = randIntRange(cfg.scroll_decel_steps);

  /** @type {PlannedScrollNotch[]} */
  const notches = [];
  let scrolled = 0;
  for (let i = 0; i < notchCount; i++) {
    const remaining = forwardTarget - scrolled;
    const step = i === notchCount - 1 ? remaining : Math.min(notchPx, remaining);
    if (step <= 0) break;
    const isSlow = i < accelSteps || i >= notchCount - decelSteps;
    const delayMs = Math.round(randRange(isSlow ? cfg.scroll_pause_slow : cfg.scroll_pause_fast));
    notches.push({ deltaY: sign * step, delayMs });
    scrolled += step;
  }

  if (overshootPx > 0) {
    const settleDelay = Math.round(randRange(cfg.scroll_settle_delay));
    const backNotches = Math.max(1, Math.round(overshootPx / notchPx));
    let backed = 0;
    for (let i = 0; i < backNotches; i++) {
      const remaining = overshootPx - backed;
      const step = i === backNotches - 1 ? remaining : Math.min(notchPx, remaining);
      if (step <= 0) break;
      notches.push({
        deltaY: -sign * step,
        delayMs: i === 0 ? settleDelay : Math.round(randRange(cfg.scroll_pause_slow)),
      });
      backed += step;
    }
  }

  return notches;
}

/**
 * Builds a self-contained async `browser_evaluate` function string that performs
 * notch-based wheel scrolling across `steps` viewports, then returns to top.
 *
 * @param {number} steps
 * @param {number} waitBetweenMs
 * @param {HumanConfig} cfg
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function buildHumanScrollEvalScript(steps, waitBetweenMs, cfg, platform = process.platform) {
  const notchPx = cfg.scroll_notch_px > 0 ? cfg.scroll_notch_px : defaultScrollNotchPx(platform);
  const params = JSON.stringify({
    steps,
    waitBetweenMs,
    notchPx,
    pauseFast: cfg.scroll_pause_fast,
    pauseSlow: cfg.scroll_pause_slow,
    accelSteps: cfg.scroll_accel_steps,
    decelSteps: cfg.scroll_decel_steps,
    overshootChance: cfg.scroll_overshoot_chance,
    overshootPx: cfg.scroll_overshoot_px,
    settleDelay: cfg.scroll_settle_delay,
  });

  return `async () => {
    const p = ${params};
    const rand = (min, max) => min + Math.random() * (max - min);
    const randInt = (min, max) => Math.floor(rand(min, max + 1));
    const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
    const stepDistance = Math.max(300, Math.round(window.innerHeight * 0.85));

    for (let s = 0; s < p.steps; s++) {
      const overshoot = Math.random() < p.overshootChance ? Math.round(rand(p.overshootPx[0], p.overshootPx[1])) : 0;
      const total = stepDistance + overshoot;
      const count = Math.max(1, Math.round(total / p.notchPx));
      const accel = randInt(p.accelSteps[0], p.accelSteps[1]);
      const decel = randInt(p.decelSteps[0], p.decelSteps[1]);
      let scrolled = 0;
      for (let i = 0; i < count; i++) {
        const rem = total - scrolled;
        const dy = i === count - 1 ? rem : Math.min(p.notchPx, rem);
        if (dy <= 0) break;
        window.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, deltaMode: 0, bubbles: true, cancelable: true }));
        window.scrollBy(0, dy);
        scrolled += dy;
        const slow = i < accel || i >= count - decel;
        await sleep(rand(slow ? p.pauseSlow[0] : p.pauseFast[0], slow ? p.pauseSlow[1] : p.pauseFast[1]));
      }
      if (overshoot > 0) {
        await sleep(rand(p.settleDelay[0], p.settleDelay[1]));
        window.dispatchEvent(new WheelEvent('wheel', { deltaY: -overshoot, deltaMode: 0, bubbles: true, cancelable: true }));
        window.scrollBy(0, -overshoot);
      }
      await sleep(p.waitBetweenMs);
    }

    window.scrollTo(0, 0);
    await sleep(150);
    return { scrollHeight: document.documentElement.scrollHeight, innerHeight: window.innerHeight };
  }`;
}
