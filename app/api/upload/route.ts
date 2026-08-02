import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import crypto from "crypto";
import { extractText } from "@/lib/extract";
import { analyzeDoc } from "@/lib/analyze";
import { addDoc, getDocs } from "@/lib/hybridStore";
import { adminStorage, isAdminConfigured } from "@/lib/firebaseAdmin";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";
import { toClientDoc } from "@/lib/sanitize";
import { MemDoc } from "@/lib/types";

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50MB — matches the limit advertised in the upload UI
const ALLOWED_EXTENSIONS = [
  ".pdf", ".docx", ".txt", ".md", ".csv", ".json", ".log", ".html",
  ".png", ".jpg", ".jpeg", ".webp", ".tiff", ".bmp",
];

export async function POST(req: NextRequest) {
  try {
    const uidOrError = await resolveUidLimited(req, "upload", 20, 10 * 60_000);
    if (isUidError(uidOrError)) return uidOrError;
    const uid = uidOrError;
    const fd = await req.formData();
    const file = fd.get("file") as File | null;
    if (!file) return NextResponse.json({ error: "No file provided" }, { status: 400 });

    const path = await import("path");
    const ext = path.extname(file.name).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      return NextResponse.json({
        error: `Unsupported file type "${ext || "unknown"}". Supported: ${ALLOWED_EXTENSIONS.join(", ")}`,
      }, { status: 400 });
    }
    if (file.size === 0) {
      return NextResponse.json({ error: "The file is empty." }, { status: 400 });
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json({
        error: `File too large (${(file.size / 1024 / 1024).toFixed(1)}MB). Max size is 50MB.`,
      }, { status: 413 });
    }

    const bytes = await file.arrayBuffer();
    const buf = Buffer.from(bytes);

    // Duplicate detection: same bytes already uploaded by this user → return
    // the existing document instead of creating a redundant copy.
    const contentHash = crypto.createHash("sha256").update(buf).digest("hex");
    const existing = (await getDocs(uid)).find(d => d.contentHash === contentHash);
    if (existing) {
      return NextResponse.json({ ok: true, duplicate: true, doc: toClientDoc(existing) });
    }

    const os = await import("os");
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const tmp = path.join(os.tmpdir(), `mv_${Date.now()}_${safeName}`);
    fs.writeFileSync(tmp, buf);

    let fileUrl = "";
    // Upload to Firebase Storage if configured
    if (isAdminConfigured()) {
      try {
        const storage = adminStorage();
        if (storage) {
          const bucket = storage.bucket();
          const dest = `users/${uid}/documents/${Date.now()}_${safeName}`;
          await bucket.upload(tmp, { destination: dest, metadata: { contentType: file.type } });
          const [url] = await bucket.file(dest).getSignedUrl({
            action: "read", expires: Date.now() + 1000 * 60 * 60 * 24 * 365,
          });
          fileUrl = url;
        }
      } catch (e) { console.warn("[Upload] Firebase Storage failed, continuing:", e); }
    }

    try {
      const rawText = await extractText(tmp, file.type, file.name);
      const analysis = await analyzeDoc(rawText, file.name);
      const doc: MemDoc = {
        id: `doc_${Date.now()}_${Math.random().toString(36).slice(2,7)}`,
        title: analysis.title, cat: analysis.cat,
        fileName: file.name, mime: file.type,
        rawText: rawText.slice(0, 12000),
        summary: analysis.summary, entities: analysis.entities,
        year: analysis.year, confidence: analysis.confidence,
        embedding: analysis.embedding,
        embeddingSource: analysis.embeddingSource,
        embeddingDim: analysis.embeddingDim,
        chunks: analysis.chunks,
        uploadedAt: new Date().toISOString(),
        source: "upload",
        contentHash,
        ...(fileUrl ? { fileUrl } : {}),
      };
      await addDoc(doc, uid);
      await notifyUser(uid, "Document Analyzed", `"${doc.title}" was categorized as ${doc.cat} and added to your knowledge base.`, "ai").catch(() => {});
      return NextResponse.json({ ok: true, doc: toClientDoc(doc) });
    } finally {
      try { fs.unlinkSync(tmp); } catch { }
    }
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Upload failed" }, { status: 500 });
  }
}
