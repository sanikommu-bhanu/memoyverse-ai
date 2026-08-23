/**
 * Document upload.
 *
 * Streams real pipeline progress back as newline-delimited JSON while the work
 * happens, rather than returning once at the end.
 *
 * The reason is structural, not cosmetic. On a serverless platform the function
 * is torn down the moment its response completes, so "return immediately and
 * process in the background" would leave the work unfinished. Holding the
 * connection open and writing each stage transition as it occurs is what makes
 * the upload screen's progress reflect what the server is actually doing —
 * previously it advanced on a timer and reached "Finalizing" before extraction
 * had begun.
 */
import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import crypto from "crypto";
import path from "path";
import os from "os";
import { extractText } from "@/lib/extract";
import { adminStorage, isAdminConfigured } from "@/lib/firebaseAdmin";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";
import {
  createQueuedDocument,
  ingestMany,
  type IngestInput,
  type PipelineEvent,
} from "@/lib/knowledge/pipeline";
import { listDocuments } from "@/lib/knowledge/store";
import { toClientDocument } from "@/lib/knowledge/present";

export const maxDuration = 300;

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // matches the 50MB limit shown in the UI
const MAX_FILES_PER_REQUEST = 20;

const ALLOWED_EXTENSIONS = [
  ".pdf", ".docx", ".txt", ".md", ".csv", ".json", ".log", ".html",
  ".png", ".jpg", ".jpeg", ".webp", ".tiff", ".bmp",
];

interface PreparedFile {
  file: File;
  tmpPath: string;
  contentHash: string;
  fileUrl?: string;
}

/** Per-file validation. Returns an error message, or null when acceptable. */
function validateFile(file: File): string | null {
  const ext = path.extname(file.name).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return `Unsupported file type "${ext || "unknown"}". Supported: ${ALLOWED_EXTENSIONS.join(", ")}`;
  }
  if (file.size === 0) return "The file is empty.";
  if (file.size > MAX_UPLOAD_BYTES) {
    return `File too large (${(file.size / 1024 / 1024).toFixed(1)}MB). Max size is 50MB.`;
  }
  return null;
}

