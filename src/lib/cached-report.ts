export function cachedReport<Key, Data>(load: (key: Key) => Promise<Data>, ttlMs: number) {
  const entries = new Map<Key, { expires: number; result: Promise<Data> }>();
  return (key: Key) => {
    const existing = entries.get(key);
    if (existing && existing.expires > Date.now()) return existing.result;
    const entry = { expires: Infinity, result: load(key) };
    entries.set(key, entry);
    void entry.result.then(
      () => { entry.expires = Date.now() + ttlMs; },
      () => { entries.delete(key); },
    );
    return entry.result;
  };
}
