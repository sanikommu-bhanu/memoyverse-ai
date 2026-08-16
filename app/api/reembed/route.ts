/**
 * Re-embedding.
 *
 * Chunks embedded by the local fallback and chunks embedded by Cohere live in
 * different vector spaces with different dimensions, so they cannot be compared
 * — the search path skips mismatched chunks rather than returning meaningless
 * similarity scores. Documents ingested before an API key was configured are
 * therefore invisible to semantic search until they are re-embedded.
 *
 * This route fixes that in place: it re-embeds only the affected chunks,
 * leaving extracted entities, relations and provenance untouched. A full
 * reprocess would redo the AI extraction and cost far more for no benefit,
 * since only the vectors are stale.
 */
import { NextRequest, NextResponse } from "next/server";
import { hasKey, embedBatch } from "@/lib/cohere";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";
import { listChunks, patchDocument, putChunks } from "@/lib/knowledge/store";
import type { KnowledgeChunk } from "@/lib/knowledge/types";

export const maxDuration = 300;

/** Chunks re-embedded per request, bounding the time and API budget. */
const MAX_CHUNKS_PER_RUN = 300;

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "reembed", 5, 30 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  if (!hasKey()) {
    return NextResponse.json(
      {
        error:
          "No AI provider is configured, so there is nothing better to re-embed with. Set COHERE_API_KEY and try again.",
      },
      { status: 400 },
    );
  }

  try {
    const all = await listChunks(uid);
    const stale = all.filter((c) => c.embeddingSource !== "cohere");

    if (!stale.length) {
      return NextResponse.json({
        ok: true,
        reembedded: 0,
        remaining: 0,
        message: `All ${all.length} chunk${all.length === 1 ? " is" : "s are"} already embedded with the current provider.`,
      });
    }

    const batch = stale.slice(0, MAX_CHUNKS_PER_RUN);
    const { values, source, dim } = await embedBatch(batch.map((c) => c.text));

    if (source !== "cohere") {
      // The provider was configured but the call still fell back locally —
      // writing these would leave the chunks exactly as stale as before.
      return NextResponse.json(
        {
          error:
            "The embedding provider is configured but did not respond. No chunks were changed; try again shortly.",
          retryable: true,
        },
        { status: 502 },
      );
    }
    if (values.length !== batch.length) {
      return NextResponse.json(
        { error: `Provider returned ${values.length} vectors for ${batch.length} chunks.` },
        { status: 502 },
      );
    }

    const updated: KnowledgeChunk[] = batch.map((chunk, i) => ({
      ...chunk,
      embedding: values[i],
      embeddingSource: source,
      embeddingDim: dim,
    }));
    await putChunks(uid, updated);

    // Documents whose chunks are now all current are marked indexed again.
    const touchedDocs = [...new Set(updated.map((c) => c.docId))];
    const stillStale = new Set(stale.slice(MAX_CHUNKS_PER_RUN).map((c) => c.docId));
    for (const docId of touchedDocs) {
      if (stillStale.has(docId)) continue;
      await patchDocument(uid, docId, {
        flags: { textExtracted: true, structured: true, embedded: true, indexed: true },
      }).catch(() => {});
    }

    const remaining = stale.length - batch.length;
    const message = `Re-embedded ${updated.length} chunk${updated.length === 1 ? "" : "s"} across ${touchedDocs.length} document${touchedDocs.length === 1 ? "" : "s"}.${
      remaining ? ` ${remaining} still to go — run it again.` : ""
    }`;

    await notifyUser(uid, "Re-embedding complete", message, "ai").catch(() => {});

    return NextResponse.json({ ok: true, reembedded: updated.length, remaining, message });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Re-embedding failed" },
      { status: 500 },
    );
  }
}

/** Reports how many chunks are stale, so the UI can show the action's value. */
export async function GET(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "reembed_status", 60, 5 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  try {
    const all = await listChunks(uidOrError);
    const stale = all.filter((c) => c.embeddingSource !== "cohere");
    return NextResponse.json({
      total: all.length,
      stale: stale.length,
      documents: [...new Set(stale.map((c) => c.docId))].length,
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to read embedding status" },
      { status: 500 },
    );
  }
}
