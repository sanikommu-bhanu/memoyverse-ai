/**
 * Queue semantics.
 *
 * These are the properties that make background processing safe on a platform
 * that can kill a worker at any moment: a document is claimed by exactly one
 * worker, a dead worker's claim expires rather than stranding the document, a
 * failure backs off instead of spinning, and one user's queue is invisible to
 * another's.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_ATTEMPTS,
  backoffMs,
  claimNext,
  enqueue,
  isPending,
  queueStatus,
  releaseClaim,
  scheduleRetry,
} from "@/lib/knowledge/jobs";
import { createQueuedDocument } from "@/lib/knowledge/pipeline";
import { getDocument, patchDocument, wipeKnowledge } from "@/lib/knowledge/store";
import { drainForUser } from "@/lib/knowledge/worker";
import { CERTIFICATE, RESUME } from "./fixtures";
import type { KnowledgeDocument } from "@/lib/knowledge/types";

const A = "jobs-user-a";
const B = "jobs-user-b";

async function queueDoc(uid: string, id: string): Promise<KnowledgeDocument> {
  return createQueuedDocument(uid, {
    docId: id,
    fileName: `${id}.pdf`,
    mime: "application/pdf",
    sourceType: "upload",
    fileUrl: `https://example.invalid/${id}.pdf`,
  });
}

beforeEach(async () => {
  await wipeKnowledge(A);
  await wipeKnowledge(B);
});

describe("claiming", () => {
  it("hands a queued document to exactly one worker", async () => {
    await queueDoc(A, "d1");

    const first = await claimNext(A, "worker-1");
    expect(first?.doc.id).toBe("d1");

    // The document is leased, so a second worker must not also get it —
    // otherwise the same analysis is paid for twice and the entity merge races.
    const second = await claimNext(A, "worker-2");
    expect(second, "a leased document must not be claimable").toBeNull();
  });

  it("returns null when there is nothing to do", async () => {
    expect(await claimNext(A, "worker-1")).toBeNull();
  });

  it("makes a document claimable again once its lease expires", async () => {
    await queueDoc(A, "d1");
    await claimNext(A, "worker-1");

    // Simulates a worker that was torn down mid-flight: the lease is in the
    // past and nobody ever released it.
    await patchDocument(A, "d1", { leaseUntil: new Date(Date.now() - 1000).toISOString() });

    const recovered = await claimNext(A, "worker-2");
    expect(recovered?.doc.id, "an expired lease must not strand the document").toBe("d1");
  });

  it("releases a claim so the document leaves the queue", async () => {
    await queueDoc(A, "d1");
    await claimNext(A, "worker-1");
    await releaseClaim(A, "d1");

    const doc = await getDocument(A, "d1");
    expect(doc?.leaseUntil).toBeFalsy();
  });
});

describe("retries", () => {
  it("backs off exponentially", () => {
    expect(backoffMs(1)).toBe(15_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(240_000);
    // Bounded, so a persistently failing provider is not retried a day later.
    expect(backoffMs(99)).toBeLessThanOrEqual(15 * 60_000);
  });

  it("does not re-claim a document before its backoff has elapsed", async () => {
    await queueDoc(A, "d1");
    await claimNext(A, "worker-1");
    await patchDocument(A, "d1", { attempts: 1 });
    await scheduleRetry(A, "d1", "provider timed out");

    expect(await claimNext(A, "worker-2"), "backoff must be respected").toBeNull();

    // Once the backoff window passes it becomes eligible again.
    await patchDocument(A, "d1", { nextAttemptAt: new Date(Date.now() - 1000).toISOString() });
    expect((await claimNext(A, "worker-2"))?.doc.id).toBe("d1");
  });

  it("gives up after the attempt limit and records the error", async () => {
    await queueDoc(A, "d1");
    await patchDocument(A, "d1", { attempts: MAX_ATTEMPTS });
    await scheduleRetry(A, "d1", "extraction failed every time");

    const doc = await getDocument(A, "d1");
    expect(doc?.stage).toBe("failed");
    expect(doc?.error).toContain("extraction failed");
    expect(doc?.leaseUntil, "a dead document must not hold a lease").toBeFalsy();
    expect(await claimNext(A, "worker-1"), "a failed document is not retried forever").toBeNull();
  });
});

describe("queue visibility", () => {
  it("reports pending, processing and completed separately", async () => {
    await queueDoc(A, "d1");
    await queueDoc(A, "d2");

    let status = await queueStatus(A);
    expect(status.pending).toBe(2);
    expect(status.processing).toBe(0);

    await claimNext(A, "worker-1");
    status = await queueStatus(A);
    expect(status.processing, "a leased document is processing, not pending").toBe(1);
    expect(status.pending).toBe(1);
  });

  it("treats every unfinished stage as pending work", async () => {
    const doc = await queueDoc(A, "d1");
    expect(isPending(doc)).toBe(true);
    expect(isPending({ ...doc, stage: "embedding" })).toBe(true);
    expect(isPending({ ...doc, stage: "completed" })).toBe(false);
    expect(isPending({ ...doc, stage: "failed" })).toBe(false);
  });
});

describe("queue isolation", () => {
  it("never hands one user's document to a worker draining another user", async () => {
    await queueDoc(A, "a1");
    await queueDoc(B, "b1");

    const forB = await claimNext(B, "worker-1");
    expect(forB?.doc.id).toBe("b1");

    const forA = await claimNext(A, "worker-2");
    expect(forA?.doc.id).toBe("a1");

    // And B's queue is unaffected by A's backlog.
    await enqueue(A, "a1");
    expect((await queueStatus(B)).pending + (await queueStatus(B)).processing).toBe(1);
  });
});

describe("draining", () => {
  it("processes a queued document through to completed", async () => {
    // Seeded with text already extracted, so the worker resumes from analysis
    // and the run stays offline and deterministic.
    await queueDoc(A, "d1");
    await patchDocument(A, "d1", {
      rawText: RESUME,
      rawTextLength: RESUME.length,
      flags: { textExtracted: true, structured: false, embedded: false, indexed: false },
    });

    const result = await drainForUser(A, { budgetMs: 60_000 });

    expect(result.claimed).toBe(1);
    expect(result.completed).toBe(1);
    expect(result.failed).toBe(0);

    const doc = await getDocument(A, "d1");
    expect(doc?.stage).toBe("completed");
    expect(doc?.leaseUntil, "a finished document must not hold a lease").toBeFalsy();
    expect(doc?.entityCount ?? 0).toBeGreaterThan(0);
  });

  it("does nothing when the queue is empty", async () => {
    const result = await drainForUser(A, { budgetMs: 10_000 });
    expect(result.claimed).toBe(0);
    expect(result.completed).toBe(0);
  });

  it("schedules a retry when a document cannot be read back", async () => {
    // Queued with a fileUrl that does not resolve — the shape of a storage
    // outage. The document must survive as retryable, not vanish.
    await queueDoc(A, "d1");

    const result = await drainForUser(A, { budgetMs: 60_000 });
    expect(result.claimed).toBe(1);
    expect(result.failed).toBe(1);

    const doc = await getDocument(A, "d1");
    expect(doc?.error, "the reason must be recorded").toBeTruthy();
    expect(doc?.leaseUntil, "a failed attempt must release its lease").toBeFalsy();
    expect(doc?.nextAttemptAt, "a retry must be scheduled").toBeTruthy();
  });

  it("never processes one user's queue while draining another's", async () => {
    await queueDoc(A, "a1");
    await patchDocument(A, "a1", {
      rawText: RESUME, rawTextLength: RESUME.length,
      flags: { textExtracted: true, structured: false, embedded: false, indexed: false },
    });
    await queueDoc(B, "b1");
    await patchDocument(B, "b1", {
      rawText: CERTIFICATE, rawTextLength: CERTIFICATE.length,
      flags: { textExtracted: true, structured: false, embedded: false, indexed: false },
    });

    const result = await drainForUser(B, { budgetMs: 60_000 });

    expect(result.documents.map((d) => d.id)).toEqual(["b1"]);
    expect((await getDocument(A, "a1"))?.stage, "A's document must be untouched").not.toBe("completed");
  });

  it("stops at the document limit and reports that more remains", async () => {
    for (const id of ["d1", "d2", "d3"]) {
      await queueDoc(A, id);
      await patchDocument(A, id, {
        rawText: RESUME, rawTextLength: RESUME.length,
        flags: { textExtracted: true, structured: false, embedded: false, indexed: false },
      });
    }

    const result = await drainForUser(A, { budgetMs: 120_000, maxDocuments: 2 });
    expect(result.claimed).toBe(2);
    expect(result.more, "the caller must be told to come back").toBe(true);
  });
});
