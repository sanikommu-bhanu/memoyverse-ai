/**
 * Document listing and deletion.
 *
 * Deletion cascades: removing a document also removes its chunks and its
 * provenance from every entity and relation it evidenced, deleting any that are
 * left with no remaining source. Keeping an unsourced skill in the graph would
 * leave a claim on the user's resume that no document supports, which is the
 * one thing this system must never do.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUid, isUidError } from "@/lib/authGuard";
import {
  deleteDocumentCascade,
  listDocuments,
  listEntities,
  wipeKnowledge,
} from "@/lib/knowledge/store";
import { indexEntitiesByDocument, toClientDocument } from "@/lib/knowledge/present";
import { documentStats } from "@/lib/knowledge/profile";
import { wipeAll } from "@/lib/hybridStore";

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  try {
    const [documents, entities] = await Promise.all([listDocuments(uid), listEntities(uid)]);
    const byDoc = indexEntitiesByDocument(entities);

    return NextResponse.json({
      docs: documents.map((d) => toClientDocument(d, byDoc.get(d.id) ?? [])),
      stats: documentStats(documents),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to load documents" },
      { status: 500 },
    );
  }
}

export async function DELETE(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const body = await req.json().catch(() => null);
  const id = body?.id;
  if (!id || typeof id !== "string") {
    return NextResponse.json({ error: "No document id provided" }, { status: 400 });
  }

  try {
    if (id === "__ALL__") {
      // "Delete everything" means everything: the knowledge base, and the
      // conversation and notifications that reference it.
      await wipeKnowledge(uid);
      await wipeAll(uid).catch(() => {});
      return NextResponse.json({ ok: true, wiped: true });
    }
    await deleteDocumentCascade(uid, id);
    return NextResponse.json({ ok: true });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Delete failed" },
      { status: 500 },
    );
  }
}
