/**
 * The store's business day is India Standard Time (UTC+05:30, no daylight saving), the
 * same day couriers and the admin console use. The server runs in UTC, so "today" and
 * per-day totals must never come from the server's own clock settings.
 */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type BucketGranularity = 'hour' | 'day' | 'week';

/** A date whose UTC fields read as the store's wall clock. */
const toWallClock = (value: Date): Date => new Date(value.getTime() + IST_OFFSET_MS);

/** Start of the hour, business day or week (Monday) that `value` falls in. */
export function startOfBucket(value: Date, granularity: BucketGranularity): Date {
  const wall = toWallClock(value);
  if (granularity === 'hour') {
    wall.setUTCMinutes(0, 0, 0);
  } else {
    wall.setUTCHours(0, 0, 0, 0);
    if (granularity === 'week') {
      wall.setUTCDate(wall.getUTCDate() - ((wall.getUTCDay() + 6) % 7));
    }
  }
  return new Date(wall.getTime() - IST_OFFSET_MS);
}

export const startOfBusinessDay = (value: Date): Date => startOfBucket(value, 'day');

/** Start of a range of `days` business days that ends with the day of `to`. */
export const startOfBusinessDays = (to: Date, days: number): Date =>
  new Date(startOfBusinessDay(to).getTime() - (days - 1) * DAY_MS);

/** Chart key in the store's time: `2026-10-05`, or `2026-10-05T14` for an hour. */
export function bucketKey(value: Date, granularity: BucketGranularity): string {
  return toWallClock(startOfBucket(value, granularity)).toISOString().slice(0, granularity === 'hour' ? 13 : 10);
}

/** Every bucket key from `from` to `to`, or null when there would be more than `max`. */
export function listBucketKeys(from: Date, to: Date, granularity: BucketGranularity, max: number): string[] | null {
  const step = granularity === 'hour' ? HOUR_MS : granularity === 'day' ? DAY_MS : 7 * DAY_MS;
  const keys: string[] = [];
  for (let at = startOfBucket(from, granularity).getTime(); at <= to.getTime(); at += step) {
    if (keys.length === max) return null;
    keys.push(bucketKey(new Date(at), granularity));
  }
  return keys;
}
