/**
 * The worker that drains the queue.
 *
 * Runs inside an ordinary request rather than a long-lived process, because on
 * serverless there is no long-lived process to run in. Each invocation claims
 * what it can inside a time budget, then returns; whatever is left stays
 * claimable for the next invocation. That makes progress incremental and
 * interruption harmless — a torn-down worker loses its lease, not its work.
 *
 * Three things make it safe to call from anywhere, as often as anyone likes:
 *
 *   - Claiming is atomic, so concurrent drains cannot process one document
 *     twice.
 *   - Documents keep their completed stages, so a retry resumes from the first
 *     incomplete stage rather than re-running analysis that already succeeded.
 *   - The budget is checked before starting each document, never mid-document,
 *     so a run is never abandoned halfway to save a few seconds.
 */
import { downloadAndExtract } from "../connectors/files";
import { ingestDocument, reprocessDocument } from "./pipeline";
import { claimNext, releaseClaim, scheduleRetry } from "./jobs";
import type { KnowledgeDocument } from "./types";

export interface DrainResult {
  claimed: number;
  completed: number;
  failed: number;
  /** True when work remains and the caller should drain again. */
  more: boolean;
  documents: { id: string; title: string; stage: string; error?: string }[];
}

export interface DrainOptions {
  /** Wall-clock ms this invocation may spend. Must fit the platform ceiling. */
  budgetMs?: number;
  /** Most documents to process in one invocation. */
  maxDocuments?: number;
  /**
   * Budget kept in reserve before starting another document.
   *
   * A rough estimate on purpose. Reserving the full lease instead would mean a
   * drain could never start work unless its budget exceeded the lease — which
   * silently disabled the 60s cron sweep entirely. Under-reserving is cheap
   * because leases make interruption safe: a worker killed mid-document loses
   * its claim, not its progress, and the document is retried from the first
   * incomplete stage.
   */
  perDocumentReserveMs?: number;
}

/** Identifies this invocation in the lease, so a stuck claim is traceable. */
function newOwner(): string {
  return `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Runs one document to completion.
 *
 * A document that already has its text is resumed from analysis — text
 * extraction is the expensive, non-deterministic stage (OCR on a scanned
 * certificate runs to tens of seconds) and repeating it after an unrelated
 * embedding failure would be pure waste. A document with no text yet is read
 * back from the stored original, which is why the upload route stores the bytes
 * before it answers.
 */
async function processOne(uid: string, doc: KnowledgeDocument): Promise<KnowledgeDocument> {
  if (doc.flags?.textExtracted && doc.rawText) {
    const { doc: out } = await reprocessDocument(uid, doc.id);
    return out;
  }

  if (!doc.fileUrl) {
    throw new Error(
      "The original file is not available on the server, so this document cannot be analyzed. Re-upload it.",
    );
  }

  const { doc: out } = await ingestDocument(uid, {
    docId: doc.id,
    fileName: doc.fileName,
    mime: doc.mime,
    sourceType: doc.sourceType,
    ...(doc.sourceUrl ? { sourceUrl: doc.sourceUrl } : {}),
    fileUrl: doc.fileUrl,
    ...(doc.contentHash ? { contentHash: doc.contentHash } : {}),
    getText: downloadAndExtract(doc.fileUrl, doc.fileName, doc.mime),
  });
  return out;
}

/**
 * Claims and processes queued documents for one user until the budget runs out.
 *
 * The budget is deliberately checked *before* claiming the next document: a
 * document is either processed fully or not started, never left half-analyzed
 * with a lease ticking down.
 */
export async function drainForUser(uid: string, opts: DrainOptions = {}): Promise<DrainResult> {
  const budgetMs = opts.budgetMs ?? 240_000;
  const maxDocuments = opts.maxDocuments ?? 5;
  // Never larger than the budget itself, or the first claim could not happen.
  const reserveMs = Math.min(opts.perDocumentReserveMs ?? 30_000, budgetMs);
  const deadline = Date.now() + budgetMs;
  const owner = newOwner();

  const result: DrainResult = {
    claimed: 0, completed: 0, failed: 0, more: false, documents: [],
  };

  while (result.claimed < maxDocuments) {
    // Checked before claiming, never mid-document: a document is either
    // started with a fair chance of finishing, or not started at all.
    if (Date.now() + reserveMs > deadline) {
      result.more = true;
      break;
    }

    const claim = await claimNext(uid, owner);
    if (!claim) break;
    result.claimed++;

    try {
      const processed = await processOne(uid, claim.doc);
      if (processed.stage === "completed") {
        result.completed++;
        await releaseClaim(uid, claim.doc.id);
      } else {
        // The pipeline recorded a stage failure. It is retryable, and whatever
        // stages already succeeded are kept.
        result.failed++;
        await scheduleRetry(uid, claim.doc.id, processed.error ?? "Processing failed");
      }
      result.documents.push({
        id: processed.id,
        title: processed.title,
        stage: processed.stage,
        ...(processed.error ? { error: processed.error } : {}),
      });
    } catch (e: unknown) {
      // A throw here is an unexpected failure (network, storage, a bug) rather
      // than a recorded stage failure. Same treatment: release, back off, retry.
      const error = e instanceof Error ? e.message : String(e);
      result.failed++;
      await scheduleRetry(uid, claim.doc.id, error);
      result.documents.push({
        id: claim.doc.id, title: claim.doc.title, stage: "failed", error,
      });
    }
  }

  // Anything still claimable means the caller should come back.
  if (!result.more && result.claimed >= maxDocuments) result.more = true;
  return result;
}
