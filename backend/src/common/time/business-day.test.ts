import { describe, expect, it } from 'vitest';
import { bucketKey, listBucketKeys, startOfBusinessDay, startOfBusinessDays } from './business-day';

describe('business day (IST)', () => {
  it('starts the day at midnight in India, whatever the server clock says', () => {
    // 00:10 IST on 5 October is still 4 October in UTC.
    const justAfterMidnight = new Date('2026-10-04T18:40:00.000Z');
    expect(startOfBusinessDay(justAfterMidnight).toISOString()).toBe('2026-10-04T18:30:00.000Z');
    expect(bucketKey(justAfterMidnight, 'day')).toBe('2026-10-05');
    expect(bucketKey(new Date('2026-10-04T18:29:59.999Z'), 'day')).toBe('2026-10-04');
  });

  it('starts weeks on Monday and hours on the hour, in store time', () => {
    // 2026-10-05 is a Monday.
    expect(bucketKey(new Date('2026-10-04T18:29:59.999Z'), 'week')).toBe('2026-09-28');
    expect(bucketKey(new Date('2026-10-04T18:30:00.000Z'), 'week')).toBe('2026-10-05');
    expect(bucketKey(new Date('2026-10-05T08:29:00.000Z'), 'hour')).toBe('2026-10-05T13');
  });

  it('gives exactly one key per day of a rolling range', () => {
    const to = new Date('2026-10-07T20:00:00.000Z'); // 8 October in India
    expect(listBucketKeys(startOfBusinessDays(to, 3), to, 'day', 100)).toEqual(['2026-10-06', '2026-10-07', '2026-10-08']);
    expect(listBucketKeys(startOfBusinessDays(to, 3), to, 'day', 2)).toBeNull();
  });
});
