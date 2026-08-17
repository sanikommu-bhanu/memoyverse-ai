/**
 * The processing queue.
 *
 * A document that has not reached `completed` or `failed` *is* the job. There
 * is no separate queue collection, because two records describing the same work
 * eventually disagree — a job row saying "pending" beside a document saying
 * "completed" is a bug with no correct resolution.
 *
 * The design constraint is serverless. On Vercel a function may be frozen or
 * torn down the moment its response is written, so "respond, then keep working"
 * is not reliable and an in-memory queue does not survive at all. What does
 * survive is state in the database, so the queue is expressed entirely as
 * fields on the document:
 *
 *   queuedAt      waiting for a worker
 *   leaseUntil    a worker holds it until this time
 *   nextAttemptAt not eligible before this time (backoff after a failure)
 *
 * Claiming is a Firestore transaction, so two workers racing for the same
 * document produce exactly one winner. A worker that dies mid-flight leaves an
 * expiring lease rather than a stuck document: once it lapses the work is
 * claimable again, which makes crash recovery automatic instead of manual.
 */
import { adminDB, isAdminConfigured } from "../firebaseAdmin";
import { getDocument, listDocuments, patchDocument } from "./store";
import type { KnowledgeDocument, ProcessingStage } from "./types";

/**
 * How long a worker may hold a document. Longer than the slowest observed
 * analysis (~137s measured) with room to spare, because a lease that expires
 * while the work is still running would let a second worker start the same
 * document. Shorter than a serverless function's own ceiling, so a lease
 * outlives at most one dead invocation.
 */
export const LEASE_MS = 5 * 60_000;

/** Attempts before a document is left failed for the user to retry by hand. */
export const MAX_ATTEMPTS = 3;

/** Stages that mean "there is still work to do". */
const PENDING_STAGES: ProcessingStage[] = [
  "uploaded", "extracting", "analyzing", "structuring", "embedding", "indexing",
];

export function isPending(doc: KnowledgeDocument): boolean {
  return PENDING_STAGES.includes(doc.stage);
}

/** Exponential backoff: 15s, 60s, 240s. Keeps a failing provider from being hammered. */
export function backoffMs(attempts: number): number {
  return Math.min(15_000 * 4 ** Math.max(0, attempts - 1), 15 * 60_000);
}

function firestore() {
  return isAdminConfigured() ? adminDB() : null;
}

function docRef(uid: string, docId: string) {
  const db = adminDB();
  if (!db) throw new Error("Firestore is not available");
  return db.collection("users").doc(uid).collection("documents").doc(docId);
}

/** Whether this document is free to be picked up right now. */
function claimable(doc: KnowledgeDocument, now: number): boolean {
  if (!isPending(doc)) return false;
  if (doc.leaseUntil && Date.parse(doc.leaseUntil) > now) return false;
  if (doc.nextAttemptAt && Date.parse(doc.nextAttemptAt) > now) return false;
  if ((doc.attempts ?? 0) > MAX_ATTEMPTS) return false;
  return true;
}

// ─── Enqueue ─────────────────────────────────────────────────────────────────

/**
 * Marks a stored document as waiting for a worker. Called by the upload route
 * after the bytes are safe, which is what lets it answer immediately.
 */
export async function enqueue(uid: string, docId: string): Promise<void> {
  await patchDocument(uid, docId, {
    queuedAt: new Date().toISOString(),
    stage: "uploaded",
    stageMessage: "Queued for analysis",
    leaseUntil: "",
    nextAttemptAt: "",
  });
}

// ─── Claim ───────────────────────────────────────────────────────────────────

export interface Claim {
  doc: KnowledgeDocument;
  owner: string;
}

/**
 * Atomically claims one document belonging to `uid`.
 *
 * The read-then-write runs inside a Firestore transaction so the lease check
 * and the lease write cannot be interleaved by another worker. Without that,
 * two invocations both see an unleased document and both process it — paying
 * twice for the same analysis and racing on the entity merge.
 */
