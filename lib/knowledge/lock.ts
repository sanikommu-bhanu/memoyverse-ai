/**
 * Per-user serialization for read-modify-write on the knowledge graph.
 *
 * Merging a document's extraction is a read-modify-write across the whole
 * entity set: load every entity, resolve the new ones against them, write back
 * the ones that changed. Two documents doing that concurrently both read the
 * pre-existing state, and whichever writes second overwrites the first's
 * provenance — so a batch upload silently loses evidence. Ingesting a resume
 * and a certificate together produced a "Python" entity sourced to one of them
 * instead of both.
 *
 * Bulk ingestion runs several documents at once inside a single request, so
 * serializing that section in-process removes the race for every case the
 * application actually creates: uploads, GitHub imports, drive imports and
 * reprocessing all funnel through one pipeline in one process.
 *
 * The residual case is two *separate* requests for the same user landing on two
 * server instances at the same moment — a second device uploading while the
 * first is still importing. That is not covered by an in-process lock and would
 * need a Firestore transaction spanning the entity collection. It is documented
 * in ARCHITECTURE.md rather than silently assumed away; the per-user rate limits
 * on the upload and import routes make it unlikely rather than impossible.
 */

/** Tail of the promise chain per key. Absent means the key is idle. */
const chains = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` with exclusive access for `key`, queueing behind any work already
 * holding it. Rejections do not break the chain — a failed document must not
 * deadlock every document behind it.
 */
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();

  const result = previous.then(fn, fn);

  // The chain tracks completion, not success, so one failure does not poison
  // the queue for subsequent callers.
  const chained = result.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, chained);

  // Release the map entry once this is the last queued item, so the map does
  // not grow without bound across many users.
  void chained.then(() => {
    if (chains.get(key) === chained) chains.delete(key);
  });

  return result;
}
