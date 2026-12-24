/** Same rule as the backend's `escapeCsvCell` (backend/src/common/security/csv-cell.ts). */
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/** First character of a CSV file: without it Excel does not read the file as UTF-8. */
export const CSV_BYTE_ORDER_MARK = "\uFEFF";

/** One quoted CSV cell. Text that a spreadsheet would calculate gets a leading quote mark, so it shows as typed. */
export function csvCell(value: string): string {
  const text = FORMULA_START.test(value) && !PLAIN_NUMBER.test(value) ? `'${value}` : value;
  return `"${text.replace(/"/g, '""')}"`;
}
