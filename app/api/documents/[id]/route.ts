/**
 * A single document with everything derived from it.
 *
 * Returns the entities the document produced together with the verbatim quote
 * that justified each one, so the detail view can answer "why does the system
 * think I know this?" with the sentence from the file rather than a confidence
 * score.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUid, isUidError } from "@/lib/authGuard";
import { getDocument, listEntities, listRelations } from "@/lib/knowledge/store";
import { toClientDocument, toClientEntity } from "@/lib/knowledge/present";

export async function GET(
  req: NextRequest,
  { params }: { params: { id: string } },
) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  try {
    const doc = await getDocument(uid, params.id);
    if (!doc) return NextResponse.json({ error: "Document not found" }, { status: 404 });

    const allEntities = await listEntities(uid);
    const fromThisDoc = allEntities.filter((e) => e.sources.some((s) => s.docId === params.id));

    const ids = new Set(fromThisDoc.map((e) => e.id));
    const relations = (await listRelations(uid)).filter(
      (r) => ids.has(r.fromId) && ids.has(r.toId),
    );

    return NextResponse.json({
      doc: toClientDocument(doc, fromThisDoc, { includeText: true }),
      entities: fromThisDoc.map(toClientEntity),
      relations: relations.map((r) => ({
        from: r.fromId,
        to: r.toId,
        type: r.type,
        weight: r.weight,
      })),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to load document" },
      { status: 500 },
    );
  }
}