/** Stores the original bytes so a failed document can be retried from source. */
async function uploadToStorage(uid: string, tmpPath: string, file: File): Promise<string | undefined> {
  if (!isAdminConfigured()) return undefined;
  try {
    const storage = adminStorage();
    if (!storage) return undefined;
    const bucket = storage.bucket();
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const dest = `users/${uid}/documents/${Date.now()}_${safeName}`;
    await bucket.upload(tmpPath, { destination: dest, metadata: { contentType: file.type } });
    const [url] = await bucket.file(dest).getSignedUrl({
      action: "read",
      expires: Date.now() + 1000 * 60 * 60 * 24 * 365,
    });
    return url;
  } catch (e) {
    // Storage is for retention and retry, not for processing — a failure here
    // must not stop the document being analyzed.
    console.warn("[Upload] Firebase Storage failed, continuing without it:", e);
    return undefined;
  }
}

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "upload", 40, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  let form: FormData;
  try {
    form = await req.formData();
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Could not read the upload." },
      { status: 400 },
    );
  }

  const files = form.getAll("file").filter((v): v is File => v instanceof File);
  if (!files.length) return NextResponse.json({ error: "No file provided" }, { status: 400 });
  if (files.length > MAX_FILES_PER_REQUEST) {
    return NextResponse.json(
      { error: `Too many files. Upload at most ${MAX_FILES_PER_REQUEST} at a time.` },
      { status: 400 },
    );
  }

  // ─── Validate and stage every file before processing any of them ───────────
  const existing = await listDocuments(uid);
  const seenHashes = new Map(existing.map((d) => [d.contentHash ?? "", d]));

  const prepared: PreparedFile[] = [];
  const rejected: { fileName: string; error: string }[] = [];
  const duplicates: { fileName: string; docId: string }[] = [];

  for (const file of files) {
    const invalid = validateFile(file);
    if (invalid) {
      rejected.push({ fileName: file.name, error: invalid });
      continue;
    }

    const buf = Buffer.from(await file.arrayBuffer());
    const contentHash = crypto.createHash("sha256").update(buf).digest("hex");

    const duplicate = seenHashes.get(contentHash);
    if (duplicate) {
      duplicates.push({ fileName: file.name, docId: duplicate.id });
      continue;
    }
    // Guards against the same file appearing twice within one request.
    seenHashes.set(contentHash, { id: "pending" } as never);

    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const tmpPath = path.join(os.tmpdir(), `mv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${safeName}`);
    await fs.promises.writeFile(tmpPath, buf);

    prepared.push({ file, tmpPath, contentHash });
  }

  // ─── Upload the originals concurrently ─────────────────────────────────────
  //
  // Every one of these is a round trip to Cloud Storage followed by a second
  // round trip for the signed URL, and they are completely independent of each
  // other. Awaiting them inside the staging loop above made a twenty-file
  // upload pay for twenty of them end to end, for no reason beyond where the
  // call happened to sit. Nothing here depends on an earlier file's result, so
  // the whole set costs one round trip's latency rather than N.
  await Promise.all(
    prepared.map(async (p) => {
      p.fileUrl = await uploadToStorage(uid, p.tmpPath, p.file);
    }),
  );

  if (!prepared.length) {
    // Nothing to process — answer immediately rather than opening a stream that
    // would carry no events.
    const cleanupNothing = { rejected, duplicates };
    if (duplicates.length && !rejected.length) {
      return NextResponse.json({ ok: true, duplicate: true, ...cleanupNothing });
    }
    return NextResponse.json(
      { error: rejected[0]?.error ?? "No processable files.", ...cleanupNothing },
      { status: 400 },
    );
  }

  // ─── Fast path: store, queue, answer ───────────────────────────────────────
  //
  // Analysis is one model call that measured 14–137 seconds per document, and
  // no amount of local tuning changes that — so the upload must not wait for
  // it. Once the bytes are in Storage the document can be rebuilt from source
  // by any later invocation, which is exactly what makes it safe to answer now
  // and process afterwards.
  //
  // This requires Storage: a queued document is processed by a *different*
  // invocation, and the temp file this request wrote is gone by then. Without
  // Storage the only honest option is to process synchronously, below.
  const canProcessLater = prepared.every((p) => Boolean(p.fileUrl));

  if (canProcessLater) {
    const documents = [];
    for (const p of prepared) {
      const doc = await createQueuedDocument(uid, {
        fileName: p.file.name,
        mime: p.file.type || "application/octet-stream",
        sourceType: "upload",
        contentHash: p.contentHash,
        fileUrl: p.fileUrl as string,
      });
      documents.push(toClientDocument(doc));
      try {
        fs.unlinkSync(p.tmpPath);
      } catch {
        /* already removed */
      }
    }

    return NextResponse.json({
      ok: true,
      queued: true,
      documents,
      rejected,
      duplicates,
      // The client calls this to start processing immediately rather than
      // waiting for the cron sweep.
      drainUrl: "/api/jobs/drain",
    });
  }

  // ─── Fallback: no Storage, so process in this request ──────────────────────
  const inputs: IngestInput[] = prepared.map((p) => ({
    fileName: p.file.name,
    mime: p.file.type || "application/octet-stream",
    sourceType: "upload",
    contentHash: p.contentHash,
    ...(p.fileUrl ? { fileUrl: p.fileUrl } : {}),
    getText: () => extractText(p.tmpPath, p.file.type, p.file.name),
  }));

  // ─── Stream progress while the pipeline runs ───────────────────────────────
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: unknown) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
        } catch {
          // The client disconnected. Processing continues so the work already
          // paid for is not thrown away; only the reporting stops.
        }
      };

      send({ type: "start", total: inputs.length, rejected, duplicates });

      try {
        const results = await ingestMany(uid, inputs, (event: PipelineEvent) => {
          send(event);
        });

        const completed = results.filter((r) => r.doc.stage === "completed");
        const failed = results.filter((r) => r.doc.stage === "failed");

        if (completed.length) {
          const first = completed[0];
          const title = first.doc.title;
          await notifyUser(
            uid,
            completed.length === 1 ? "Document analyzed" : `${completed.length} documents analyzed`,
            completed.length === 1
              ? `"${title}" produced ${first.stats?.entityCount ?? 0} knowledge records.`
              : `${completed.length} documents were added to your knowledge base.`,
            "ai",
          ).catch(() => {});
        }

        send({
          type: "complete",
          documents: results.map((r) => toClientDocument(r.doc)),
          stats: results.map((r) => ({ docId: r.doc.id, ...(r.stats ?? {}) })),
          completed: completed.length,
          failed: failed.length,
          rejected,
          duplicates,
        });
      } catch (e: unknown) {
        send({ type: "fatal", error: e instanceof Error ? e.message : String(e) });
      } finally {
        for (const p of prepared) {
          try {
            fs.unlinkSync(p.tmpPath);
          } catch {
            /* already removed */
          }
        }
        controller.close();
      }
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
