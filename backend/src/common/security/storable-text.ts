/** The zero character and half of a character pair (`\p{Surrogate}` never matches a whole pair). */
const UNSTORABLE_CHARACTERS = /[\u0000\p{Surrogate}]/gu;

/**
 * The same value with every character that Postgres cannot store replaced by "\ufffd", in keys and
 * texts at any depth. For records we write about a request, which must not depend on its content.
 */
export function toStorableText<T>(value: T): T;
export function toStorableText(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(UNSTORABLE_CHARACTERS, '\ufffd');
  if (Array.isArray(value)) return value.map((entry: unknown) => toStorableText(entry));
  // Only plain objects: a Date or Prisma.JsonNull stays what it is.
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [toStorableText(key), toStorableText(entry)]));
}
