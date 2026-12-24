/**
 * The fields of a settings form that differ from what was last loaded or saved. Sending only
 * these keeps an old open page from writing back a value another admin has changed since.
 */
export function changedFields<T extends object>(saved: T, form: T): Partial<T> {
  const changed: Partial<T> = {};
  for (const key of Object.keys(form) as (keyof T)[]) {
    if (JSON.stringify(form[key]) !== JSON.stringify(saved[key])) changed[key] = form[key];
  }
  return changed;
}
