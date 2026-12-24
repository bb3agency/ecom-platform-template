/**
 * The note as the admin typed it. The server adds "[admin:<id>]" to every stored note and
 * writes "Updated by admin" when there was none; neither belongs in the form or on screen.
 */
export function readAdminNote(stored: string | null | undefined): string {
  const note = (stored ?? "").replace(/(?:\s*\[admin:[^\]]*\])+\s*$/i, "").trim();
  return note === "Updated by admin" ? "" : note;
}
