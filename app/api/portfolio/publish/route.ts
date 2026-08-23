/**
 * Publish, inspect and unpublish a portfolio's public link.
 *
 * POST publishes (or republishes with a new section selection), GET reports the
 * current link and its view count, DELETE takes it offline.
 *
 * Publishing is checked against the same emptiness rule the builder uses, so a
 * user cannot put a live URL into the world that renders as a 404 for everyone
 * who opens it.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUid, resolveUidLimited, isUidError } from "@/lib/authGuard";
import { buildKnowledgeProfile } from "@/lib/knowledge/profile";
import { buildPortfolioContent, PORTFOLIO_SECTIONS } from "@/lib/portfolio/content";
import {
  getPublicationForUser,
  publishPortfolio,
  toSummary,
  unpublishPortfolio,
} from "@/lib/portfolio/publish";
import { notifyUser } from "@/lib/notify";

export const maxDuration = 60;

/** Absolute origin for the returned link, preferring the configured app URL. */
function originOf(req: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) return configured;
  // Behind a proxy the request URL is the internal one, so the forwarded
  // headers are the only source that matches what the user typed.
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  const proto = req.headers.get("x-forwarded-proto") ?? "https";
  return host ? `${proto}://${host}` : req.nextUrl.origin;
}

function parseSections(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...PORTFOLIO_SECTIONS];
  const valid = raw
    .filter((s): s is string => typeof s === "string")
    .filter((s) => (PORTFOLIO_SECTIONS as readonly string[]).includes(s));
  return valid.length ? valid : [...PORTFOLIO_SECTIONS];
}

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;

  const publication = await getPublicationForUser(uidOrError);
  return NextResponse.json({
    published: Boolean(publication),
    ...(publication ? { publication: toSummary(publication, originOf(req)) } : {}),
  });
}

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "portfolio-publish", 20, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const body = await req.json().catch(() => ({}));
  const sections = parseSections(body?.sections);

  try {
    const kp = await buildKnowledgeProfile(uid);
    const content = await buildPortfolioContent(kp, sections);

    if (content.isEmpty) {
      return NextResponse.json(
        {
          error:
            "There is nothing verified to publish yet. Upload documents or connect GitHub, then try again.",
          empty: true,
        },
        { status: 422 },
      );
    }

    const wasPublished = Boolean(await getPublicationForUser(uid));
    const publication = await publishPortfolio(uid, content.name || kp.profile.name || "", sections);
    const summary = toSummary(publication, originOf(req));

    await notifyUser(
      uid,
      wasPublished ? "Portfolio updated" : "Portfolio published",
      wasPublished
        ? "Your public link now reflects your latest documents."
        : `Your portfolio is live at ${summary.url}`,
      "portfolio",
    ).catch(() => {});

    return NextResponse.json({ ok: true, republished: wasPublished, publication: summary });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Publishing failed" },
      { status: 500 },
    );
  }
}

export async function DELETE(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;

  const removed = await unpublishPortfolio(uidOrError);
  return NextResponse.json({ ok: true, unpublished: removed });
}
