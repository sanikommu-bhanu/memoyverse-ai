/**
 * Reprocessing — the recovery path.
 *
 * Handles both retrying a document that failed and re-analyzing documents
 * carried over from the previous version of the app. In both cases the stored
 * text is reused, so a retry costs one AI call rather than another OCR pass
 * over a scanned certificate.
 *
 * Like upload, progress is streamed: reprocessing a backlog can take minutes,
 * and a request that appears to hang is indistinguishable from one that died.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { reprocessDocument, type PipelineEvent } from "@/lib/knowledge/pipeline";
import { migrateLegacyDocuments, pendingReprocess } from "@/lib/knowledge/migrate";
import { toClientDocument } from "@/lib/knowledge/present";

export const maxDuration = 300;

/** Ceiling on one bulk run, so a large backlog cannot exceed the time budget. */
const MAX_BATCH = 15;

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "reprocess", 10, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const body = await req.json().catch(() => ({}));
  const singleId: string | undefined = typeof body?.id === "string" ? body.id : undefined;
  const includeMigration = body?.migrate !== false;

  // ─── Decide what to run ────────────────────────────────────────────────────
  let targets: string[];
  let migration: Awaited<ReturnType<typeof migrateLegacyDocuments>> | null = null;

  if (singleId) {
    targets = [singleId];
  } else {
    if (includeMigration) {
      try {
        migration = await migrateLegacyDocuments(uid);
      } catch (e) {
        // Migration is best-effort; a failure must not block reprocessing the
        // documents already in the new store.
        console.warn("[Reprocess] Legacy migration failed:", e);
      }
    }
    const pending = await pendingReprocess(uid);
    targets = pending.slice(0, MAX_BATCH).map((d) => d.id);
  }

  if (!targets.length) {
    return NextResponse.json({
      ok: true,
      processed: 0,
      message: "Nothing needs reprocessing.",
      ...(migration ? { migration } : {}),
    });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: unknown) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
        } catch {
          /* client disconnected — keep processing, stop reporting */
        }
      };

      send({ type: "start", total: targets.length, ...(migration ? { migration } : {}) });

      const results: { docId: string; stage: string; error?: string }[] = [];

      // Sequential on purpose: reprocessing is a background repair, and running
      // it concurrently would compete with interactive uploads for the same
      // rate-limited AI quota.
      for (const id of targets) {
        try {
          const { doc } = await reprocessDocument(uid, id, (event: PipelineEvent) => send(event));
          results.push({
            docId: id,
            stage: doc.stage,
            ...(doc.error ? { error: doc.error } : {}),
          });
          send({ type: "document", document: toClientDocument(doc) });
        } catch (e: unknown) {
          const error = e instanceof Error ? e.message : String(e);
          results.push({ docId: id, stage: "failed", error });
          send({ type: "error", docId: id, stage: "analyzing", error });
        }
      }

      send({
        type: "complete",
        processed: results.length,
        succeeded: results.filter((r) => r.stage === "completed").length,
        failed: results.filter((r) => r.stage !== "completed").length,
        results,
      });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}

/** Reports what would be reprocessed, without doing it. */
export async function GET(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "reprocess_status", 60, 5 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;

  try {
    const pending = await pendingReprocess(uidOrError);
    return NextResponse.json({
      pending: pending.length,
      documents: pending.map((d) => toClientDocument(d)),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to read reprocessing queue" },
      { status: 500 },
    );
  }
}
