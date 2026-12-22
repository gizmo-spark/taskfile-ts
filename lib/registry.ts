/**
 * Generic registration primitive (ADR-023, open/closed): ordered registries as the ONLY way the
 * core discovers "known kinds". First match wins for predicate lookups; key lookups are O(1).
 * No core module hardcodes a dispatch chain — they consume registries built in extensions.ts,
 * and callers can extend or override via RunOptions.extensions without touching lib files.
 */
export type Registry<T> = {
  register: (entry: T, opts?: { first?: boolean }) => Registry<T>;
  find: (predicate: (entry: T) => boolean) => T | undefined;
  get: (key: string, keyOf: (entry: T) => string) => T | undefined;
  list: () => readonly T[];
  keys: (keyOf: (entry: T) => string) => string[];
};

/** ordered registry primitive: first-match-wins lookup shared by all dispatch tables */
export function createRegistry<T>(entries: T[] = []): Registry<T> {
  const items: T[] = [...entries];
  const self: Registry<T> = {
    register: (entry, opts) => { opts?.first ? items.unshift(entry) : items.push(entry); return self; },
    find: (predicate) => items.find(predicate),
    get: (key, keyOf) => items.find((e) => keyOf(e) === key),
    list: () => items,
    keys: (keyOf) => items.map(keyOf),
  };
  return self;
}

/** merge helper: defaults + overrides (override wins by key, else appended unless first:true) */
export function mergeRegistry<T>(base: readonly T[], overrides: readonly T[], keyOf: (e: T) => string): Registry<T> {
  const out = createRegistry<T>([...base]);
  for (const o of overrides) {
    const existing = out.get(keyOf(o), keyOf);
    if (existing) {
      const idx = out.list().indexOf(existing);
      out.register(o, { first: true });
      (out.list() as T[]).splice(idx, 1);
    } else {
      out.register(o);
    }
  }
  return out;
}

