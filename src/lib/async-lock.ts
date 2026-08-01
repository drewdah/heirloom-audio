/**
 * Serialize async work by key within this process.
 *
 * Callers with the same key run one at a time, in the order they arrived;
 * different keys never block each other. This exists to make check-then-create
 * sequences (e.g. "does this Drive folder exist? no — create it") safe against
 * the concurrent callers this app actually has: a take backup and a cover
 * upload firing at the same moment against the same book.
 *
 * Scope is a single Node process, so it is a guard rail rather than a
 * distributed lock — callers that must survive multiple replicas should still
 * reconcile after the fact.
 */
const tails = new Map<string, Promise<void>>();

export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve();

  // Run once the predecessor settles, whichever way it settled — one caller's
  // failure must not deadlock everyone queued behind it.
  const result = prev.then(fn, fn);

  // The stored tail never rejects, so an unawaited failure can't surface as an
  // unhandled rejection just because someone else queued behind it.
  const tail = result.then(
    () => {},
    () => {}
  );
  tails.set(key, tail);

  // Drop the entry once nobody is queued behind this holder, so the map does
  // not grow without bound over the life of the process.
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });

  return result;
}

/** Number of keys currently held or queued. Exposed for tests. */
export function pendingLockCount(): number {
  return tails.size;
}
