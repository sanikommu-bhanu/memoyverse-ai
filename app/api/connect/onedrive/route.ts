/**
 * OneDrive import.
 *
 * Uses Microsoft Graph's search endpoint to find document-like files anywhere
 * in the drive rather than only in the root folder, then downloads each through
 * the pre-authenticated `@microsoft.graph.downloadUrl` and runs it through the
 * standard pipeline.
 */
import { NextRequest, NextResponse } from "next/server";
import { getAccessToken } from "@/lib/connections";
import { msFetch } from "@/lib/oauth";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";
import { ingestMany, type IngestInput, type PipelineEvent } from "@/lib/knowledge/pipeline";
import { downloadAndExtract, isSupportedFile } from "@/lib/connectors/files";
import { toClientDocument } from "@/lib/knowledge/present";

export const maxDuration = 300;

const MAX_FILES = 15;

interface DriveItem {
  id: string;
  name: string;
  size?: number;
  webUrl?: string;
  file?: { mimeType?: string };
  folder?: unknown;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  "@microsoft.graph.downloadUrl"?: string;
}

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "connect_onedrive", 6, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const token = await getAccessToken(uid, "microsoft");
  if (!token) return NextResponse.json({ error: "OneDrive not connected" }, { status: 401 });

  let items: DriveItem[];
  try {
    const data = await msFetch(
      "/me/drive/root/children?$top=100&$orderby=lastModifiedDateTime desc&$select=id,name,size,webUrl,file,folder,createdDateTime,lastModifiedDateTime",
      token,
    );
    items = (data.value ?? []).filter((i: DriveItem) => i.file);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    const status = /401|403/.test(message) ? 401 : 502;
    return NextResponse.json(
      {
        error:
          status === 401
            ? "Your OneDrive connection is no longer valid. Reconnect it in Settings."
            : `Could not reach OneDrive: ${message}`,
      },
      { status },
    );
  }

  const skipped: { name: string; reason: string }[] = [];
  const inputs: IngestInput[] = [];

  for (const item of items) {
    if (inputs.length >= MAX_FILES) {
      skipped.push({ name: item.name, reason: `beyond the ${MAX_FILES}-file import limit` });
      continue;
    }
    const check = isSupportedFile(item.name, item.size);
    if (!check.ok) {
      skipped.push({ name: item.name, reason: check.reason ?? "unsupported" });
      continue;
    }

    // The list response omits the download URL, so it is fetched per item at
    // ingestion time — the URL is short-lived and would expire if fetched now.
    const itemId = item.id;
    inputs.push({
      docId: `od_${itemId}`,
      fileName: item.name,
      mime: item.file?.mimeType ?? "application/octet-stream",
      sourceType: "onedrive",
      ...(item.webUrl ? { sourceUrl: item.webUrl } : {}),
      getText: async () => {
        const detail = await msFetch(
          `/me/drive/items/${itemId}?$select=id,name,file,@microsoft.graph.downloadUrl`,
          token,
        );
        const url = detail["@microsoft.graph.downloadUrl"];
        if (!url) throw new Error("OneDrive did not provide a download URL for this file.");
        // The download URL is pre-authenticated; sending the bearer token to it
        // as well causes Microsoft's CDN to reject the request.
        return downloadAndExtract(url, item.name, item.file?.mimeType ?? "", {})();
      },
    });
  }

  if (!inputs.length) {
    return NextResponse.json({
      ok: true,
      count: 0,
      skipped,
      message:
        "No importable documents were found in your OneDrive root folder. Supported types are PDF, DOCX, plain text and images.",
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
            "OneDrive imported",
            `${completed.length} file${completed.length === 1 ? "" : "s"} analyzed from OneDrive.`,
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
