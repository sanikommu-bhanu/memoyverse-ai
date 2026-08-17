/**
 * The Firestore transaction path in claimNext.
 *
 * This is the one branch that cannot be exercised by the local backend: the
 * local store has no transactions and no concurrency to defend against, so
 * every other test proves the *logic* while leaving the actual
 * `runTransaction` call unexecuted. What it guarantees — that two workers
 * racing for one document produce exactly one winner — is the property the
 * whole background pipeline rests on, so it should not ship on reasoning alone.
 *
 * It therefore runs against a real project, under a synthetic uid, and deletes
 * everything it wrote in a `finally` block. Run explicitly:
 *
 *   npx vitest run --config harness/vitest.firestore.config.ts
 *
 * `node harness/cleanup-firestore.js` removes anything a crash leaves behind.
 */
import { describe, it, expect } from "vitest";
import { claimNext, queueStatus, releaseClaim } from "../lib/knowledge/jobs";
import { createQueuedDocument } from "../lib/knowledge/pipeline";
import { getDocument, patchDocument, wipeKnowledge } from "../lib/knowledge/store";
import { isAdminConfigured, adminDB } from "../lib/firebaseAdmin";

const UID = "txn-harness";

/** The inverse of the other harnesses: this one is pointless without Firestore. */
if (!isAdminConfigured()) {
  throw new Error(
    "This harness requires Firebase Admin credentials — it exists to exercise the Firestore transaction path.",
  );
}

function queue(id: string) {
  return createQueuedDocument(UID, {
    docId: id,
    fileName: `${id}.pdf`,
    mime: "application/pdf",
    sourceType: "upload",
    fileUrl: `https://example.invalid/${id}.pdf`,
  });
}

describe("Firestore claim transaction", () => {
  it("gives one document to exactly one of several racing workers", async () => {
    expect(adminDB(), "Firestore must be reachable").not.toBeNull();

    try {
      await wipeKnowledge(UID);
      await queue("txn1");

      // Five workers, one document, all launched together. Without the
      // transaction each would read an unleased document and all five would
      // process it — five paid analyses and a racing entity merge.
      const workers = ["w1", "w2", "w3", "w4", "w5"];
      const results = await Promise.all(workers.map((w) => claimNext(UID, w)));

      const winners = results.filter((r) => r !== null);
      console.log(`\n5 concurrent claims on 1 document → ${winners.length} winner(s)`);
      for (const [i, r] of results.entries()) {
        console.log(`  ${workers[i]}: ${r ? `CLAIMED ${r.doc.id}` : "no claim"}`);
      }

      expect(winners, "exactly one worker may claim a document").toHaveLength(1);

      const stored = await getDocument(UID, "txn1");
      expect(stored?.leaseOwner, "the lease must name its holder").toBeTruthy();
      expect(workers).toContain(stored!.leaseOwner);
      console.log(`  lease held by: ${stored?.leaseOwner} until ${stored?.leaseUntil}`);

      // Status reflects the lease rather than guessing.
      const status = await queueStatus(UID);
      expect(status.processing).toBe(1);
      expect(status.pending).toBe(0);
    } finally {
      await wipeKnowledge(UID).catch(() => {});
    }
  });

  it("distributes several documents without handing one out twice", async () => {
    try {
      await wipeKnowledge(UID);
      for (const id of ["a", "b", "c"]) await queue(id);

      // Nine workers, three documents: every document claimed once, no more.
      const results = await Promise.all(
        Array.from({ length: 9 }, (_, i) => claimNext(UID, `w${i}`)),
      );
      const claimedIds = results.filter((r) => r !== null).map((r) => r!.doc.id);

      console.log(`\n9 concurrent claims on 3 documents → claimed: [${claimedIds.join(", ")}]`);
      expect(claimedIds).toHaveLength(3);
      expect(new Set(claimedIds).size, "no document may be claimed twice").toBe(3);
    } finally {
      await wipeKnowledge(UID).catch(() => {});
    }
  });

  it("recovers a document whose worker died holding the lease", async () => {
    try {
      await wipeKnowledge(UID);
      await queue("orphan");

      const first = await claimNext(UID, "doomed-worker");
      expect(first).not.toBeNull();
      expect(await claimNext(UID, "other"), "still leased").toBeNull();

      // The worker is gone and never released. Only the lease's expiry can
      // return this document to the queue.
      await patchDocument(UID, "orphan", {
        leaseUntil: new Date(Date.now() - 1000).toISOString(),
      });

      const recovered = await claimNext(UID, "rescuer");
      console.log(`\nexpired lease → reclaimed by ${recovered?.doc.id ? "rescuer" : "nobody"}`);
      expect(recovered?.doc.id, "an expired lease must not strand work").toBe("orphan");

      await releaseClaim(UID, "orphan");
      expect((await getDocument(UID, "orphan"))?.leaseUntil).toBeFalsy();
    } finally {
      await wipeKnowledge(UID).catch(() => {});
    }
  });
});
