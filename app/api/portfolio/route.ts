/**
 * Portfolio generation.
 *
 * `GET` returns the rendered page; `POST` returns the structured content plus
 * the generation report, which is what the portfolio builder screen needs to
 * show what was actually produced.
 *
 * Portfolios are shareable, so `GET` accepts auth via `?token=` as well as the
 * Authorization header — a recruiter opening a link has no header to send. It
 * still fails closed: when Firebase is configured, an absent or invalid token
 * is rejected rather than falling back to the shared local bucket, which would
 * hand one user's portfolio to anyone with a broken link.
 */
import { NextRequest, NextResponse } from "next/server";
import { verifyToken, isAdminConfigured } from "@/lib/firebaseAdmin";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { buildKnowledgeProfile } from "@/lib/knowledge/profile";
import { buildPortfolioContent, PORTFOLIO_SECTIONS } from "@/lib/portfolio/content";
import { renderEmptyPortfolio, renderPortfolioHTML } from "@/lib/portfolio/render";
import { notifyUser } from "@/lib/notify";

export const maxDuration = 120;

/** Resolves the viewer for a shareable GET. */
async function resolveViewer(req: NextRequest): Promise<string | null> {
  if (!isAdminConfigured()) return "local";
  const token = req.nextUrl.searchParams.get("token");
  const header = req.headers.get("Authorization") || (token ? `Bearer ${token}` : null);
  return verifyToken(header);
}

/** Reads the section toggles, falling back to all sections. */
function parseSections(raw: string | null): readonly string[] {
  if (!raw) return PORTFOLIO_SECTIONS;
  const requested = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const valid = requested.filter((s) => (PORTFOLIO_SECTIONS as readonly string[]).includes(s));
  return valid.length ? valid : PORTFOLIO_SECTIONS;
}

export async function GET(req: NextRequest) {
  const uid = await resolveViewer(req);
  if (!uid) {
    return NextResponse.json(
      { error: "Unauthorized. This portfolio link is invalid or has expired." },
      { status: 401 },
    );
  }

  try {
    const kp = await buildKnowledgeProfile(uid);
    const sections = parseSections(req.nextUrl.searchParams.get("sections"));
    const content = await buildPortfolioContent(kp, sections);

    const html = content.isEmpty
      ? renderEmptyPortfolio(kp.profile.name)
      : renderPortfolioHTML(content);

    return new NextResponse(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Portfolio generation failed" },
      { status: 500 },
    );
  }
}

/**
 * Builds the portfolio and reports on it, without returning the whole page.
 * This is what the builder screen calls so its "Generate" action reflects real
 * work rather than a timer.
 */
export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "portfolio", 15, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const body = await req.json().catch(() => ({}));
  const sections = Array.isArray(body?.sections)
    ? parseSections(body.sections.join(","))
    : PORTFOLIO_SECTIONS;

  try {
    const kp = await buildKnowledgeProfile(uid);
    const content = await buildPortfolioContent(kp, sections);

    if (content.isEmpty) {
      return NextResponse.json(
        {
          error:
            "There is nothing verified to build a portfolio from yet. Upload documents or connect GitHub, then try again.",
          empty: true,
        },
        { status: 422 },
      );
    }

    await notifyUser(
      uid,
      "Portfolio generated",
      `Built from ${content.sourceDocumentCount} verified source document${content.sourceDocumentCount === 1 ? "" : "s"}.`,
      "portfolio",
    ).catch(() => {});

    return NextResponse.json({
      ok: true,
      sections: sections,
      counts: {
        projects: content.projects.length,
        experience: content.experience.length,
        internships: content.internships.length,
        education: content.education.length,
        certifications: content.certifications.length,
        achievements: content.achievements.length,
        skills: content.technicalSkills.length + content.softSkills.length,
        timeline: content.timeline.length,
      },
      sourceDocumentCount: content.sourceDocumentCount,
      hasAbout: Boolean(content.about),
      ai: content.aiReport,
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Portfolio generation failed" },
      { status: 500 },
    );
  }
}
