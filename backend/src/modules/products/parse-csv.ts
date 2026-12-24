import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';

/**
 * Split CSV text into rows of trimmed cells.
 *
 * A cell that starts with a double quote runs to its closing quote and may contain commas, line
 * breaks and doubled quotes (`""` for one `"`). A quote inside an unquoted cell is ordinary text.
 *
 * @param text - Raw file content; a leading byte-order mark is ignored.
 * @returns One array of cells per row, without blank lines.
 * @throws 400 when a quoted cell is never closed.
 */
export function parseCsv(text: string): string[][] {
  const input = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  const endRow = (): void => {
    row.push(cell.trim());
    cell = '';
    if (row.length > 1 || row[0] !== '') {
      rows.push(row);
    }
    row = [];
  };

  for (let index = 0; index < input.length; index += 1) {
    const char = input.charAt(index);
    if (quoted) {
      if (char !== '"') {
        cell += char;
      } else if (input.charAt(index + 1) === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = false;
      }
    } else if (char === '"' && cell.trim() === '') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (char === '\n') {
      endRow();
    } else {
      cell += char;
    }
  }

  if (quoted) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'CSV has a quoted cell that is never closed', 400);
  }
  endRow();
  return rows;
}
