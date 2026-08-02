import { NextRequest, NextResponse } from "next/server";
import { getDocs, addDoc } from "@/lib/hybridStore";
import { hasKey } from "@/lib/cohere";
import { embedDocument } from "@/lib/embedDoc";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";

export async function POST(req: NextRequest) {
  try {
    const uidOrError = await resolveUidLimited(req, "reembed", 5, 30 * 60_000);
    if (isUidError(uidOrError)) return uidOrError;
    const uid = uidOrError;
    if (!hasKey()) {
      return NextResponse.json({ error: "No Cohere API key configured. Cannot re-embed." }, { status: 400 });
    }

    const docs = await getDocs(uid);
    const localDocs = docs.filter(d => d.embeddingSource !== "cohere");

    if (localDocs.length === 0) {
      return NextResponse.json({ ok: true, message: "All documents are already embedded with Cohere." });
    }

    let successCount = 0;
    for (const doc of localDocs) {
      try {
        const result = await embedDocument(doc.rawText);
        if (result.embeddingSource === "cohere") {
          const updatedDoc = {
            ...doc,
            embedding: result.embedding,
            embeddingSource: result.embeddingSource,
            embeddingDim: result.embeddingDim,
            chunks: result.chunks,
          };
          await addDoc(updatedDoc, uid);
          successCount++;
        }
      } catch (e: any) {
        console.warn(`[Re-embed] Failed to re-embed doc ${doc.id}:`, e.message);
      }
    }

    const message = `Re-embedded ${successCount} out of ${localDocs.length} local documents.`;
    await notifyUser(uid, "Re-embedding Complete", message, "ai").catch(() => {});
    return NextResponse.json({ ok: true, message });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Re-embedding failed" }, { status: 500 });
  }
}
