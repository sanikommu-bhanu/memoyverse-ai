/**
 * URL import.
 *
 * Fetches a link the user pasted and runs it through the same pipeline as an
 * uploaded file, so an imported page becomes real entities, chunks, timeline
 * events and resume/portfolio material rather than a stored link.
 *
 * Progress streams as newline-delimited JSON in the identical shape the upload
 * and connector routes use, so the client's existing stream reader handles it
 * without a second code path.
 */
import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";
import { ingestDocument, type PipelineEvent } from "@/lib/knowledge/pipeline";
import { importUrl, validateImportUrl } from "@/lib/connectors/url";
import { listDocuments } from "@/lib/knowledge/store";
import { toClientDocument } from "@/lib/knowledge/present";

export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "connect_url", 20, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const body = (await req.json().catch(() => null)) as { url?: string } | null;
  const validation = validateImportUrl(body?.url ?? "");
  if (!validation.ok || !validation.url) {
    return NextResponse.json({ error: validation.error ?? "Invalid URL." }, { status: 400 });
  }

  // The fetch happens before the stream opens so a failure — a dead link, a
  // login wall, a private address — is reported as a plain HTTP error the
  // client can show, instead of a "successful" stream carrying an error event.
  let imported: Awaited<ReturnType<typeof importUrl>>;
  try {
    imported = await importUrl(validation.url.toString());
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "That URL could not be imported." },
      { status: 422 },
    );
  }

  // Same content-hash rule as file upload: re-importing an unchanged page must
  // not re-run analysis or create a second copy.
  const contentHash = crypto.createHash("sha256").update(imported.text).digest("hex");
  const existing = await listDocuments(uid);
  const duplicate = existing.find((d) => d.contentHash === contentHash && d.stage === "completed");
  if (duplicate) {
    return NextResponse.json({
      ok: true,
      duplicate: true,
      docId: duplicate.id,
      message: `That page is already in your knowledge base as "${duplicate.title}".`,
    });
  }

  // A stable id keyed on the URL means re-importing a *changed* page updates
  // the existing document rather than accumulating near-duplicates.
  const docId = `url_${crypto.createHash("sha1").update(imported.finalUrl).digest("hex").slice(0, 16)}`;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: unknown) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
        } catch {
          /* client disconnected — processing continues */
        }
      };

      send({ type: "start", total: 1, url: imported.finalUrl, title: imported.title, kind: imported.kind });

      try {
        const result = await ingestDocument(
          uid,
          {
            docId,
            fileName: imported.title,
            mime: imported.kind === "pdf" ? "application/pdf" : "text/html",
            sourceType: "url",
            sourceUrl: imported.finalUrl,
            contentHash,
            getText: async () => imported.text,
          },
          (event: PipelineEvent) => send(event),
        );

        if (result.doc.stage === "completed") {
          await notifyUser(
            uid,
            "Link imported",
            `"${result.doc.title}" produced ${result.stats?.entityCount ?? 0} knowledge records.`,
            "upload",
          ).catch(() => {});
        }

        send({
          type: "complete",
          count: result.doc.stage === "completed" ? 1 : 0,
          failed: result.doc.stage === "completed" ? 0 : 1,
          documents: [toClientDocument(result.doc)],
          stats: [{ docId: result.doc.id, ...(result.stats ?? {}) }],
        });
      } catch (e: unknown) {
        send({ type: "fatal", error: e instanceof Error ? e.message : String(e) });
      } finally {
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
