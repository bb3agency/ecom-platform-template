/**
 * localStorage for stores that persist. The browser may refuse it (storage full, switched off
 * in an app's web view, blocked by a setting). The store then works for this visit only,
 * instead of every change to it throwing.
 */
export const safeStorage = {
  getItem(name: string): string | null {
    try {
      return localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem(name: string, value: string): void {
    try {
      localStorage.setItem(name, value);
    } catch {
      // Not kept for the next visit.
    }
  },
  removeItem(name: string): void {
    try {
      localStorage.removeItem(name);
    } catch {
      // Nothing was kept.
    }
  },
};
