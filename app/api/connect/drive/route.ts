/**
 * Google Drive import.
 *
 * Downloads the actual file contents — exporting native Google Docs to text and
 * fetching binary files directly — and runs them through the standard pipeline.
 * The Drive scope granted is `drive.readonly`, so this reads and never writes.
 */
import { NextRequest, NextResponse } from "next/server";
import { getAccessToken } from "@/lib/connections";
import { driveFetch } from "@/lib/oauth";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";
import { ingestMany, type IngestInput, type PipelineEvent } from "@/lib/knowledge/pipeline";
import { downloadAndExtract, isSupportedFile } from "@/lib/connectors/files";
import { toClientDocument } from "@/lib/knowledge/present";

export const maxDuration = 300;

const MAX_FILES = 15;

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
  webViewLink?: string;
}

/** Native Google formats must be exported; they have no downloadable bytes. */
const GOOGLE_EXPORTS: Record<string, { mime: string; extension: string }> = {
  "application/vnd.google-apps.document": { mime: "text/plain", extension: ".txt" },
  "application/vnd.google-apps.presentation": { mime: "text/plain", extension: ".txt" },
  "application/vnd.google-apps.spreadsheet": { mime: "text/csv", extension: ".csv" },
};

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "connect_drive", 6, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const token = await getAccessToken(uid, "google");
  if (!token) return NextResponse.json({ error: "Google Drive not connected" }, { status: 401 });

  let files: DriveFile[];
  try {
    // Ordered by recency and restricted to document-like types, so an import
    // does not walk an entire personal drive.
    const query = encodeURIComponent(
      "trashed=false and (mimeType='application/pdf' or mimeType contains 'wordprocessingml' or mimeType contains 'google-apps.document' or mimeType contains 'google-apps.presentation' or mimeType='text/plain' or mimeType contains 'image/')",
    );
    const data = await driveFetch(
      `/drive/v3/files?pageSize=60&orderBy=modifiedTime desc&q=${query}&fields=files(id,name,mimeType,size,createdTime,modifiedTime,webViewLink)`,
      token,
    );
    files = data.files ?? [];
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    const status = /401|403/.test(message) ? 401 : 502;
    return NextResponse.json(
      {
        error:
          status === 401
            ? "Your Google Drive connection is no longer valid. Reconnect it in Settings."
            : `Could not reach Google Drive: ${message}`,
      },
      { status },
    );
  }

  const skipped: { name: string; reason: string }[] = [];
  const inputs: IngestInput[] = [];

  for (const file of files) {
    if (inputs.length >= MAX_FILES) {
      skipped.push({ name: file.name, reason: `beyond the ${MAX_FILES}-file import limit` });
      continue;
    }

    const exportSpec = GOOGLE_EXPORTS[file.mimeType];
    const headers = { Authorization: `Bearer ${token}` };

    if (exportSpec) {
      inputs.push({
        docId: `drive_${file.id}`,
        fileName: `${file.name}${exportSpec.extension}`,
        mime: exportSpec.mime,
        sourceType: "drive",
        ...(file.webViewLink ? { sourceUrl: file.webViewLink } : {}),
        getText: downloadAndExtract(
          `https://www.googleapis.com/drive/v3/files/${file.id}/export?mimeType=${encodeURIComponent(exportSpec.mime)}`,
          `${file.name}${exportSpec.extension}`,
          exportSpec.mime,
          headers,
        ),
      });
      continue;
    }

    const check = isSupportedFile(file.name, file.size ? Number(file.size) : undefined);
    if (!check.ok) {
      skipped.push({ name: file.name, reason: check.reason ?? "unsupported" });
      continue;
    }

    inputs.push({
      docId: `drive_${file.id}`,
      fileName: file.name,
      mime: file.mimeType,
      sourceType: "drive",
      ...(file.webViewLink ? { sourceUrl: file.webViewLink } : {}),
      getText: downloadAndExtract(
        `https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`,
        file.name,
        file.mimeType,
        headers,
      ),
    });
  }

  if (!inputs.length) {
    return NextResponse.json({
      ok: true,
      count: 0,
      skipped,
      message:
        "No importable documents were found in your Drive. Supported types are PDF, DOCX, Google Docs, plain text and images.",
    });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: unknown) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
        } catch {
          /* client disconnected */
        }
      };
      send({ type: "start", total: inputs.length, skipped });

      try {
        const results = await ingestMany(uid, inputs, (e: PipelineEvent) => send(e));
        const completed = results.filter((r) => r.doc.stage === "completed");
        if (completed.length) {
          await notifyUser(
            uid,
            "Google Drive imported",
            `${completed.length} file${completed.length === 1 ? "" : "s"} analyzed from Drive.`,
            "upload",
          ).catch(() => {});
        }
        send({
          type: "complete",
          count: completed.length,
          failed: results.length - completed.length,
          skipped,
          documents: results.map((r) => toClientDocument(r.doc)),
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
