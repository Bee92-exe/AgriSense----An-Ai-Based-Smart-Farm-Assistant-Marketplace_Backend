/**
 * Clock arithmetic for the daily Krishi Barta refresh.
 *
 * Bangladesh observes UTC+6 all year, so the next run can be computed from a
 * fixed offset. A timezone library would add a dependency to a tree that has
 * just finished removing advisories, for arithmetic that two constants cover.
 */
export const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DHAKA_OFFSET_MS = 6 * HOUR_MS;

/** Milliseconds from `nowMs` to the next `hour`:00 in Dhaka (0-23, local). */
export function msUntilNextHour(hour: number, nowMs: number = Date.now()): number {
  const nowDhaka = nowMs + DHAKA_OFFSET_MS;
  const nextDhaka = Math.floor(nowDhaka / DAY_MS) * DAY_MS + hour * HOUR_MS;
  return (nextDhaka <= nowDhaka ? nextDhaka + DAY_MS : nextDhaka) - nowDhaka;
}
