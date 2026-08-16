/**
 * Resume PDF download.
 *
 * Renders the Markdown the user is looking at — including any edits they made
 * in the preview — into a real PDF, and validates both the content and the
 * rendered file before serving it.
 *
 * The validation is the point of this route existing separately from the
 * renderer. A resume containing "undefined" or a template placeholder renders
 * to a perfectly valid PDF, and the user finds out it was wrong after an
 * employer has read it. Blocking the download and saying why is the only
 * useful behaviour.
 *
 * This replaced a headless-Chromium print pipeline whose bundled binary is
 * Linux-only: on Windows and macOS it silently fell through to serving raw
 * HTML with a `.html` extension, so "Download PDF" did not produce a PDF at all
 * during local development.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { validateTemplate } from "@/lib/validate";
import { renderMarkdownToPdf } from "@/lib/pdf/render";
import { describeReport, validatePdfBuffer, validateResumeMarkdown } from "@/lib/resume/validate";
import { getUserProfile } from "@/lib/knowledge/store";

export const maxDuration = 60;

const MAX_CONTENT_LEN = 60_000;

/** Filename-safe slug for the download, from the user's own name. */
function fileNameFor(name: string | undefined, template: string): string {
  const slug = (name ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return `${slug || "resume"}_${template.toLowerCase()}.pdf`;
}

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "resume_pdf", 20, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const body = await req.json().catch(() => ({}));
  const template = validateTemplate(body?.template);
  const content: unknown = body?.content;

  if (typeof content !== "string" || !content.trim()) {
    return NextResponse.json({ error: "No resume content provided." }, { status: 400 });
  }
  if (content.length > MAX_CONTENT_LEN) {
    return NextResponse.json(
      { error: `Resume content is too long (${content.length} characters, max ${MAX_CONTENT_LEN}).` },
      { status: 400 },
    );
  }

  // ─── Content validation ────────────────────────────────────────────────────
  const contentReport = validateResumeMarkdown(content);
  if (!contentReport.ok) {
    return NextResponse.json(
      {
        error: describeReport(contentReport),
        validation: contentReport,
      },
      { status: 422 },
    );
  }

  // ─── Render ────────────────────────────────────────────────────────────────
  let pdf: Buffer;
  const profile = await getUserProfile(uid).catch(() => null);
  try {
    pdf = await renderMarkdownToPdf(content, {
      template,
      title: profile?.name ? `${profile.name} — Resume` : "Resume",
      ...(profile?.name ? { author: profile.name } : {}),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      {
        error: `PDF generation failed: ${e instanceof Error ? e.message : String(e)}`,
        retryable: true,
      },
      { status: 500 },
    );
  }

  // ─── File validation ───────────────────────────────────────────────────────
  const fileReport = validatePdfBuffer(pdf);
  if (!fileReport.ok) {
    return NextResponse.json(
      { error: describeReport(fileReport), validation: fileReport, retryable: true },
      { status: 500 },
    );
  }

  const warnings = [...contentReport.warnings, ...fileReport.warnings];

  return new Response(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(pdf.byteLength),
      "Content-Disposition": `attachment; filename="${fileNameFor(profile?.name, template)}"`,
      "Cache-Control": "no-store",
      // Non-blocking issues travel in a header so the body stays a pure PDF.
      ...(warnings.length
        ? { "X-Resume-Warnings": encodeURIComponent(JSON.stringify(warnings.map((w) => w.message))) }
        : {}),
    },
  });
}
