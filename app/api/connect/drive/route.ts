import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/store";
import { driveFetch } from "@/lib/oauth";
import { analyzeDoc } from "@/lib/analyze";
import { MemDoc } from "@/lib/types";
import { addDoc } from "@/lib/hybridStore";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";
import { toClientDoc } from "@/lib/sanitize";

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "connect_drive", 10, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;
  const token = db.getTokens().google;
  if (!token) return NextResponse.json({ error: "Google Drive not connected" }, { status: 401 });
  try {
    const data = await driveFetch(
      "/drive/v3/files?pageSize=20&fields=files(id,name,mimeType,description,createdTime,modifiedTime)&q=trashed=false",
      token
    );
    const files = data.files || [];
    const imported: MemDoc[] = [];
    for (const f of files.slice(0, 10)) {
      const rawText = `Google Drive File: ${f.name}
Type: ${f.mimeType}
Description: ${f.description || ""}
Created: ${f.createdTime?.slice(0, 10)}
Modified: ${f.modifiedTime?.slice(0, 10)}`;
      const analysis = await analyzeDoc(rawText, f.name);
      const doc: MemDoc = {
        id: `drive_${f.id}`, title: f.name, cat: analysis.cat,
        fileName: `${f.name} (Drive)`, mime: f.mimeType, rawText,
        summary: analysis.summary, entities: analysis.entities,
        year: f.createdTime?.slice(0, 4) || String(new Date().getFullYear()),
        confidence: 80, embedding: analysis.embedding,
        embeddingSource: analysis.embeddingSource, embeddingDim: analysis.embeddingDim,
        chunks: analysis.chunks,
        uploadedAt: new Date().toISOString(), source: "drive",
      };
      await addDoc(doc, uid);
      imported.push(doc);
    }
    if (imported.length > 0) {
      await notifyUser(uid, "Google Drive Imported", `${imported.length} files were imported from Drive.`, "upload").catch(() => {});
    }
    return NextResponse.json({ ok: true, count: imported.length, docs: imported.map(toClientDoc) });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 });
  }
}