export async function claimNext(uid: string, owner: string): Promise<Claim | null> {
  const now = Date.now();
  const db = firestore();

  // ── Local backend: no transactions, and no concurrency to defend against ──
  if (!db) {
    const candidates = (await listDocuments(uid)).filter((d) => claimable(d, now));
    const doc = candidates.sort((a, b) => (a.uploadedAt < b.uploadedAt ? -1 : 1))[0];
    if (!doc) return null;
    await patchDocument(uid, doc.id, {
      leaseUntil: new Date(now + LEASE_MS).toISOString(),
      leaseOwner: owner,
    });
    return { doc, owner };
  }

  // ── Firestore: candidates first, then a transaction per candidate ─────────
  // Querying for pending documents and transacting on one at a time keeps the
  // transaction small; a transaction spanning the whole collection would
  // contend with every other worker for the same user.
  const snap = await db
    .collection("users").doc(uid).collection("documents")
    .where("stage", "in", PENDING_STAGES)
    .limit(10)
    .get();

  for (const candidate of snap.docs) {
    const claimed = await db.runTransaction(async (tx) => {
      const ref = docRef(uid, candidate.id);
      const fresh = await tx.get(ref);
      if (!fresh.exists) return null;
      const doc = fresh.data() as KnowledgeDocument;
      if (!claimable(doc, Date.now())) return null;
      tx.set(
        ref,
        {
          leaseUntil: new Date(Date.now() + LEASE_MS).toISOString(),
          leaseOwner: owner,
        },
        { merge: true },
      );
      return doc;
    });
    if (claimed) return { doc: claimed, owner };
  }

  return null;
}

// ─── Release ─────────────────────────────────────────────────────────────────

/** Clears the lease after a successful run. */
export async function releaseClaim(uid: string, docId: string): Promise<void> {
  await patchDocument(uid, docId, { leaseUntil: "", leaseOwner: "", queuedAt: "" });
}

/**
 * Records a failed attempt and schedules the retry.
 *
 * The document keeps whatever stages it already completed — the pipeline
 * resumes from the first incomplete one — so a retry is not a restart. After
 * the final attempt the lease is cleared and the document is left failed, with
 * its error visible, rather than being retried forever.
 */
export async function scheduleRetry(uid: string, docId: string, error: string): Promise<void> {
  const doc = await getDocument(uid, docId);
  const attempts = doc?.attempts ?? 1;

  if (attempts >= MAX_ATTEMPTS) {
    await patchDocument(uid, docId, {
      stage: "failed",
      stageMessage: `Failed after ${attempts} attempts`,
      error,
      leaseUntil: "",
      leaseOwner: "",
      queuedAt: "",
      nextAttemptAt: "",
    });
    return;
  }

  await patchDocument(uid, docId, {
    leaseUntil: "",
    leaseOwner: "",
    error,
    stageMessage: `Retrying after an error (attempt ${attempts + 1} of ${MAX_ATTEMPTS})`,
    nextAttemptAt: new Date(Date.now() + backoffMs(attempts)).toISOString(),
  });
}

// ─── Status ──────────────────────────────────────────────────────────────────

export interface QueueStatus {
  pending: number;
  processing: number;
  failed: number;
  completed: number;
}

/** What the user's queue looks like right now, for the upload screen. */
export async function queueStatus(uid: string): Promise<QueueStatus> {
  const docs = await listDocuments(uid);
  const now = Date.now();
  return {
    pending: docs.filter((d) => isPending(d) && !(d.leaseUntil && Date.parse(d.leaseUntil) > now)).length,
    processing: docs.filter((d) => isPending(d) && d.leaseUntil && Date.parse(d.leaseUntil) > now).length,
    failed: docs.filter((d) => d.stage === "failed").length,
    completed: docs.filter((d) => d.stage === "completed").length,
  };
}

/**
 * Users with claimable work, for the cron sweep.
 *
 * Requires a collection-group query, so it is Firestore-only; the local backend
 * has a single developer and the client's own drain call covers it.
 */
export async function usersWithPendingWork(limit = 25): Promise<string[]> {
  const db = firestore();
  if (!db) return [];
  const snap = await db
    .collectionGroup("documents")
    .where("stage", "in", PENDING_STAGES)
    .limit(limit * 4)
    .get();

  const uids = new Set<string>();
  const now = Date.now();
  for (const d of snap.docs) {
    const doc = d.data() as KnowledgeDocument;
    if (!claimable(doc, now)) continue;
    // users/{uid}/documents/{docId}
    const uid = d.ref.parent.parent?.id;
    if (uid) uids.add(uid);
    if (uids.size >= limit) break;
  }
  return [...uids];
}
