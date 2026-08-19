/**
 * GitHub import endpoint.
 *
 * Runs imported repositories through the same pipeline as an uploaded PDF, so
 * a repository produces real Project, Technology and Skill entities with
 * provenance pointing at the repository, and becomes searchable through the
 * same chunk index.
 */
import { NextRequest, NextResponse } from "next/server";
import { getAccessToken } from "@/lib/connections";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";
import { ingestMany, type IngestInput, type PipelineEvent } from "@/lib/knowledge/pipeline";
import { planGithubImport, profileToText } from "@/lib/connectors/github";
import { toClientDocument } from "@/lib/knowledge/present";

export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "connect_github", 6, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const token = await getAccessToken(uid, "github");
  if (!token) {
    return NextResponse.json({ error: "GitHub not connected" }, { status: 401 });
  }

  let plan: Awaited<ReturnType<typeof planGithubImport>>;
  try {
    plan = await planGithubImport(token);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);

    // Rate limiting is temporary and self-resolving, so it must not be reported
    // as a broken connection — telling the user to reconnect would be wrong
    // advice that also costs them their token.
    if (/rate limit/i.test(message)) {
      return NextResponse.json({ error: message }, { status: 429 });
    }
    // A 401 (or a 403 that is not a rate limit) means the stored token has been
    // revoked, expired, or never carried the scope this import needs.
    const status = /\b(401|403)\b/.test(message) ? 401 : 502;
    return NextResponse.json(
      {
        error:
          status === 401
            ? "Your GitHub connection is no longer valid. Reconnect GitHub in Settings."
            : `Could not reach GitHub: ${message}`,
      },
      { status },
    );
  }

  const inputs: IngestInput[] = plan.documents.map((repo) => ({
    docId: repo.id,
    fileName: `${repo.name} (GitHub)`,
    mime: "text/markdown",
    sourceType: "github",
    sourceUrl: repo.url,
    getText: async () => repo.text,
  }));

  if (plan.profile) {
    const profile = plan.profile;
    inputs.push({
      docId: `gh_profile_${profile.login}`,
      fileName: `${profile.login} (GitHub profile)`,
      mime: "text/plain",
      sourceType: "github",
      sourceUrl: profile.htmlUrl,
      getText: async () => profileToText(profile),
    });
  }

  if (!inputs.length) {
    return NextResponse.json({
      ok: true,
      count: 0,
      skipped: plan.skipped,
      message:
        "No importable repositories were found. Repositories that are forks, archived, empty, or have no description or README are skipped.",
    });
  }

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

      send({ type: "start", total: inputs.length, skipped: plan.skipped });

      try {
        const results = await ingestMany(uid, inputs, (e: PipelineEvent) => send(e));
        const completed = results.filter((r) => r.doc.stage === "completed");

        if (completed.length) {
          await notifyUser(
            uid,
            "GitHub imported",
            `${completed.length} repositor${completed.length === 1 ? "y was" : "ies were"} analyzed and added to your knowledge base.`,
            "upload",
          ).catch(() => {});
        }

        send({
          type: "complete",
          count: completed.length,
          failed: results.length - completed.length,
          skipped: plan.skipped,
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
