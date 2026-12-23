/**
 * Reads a number setting. An empty or unreadable value counts as not set: `Number('')` is 0 and
 * `Number('20m')` is not a number, and neither is what somebody meant to configure.
 *
 * @param raw - The setting as text.
 * @param fallback - Used when the setting is empty, unreadable, negative or 0.
 * @param options - `zeroAllowed`: 0 has a meaning of its own for this setting.
 */
export function positiveNumberOr(
  raw: string | undefined,
  fallback: number,
  options: { zeroAllowed?: boolean } = {}
): number {
  const text = raw?.trim();
  const parsed = Number(text);
  if (!text || !Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed > 0 || options.zeroAllowed ? parsed : fallback;
}
