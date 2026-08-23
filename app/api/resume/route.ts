/**
 * Resume generation.
 *
 * Returns Markdown for the editable preview, plus the report of what the AI
 * polish step proposed and what was rejected as unsupported. Surfacing the
 * rejections matters: it is the difference between a system that quietly
 * discards fabrications and one that can show the user it did.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { validateTemplate } from "@/lib/validate";
import { notifyUser } from "@/lib/notify";
import { buildKnowledgeProfile } from "@/lib/knowledge/profile";
import { generateResume } from "@/lib/resume/generate";
import { validateResumeMarkdown } from "@/lib/resume/validate";

export const maxDuration = 120;

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "resume", 15, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const body = await req.json().catch(() => ({}));
  const template = validateTemplate(body?.template);

  // Capped rather than rejected when long: a pasted posting routinely carries
  // a page of boilerplate about benefits and equal-opportunity policy after
  // the requirements, and refusing the request over it would be hostile.
  const jobDescription =
    typeof body?.jobDescription === "string" && body.jobDescription.trim()
      ? body.jobDescription.slice(0, 20_000)
      : undefined;

  try {
    const kp = await buildKnowledgeProfile(uid);
    const result = await generateResume(kp, template, { jobDescription });

    if (result.empty) {
      return NextResponse.json(
        {
          error:
            "There is nothing verified to build a resume from yet. Upload a resume, certificate, internship letter or project report — or connect GitHub — and try again.",
          empty: true,
        },
        { status: 422 },
      );
    }

    const validation = validateResumeMarkdown(result.markdown);

    await notifyUser(
      uid,
      "Resume generated",
      `Your ${template} resume was built from ${result.data.sourceDocumentCount} source document${result.data.sourceDocumentCount === 1 ? "" : "s"}.`,
      "resume",
    ).catch(() => {});

    return NextResponse.json({
      resume: result.markdown,
      template,
      validation,
      sourceDocumentCount: result.data.sourceDocumentCount,
      sections: {
        skills: result.data.technicalSkills.length + result.data.softSkills.length,
        experience: result.data.experience.length,
        internships: result.data.internships.length,
        projects: result.data.projects.length,
        education: result.data.education.length,
        certifications: result.data.certifications.length,
        achievements: result.data.achievements.length,
      },
      // Scoring and the gap list. The gaps are the half that matters: they are
      // what the posting asks for and the user cannot yet evidence, reported
      // here so they can fix it — and deliberately absent from the document.
      ats: {
        score: result.ats.score,
        generic: result.ats.generic,
        components: result.ats.components,
        matched: result.ats.matched.filter((m) => m.met).map((m) => m.name),
        gaps: result.ats.gaps.map((g) => ({ name: g.name, weight: g.weight })),
      },
      tailored: Boolean(jobDescription),
      ai: {
        used: result.report.used,
        rewritten: result.report.accepted,
        // Every line the model produced that referenced something absent from
        // the user's documents. The document's own wording was used instead.
        rejected: result.report.rejected.map((r) => ({
          reason: r.reason,
          offending: r.offending,
        })),
        ...(result.report.summaryRejected ? { summaryRejected: result.report.summaryRejected } : {}),
        ...(result.report.error ? { error: result.report.error } : {}),
      },
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Resume generation failed" },
      { status: 500 },
    );
  }
}
