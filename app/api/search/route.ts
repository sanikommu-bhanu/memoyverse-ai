import { NextRequest, NextResponse } from "next/server";
import { semanticSearchWithMeta } from "@/lib/vector";
import { getDocs } from "@/lib/hybridStore";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { toClientDoc } from "@/lib/sanitize";

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "search", 60, 5 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;
  const sp = new URL(req.url).searchParams;
  const q = sp.get("q") || "";
  const cat = sp.get("cat") || "All";
  if (!q.trim()) {
    const docs = await getDocs(uid);
    const list = cat === "All" ? docs : docs.filter(d => d.cat === cat);
    return NextResponse.json({ results: list.map(d => ({ doc: toClientDoc(d), score: 1 })), needsReembed: 0 });
  }
  try {
    const { results, skippedMismatch } = await semanticSearchWithMeta(q, 20, cat === "All" ? undefined : cat, uid);
    const clientResults = results.map(r => ({ doc: toClientDoc(r.doc), score: r.score }));
    return NextResponse.json({ results: clientResults, needsReembed: skippedMismatch });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 });
  }
}
