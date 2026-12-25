// @ts-check
/**
 * Human-readable cron expression formatter powered by `cronstrue`.
 */
import cronstrue from 'cronstrue';

/** @type {ReadonlyArray<{ label: string, cron: string }>} */
export const CRON_PRESETS = Object.freeze([
  { label: 'Every 15 minutes', cron: '*/15 * * * *' },
  { label: 'Hourly', cron: '0 * * * *' },
  { label: 'Daily at 09:00', cron: '0 9 * * *' },
  { label: 'Weekdays at 09:00', cron: '0 9 * * 1-5' },
  { label: 'Weekly (Mon 09:00)', cron: '0 9 * * 1' },
]);

/**
 * Converts a 5- or 6-field cron expression into a plain-English 24-hour description.
 * Returns `null` when the expression is empty or cannot be parsed.
 *
 * @param {string | null | undefined} expr
 * @returns {string | null}
 */
export function describeCronExpression(expr) {
  const trimmed = String(expr ?? '').trim();
  if (!trimmed) return null;
  try {
    const desc = cronstrue.toString(trimmed, {
      use24HourTimeFormat: true,
      throwExceptionOnParseError: true,
    });
    return desc && typeof desc === 'string' ? desc : null;
  } catch {
    return null;
  }
}
