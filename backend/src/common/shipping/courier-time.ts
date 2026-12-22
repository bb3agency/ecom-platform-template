/** `2019-01-09T17:10:42.767`, `2019-01-09 17:10:42`, `2019-01-09 17:10`, `2019-01-09`. */
const ISO_LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?)?$/;
/** Shiprocket `current_timestamp`: `23 05 2023 11:43:52`. */
const DAY_FIRST = /^(\d{2}) (\d{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2})$/;
/** A time followed by an explicit zone: `...Z`, `... GMT`, `...+05:30`, `...+0530`. */
const HAS_ZONE = /\d{2}:\d{2}.*(?:z|gmt|utc|[+-]\d{2}:?\d{2})$/i;

/**
 * Reads a time a courier sent, as ISO in UTC. Null when it is not a time.
 *
 * Delhivery and Shiprocket write Indian time without saying so. `new Date()` reads such a text
 * in the server's own zone, so on a UTC server every scan was 5h30 in the future. A text without
 * a zone is therefore always IST, whatever the server runs on.
 */
export function parseCourierTime(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  const text = raw.trim();
  const iso = ISO_LOCAL.exec(text);
  const dayFirst = iso ? null : DAY_FIRST.exec(text);
  let parsed: Date;
  if (iso) {
    const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = '0'] = iso;
    parsed = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}.${fraction.padEnd(3, '0')}+05:30`);
  } else if (dayFirst) {
    const [, day, month, year, hour, minute, second] = dayFirst;
    parsed = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}+05:30`);
  } else if (Number.isNaN(Date.parse(text))) {
    return null;
  } else {
    parsed = new Date(HAS_ZONE.test(text) ? text : `${text} GMT+0530`);
  }
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}
