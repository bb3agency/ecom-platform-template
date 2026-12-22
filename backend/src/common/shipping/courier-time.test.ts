import { afterEach, describe, expect, it } from 'vitest';
import { parseCourierTime } from './courier-time';

const originalZone = process.env.TZ;

describe.each(['UTC', 'Asia/Kolkata'])('parseCourierTime on a server in %s', (zone) => {
  afterEach(() => {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
  });

  it.each([
    // Delhivery push sample (tracking-via-push-api-webhook)
    ['2019-01-09T17:10:42.767', '2019-01-09T11:40:42.767Z'],
    ['2019-01-09T17:10:42', '2019-01-09T11:40:42.000Z'],
    ['2019-01-09T17:10:42.767123', '2019-01-09T11:40:42.767Z'],
    ['2019-01-09 17:10:42.5', '2019-01-09T11:40:42.500Z'],
    // Shiprocket push sample: `current_timestamp` and `scans[].date`
    ['23 05 2023 11:43:52', '2023-05-23T06:13:52.000Z'],
    ['2023-05-19 11:59:16', '2023-05-19T06:29:16.000Z'],
    // Text dates without a zone
    ['24 Jul 2019, 11:11 AM', '2019-07-24T05:41:00.000Z'],
    // An explicit zone always wins
    ['2019-01-09T17:10:42.767Z', '2019-01-09T17:10:42.767Z'],
    ['2019-01-09T17:10:42+05:30', '2019-01-09T11:40:42.000Z'],
    ['2019-01-09T17:10:42+0000', '2019-01-09T17:10:42.000Z']
  ])('reads %s', (raw, expected) => {
    process.env.TZ = zone;
    expect(parseCourierTime(raw)).toBe(expected);
  });

  it.each(['', 'not a date', '2019-13-45T99:99:99', null, 5])('rejects %s', (raw) => {
    process.env.TZ = zone;
    expect(parseCourierTime(raw)).toBeNull();
  });
});
