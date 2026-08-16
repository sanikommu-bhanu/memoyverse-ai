/**
 * Search across the whole knowledge base.
 *
 * Answers both "which document mentions X" and "what do I know about X" from
 * one query, because those are the same question to a user. Results carry the
 * matched entities and the excerpt that matched, so a hit is explainable rather
 * than just ranked.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { retrieveEvidence } from "@/lib/knowledge/query";
import { listDocuments, listEntities } from "@/lib/knowledge/store";
import { indexEntitiesByDocument, toClientDocument } from "@/lib/knowledge/present";
import type { Entity } from "@/lib/knowledge/types";

const MAX_QUERY_LEN = 400;

function summarize(entity: Entity) {
  return {
    id: entity.id,
    type: entity.type,
    ...(entity.subtype ? { subtype: entity.subtype } : {}),
    name: entity.name,
    attributes: entity.attributes,
    evidenceCount: new Set(entity.sources.map((s) => s.docId)).size,
    sourceTitles: [...new Set(entity.sources.map((s) => s.docTitle))],
  };
}

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "search", 90, 5 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const params = new URL(req.url).searchParams;
  const q = (params.get("q") ?? "").trim().slice(0, MAX_QUERY_LEN);
  const cat = params.get("cat") ?? "All";

  try {
    const [documents, entities] = await Promise.all([listDocuments(uid), listEntities(uid)]);
    const byDoc = indexEntitiesByDocument(entities);
    const clientDocs = documents.map((d) => toClientDocument(d, byDoc.get(d.id) ?? []));

    // ─── Empty query: browse mode ──────────────────────────────────────────
    if (!q) {
      const list = cat === "All" ? clientDocs : clientDocs.filter((d) => d.cat === cat);
      return NextResponse.json({
        results: list.map((doc) => ({ doc, score: 1 })),
        entities: [],
        needsReembed: 0,
        total: list.length,
      });
    }

    const bundle = await retrieveEvidence(uid, q, { topChunks: 30 });

    // Best chunk score per document, plus a floor for documents that evidenced
    // a matched entity — those are direct hits even when their wording differs
    // from the query.
    const scores = new Map<string, { score: number; excerpt?: string; section?: string }>();
    for (const hit of bundle.chunkHits) {
      const prev = scores.get(hit.chunk.docId);
      if (!prev || hit.score > prev.score) {
        scores.set(hit.chunk.docId, {
          score: hit.score,
          excerpt: hit.chunk.text.slice(0, 320),
          ...(hit.chunk.section ? { section: hit.chunk.section } : {}),
        });
      }
    }
    for (const entity of bundle.matchedEntities) {
      for (const source of entity.sources) {
        const prev = scores.get(source.docId);
        const score = Math.max(prev?.score ?? 0, 0.9);
        scores.set(source.docId, {
          score,
          excerpt: prev?.excerpt ?? source.quote,
          ...(prev?.section ? { section: prev.section } : {}),
        });
      }
    }

    const docById = new Map(clientDocs.map((d) => [d.id, d]));
    const results = [...scores.entries()]
      .map(([docId, v]) => {
        const doc = docById.get(docId);
        return doc ? { doc, score: v.score, excerpt: v.excerpt, section: v.section } : null;
      })
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .filter((r) => cat === "All" || r.doc.cat === cat)
      .sort((a, b) => b.score - a.score);

    return NextResponse.json({
      results,
      entities: bundle.matchedEntities.map(summarize),
      related: bundle.related.map((r) => ({
        ...summarize(r.entity),
        via: r.via.relation,
        viaName: r.via.otherName,
      })),
      needsReembed: bundle.skippedMismatch,
      total: results.length,
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Search failed" },
      { status: 500 },
    );
  }
}
