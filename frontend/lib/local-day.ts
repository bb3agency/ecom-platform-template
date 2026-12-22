/**
 * Calendar days in the admin's own time zone, as YYYY-MM-DD picker values.
 *
 * Never use `toISOString().slice(0, 10)` for this: that is the UTC day, so in India it
 * is still yesterday until 05:30. `toIsoDateRange` (lib/admin-api.ts) turns these
 * values into the instants the API filters on.
 */
export function localDay(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Today and the `daysBack` days before it (0 = today only). */
export function localDaysBack(daysBack: number): { from: string; to: string } {
  const to = new Date();
  const from = new Date(to);
  from.setDate(from.getDate() - daysBack);
  return { from: localDay(from), to: localDay(to) };
}
