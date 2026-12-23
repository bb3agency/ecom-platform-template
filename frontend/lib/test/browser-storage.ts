/** In-memory localStorage for stores that persist. Import after mini-dom and before any store. */
const saved = new Map<string, string>();

export const browserStorage = {
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => void saved.set(key, value),
  removeItem: (key: string) => void saved.delete(key),
};

Object.defineProperty(globalThis, "localStorage", { value: browserStorage, configurable: true });
if (typeof window !== "undefined") Object.assign(window, { localStorage: browserStorage });
