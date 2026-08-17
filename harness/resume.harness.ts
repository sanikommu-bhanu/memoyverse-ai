/**
 * Observation harness: what does a resume actually look like, end to end?
 *
 * The complaint this exists to settle is that the generated resume is "four or
 * five lines" and looks like a demo. Reading the generator cannot answer that —
 * the generator is only as good as the entities reaching it — so this runs the
 * genuine path over the genuine fixtures:
 *
 *   fixture documents → extractKnowledge (real model)
 *                     → applyExtraction / GraphBuilder
 *                     → KnowledgeProfile
 *                     → generateResume (real model polish + verification)
 *                     → renderMarkdownToPdf (all four templates)
 *
 * Nothing is stubbed and nothing is written to Firestore: the graph is built in
 * memory, so this observes the pipeline without touching the user's data.
 *
 * It reports measurements rather than asserting thresholds. The question at
 * this stage is "what is it doing", not "does it match a number I guessed".
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

import { RESUME, CERTIFICATE, INTERNSHIP_LETTER, PROJECT_REPORT } from "../tests/fixtures";
import { extractKnowledge, deriveYear } from "../lib/knowledge/extract";
import { applyExtraction } from "../lib/knowledge/apply";
import { GraphBuilder } from "../lib/knowledge/merge";
import { buildTimeline, entityRecency, skillStrength } from "../lib/knowledge/profile";
import { generateResume } from "../lib/resume/generate";
import { renderMarkdownToPdf, countPdfPages, isPdfBuffer, TEMPLATES } from "../lib/pdf/render";
import { validateResumeMarkdown, validatePdfBuffer } from "../lib/resume/validate";
import { hasKey } from "../lib/cohere";
import type { Entity, EntityType, KnowledgeProfile, Relation, UserProfile } from "../lib/knowledge/types";

const OUT_DIR = path.resolve(__dirname, "out");

const DOCUMENTS = [
  { fileName: "Priya_Narayanan_Resume.pdf", text: RESUME },
  { fileName: "ML_Specialization_Certificate.pdf", text: CERTIFICATE },
  { fileName: "Nexora_Internship_Letter.pdf", text: INTERNSHIP_LETTER },
  { fileName: "Crop_Disease_Detector_Report.pdf", text: PROJECT_REPORT },
];

/**
 * Mirrors buildKnowledgeProfile() without the store, so the harness can run the
 * real selection logic over an in-memory graph.
 */
function toProfile(entities: Entity[], relations: Relation[], profile: UserProfile): KnowledgeProfile {
  const ofType = (t: EntityType) => entities.filter((e) => e.type === t);
  const rank = (list: Entity[]) =>
    [...list].sort((a, b) => skillStrength(b, relations) - skillStrength(a, relations));
  const byRecency = (a: Entity, b: Entity) => entityRecency(b) - entityRecency(a);

  const skills = ofType("skill");
  const experiences = ofType("experience");
  const contributing = new Set<string>();
  for (const e of entities) for (const s of e.sources) contributing.add(s.docId);

  return {
    profile,
    technicalSkills: rank(skills.filter((s) => s.subtype !== "soft")),
    softSkills: rank(skills.filter((s) => s.subtype === "soft")),
    technologies: rank(ofType("technology")),
    projects: ofType("project").sort(byRecency),
    experience: experiences.filter((e) => e.subtype !== "internship").sort(byRecency),
    internships: experiences.filter((e) => e.subtype === "internship").sort(byRecency),
    education: ofType("education").sort(byRecency),
    certifications: ofType("certification").sort(byRecency),
    achievements: ofType("achievement").sort(byRecency),
    organizations: ofType("organization"),
    links: ofType("link"),
    documents: [],
    relations,
    sourceDocumentCount: contributing.size,
    generatedAt: new Date().toISOString(),
  };
}

describe("resume end-to-end observation", () => {
  it("ingests the fixtures, generates a resume, and renders real PDFs", async () => {
    fs.mkdirSync(OUT_DIR, { recursive: true });

    console.log("\n════════ ENVIRONMENT ════════");
    console.log(`Cohere key present : ${hasKey()}`);

    // ─── Stage 1: extraction ─────────────────────────────────────────────────
    const builder = new GraphBuilder([], []);
    const profile: UserProfile = { name: "", email: "", title: "", location: "", bio: "" };

    console.log("\n════════ EXTRACTION ════════");
    for (const doc of DOCUMENTS) {
      const started = Date.now();
      const result = await extractKnowledge(doc.text, doc.fileName);
      const elapsed = Date.now() - started;
      const extraction = result.extraction;

      const applied = applyExtraction(builder, extraction, {
        docId: doc.fileName,
        docTitle: extraction.title || doc.fileName,
        sourceType: "upload",
        documentDate: deriveYear(extraction),
      });

      const dropped = Object.entries(result.dropped ?? {})
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k}:${n}`)
        .join(" ");

      console.log(
        `${doc.fileName.padEnd(38)} method=${result.method.padEnd(9)} ` +
          `${String(elapsed).padStart(6)}ms  entities=${String(applied.entityIds.length).padStart(3)}` +
          (dropped ? `  dropped[${dropped}]` : "") +
          (result.aiError ? `  aiError=${result.aiError}` : ""),
      );

      // Contact details flow into the profile exactly as the pipeline does it.
      const p = extraction.person;
      if (p) {
        profile.name ||= p.name ?? "";
        profile.email ||= p.email ?? "";
        profile.title ||= p.headline ?? "";
        profile.location ||= p.location ?? "";
        if (p.phone) (profile as unknown as Record<string, unknown>).phone = p.phone;
      }
    }

    const entities = builder.changedEntities();
    const relations = builder.changedRelations();

    // ─── Stage 2: what the knowledge base contains ───────────────────────────
    const byType = new Map<string, number>();
    for (const e of entities) byType.set(e.type, (byType.get(e.type) ?? 0) + 1);

    console.log("\n════════ KNOWLEDGE BASE ════════");
    console.log(`Entities  : ${entities.length}`);
    console.log(`Relations : ${relations.length}`);
    console.log(`By type   : ${[...byType.entries()].map(([t, n]) => `${t}=${n}`).join(", ")}`);
    console.log(`Profile   : name="${profile.name}" email="${profile.email}" location="${profile.location}"`);

    const kp = toProfile(entities, relations, profile);
    console.log(
      `Sections  : techSkills=${kp.technicalSkills.length} projects=${kp.projects.length} ` +
        `experience=${kp.experience.length} internships=${kp.internships.length} ` +
        `education=${kp.education.length} certifications=${kp.certifications.length} ` +
        `achievements=${kp.achievements.length} links=${kp.links.length}`,
    );

    // ─── Stage 3: Journey / timeline ─────────────────────────────────────────
    const timeline = buildTimeline(kp);
    const datedCandidates = [
      ...kp.experience, ...kp.internships, ...kp.education,
      ...kp.certifications, ...kp.projects, ...kp.achievements,
    ];
    console.log("\n════════ JOURNEY (buildTimeline) ════════");
    console.log(`Timeline entries: ${timeline.length} of ${datedCandidates.length} dateable entities`);
    for (const t of timeline) {
      console.log(`  ${t.dateLabel.padEnd(24)} ${t.type.padEnd(14)} ${t.title}`);
    }
    const undated = datedCandidates.filter((e) => !timeline.some((t) => t.entityId === e.id));
    if (undated.length) {
      console.log(`  MISSING (no date extracted):`);
      for (const e of undated) console.log(`    ${e.type.padEnd(14)} ${e.name}`);
    }

    // ─── Stage 4: resume generation ──────────────────────────────────────────
    console.log("\n════════ RESUME GENERATION ════════");
    const started = Date.now();
    const generated = await generateResume(kp, "ATS");
    console.log(`generateResume: ${Date.now() - started}ms`);
    console.log(`empty=${generated.empty}`);
    console.log(
      `polish: used=${generated.report.used} accepted=${generated.report.accepted} ` +
        `rejected=${generated.report.rejected.length}` +
        (generated.report.error ? ` error=${generated.report.error}` : "") +
        (generated.report.summaryRejected ? ` summaryRejected=${generated.report.summaryRejected}` : ""),
    );
    for (const r of generated.report.rejected) {
      console.log(`  REJECTED [${r.offending}] ${r.reason}`);
      console.log(`           "${r.text}"`);
    }

    const md = generated.markdown;
    const lines = md.split("\n").filter((l) => l.trim());
    const headings = lines.filter((l) => l.startsWith("#"));
    const bullets = lines.filter((l) => l.trim().startsWith("-"));

    console.log(`\nMarkdown: ${md.length} chars, ${lines.length} non-empty lines, ` +
      `${headings.length} headings, ${bullets.length} bullets`);
    console.log(`Sections: ${headings.filter((h) => h.startsWith("## ")).map((h) => h.slice(3)).join(" | ")}`);

    const contentReport = validateResumeMarkdown(md);
    console.log(`Content validation: ok=${contentReport.ok}` +
      (contentReport.warnings.length ? ` warnings=${contentReport.warnings.map((w) => w.message).join("; ")}` : ""));

    console.log("\n──────── RESUME MARKDOWN ────────");
    console.log(md);
    console.log("──────── END MARKDOWN ────────");

    fs.writeFileSync(path.join(OUT_DIR, "resume.md"), md, "utf-8");

    // ─── Stage 5: PDF rendering, every template ──────────────────────────────
    console.log("\n════════ PDF RENDERING ════════");
    for (const template of Object.keys(TEMPLATES)) {
      const t0 = Date.now();
      const pdf = await renderMarkdownToPdf(md, {
        template,
        title: `${profile.name || "Resume"} — Resume`,
        ...(profile.name ? { author: profile.name } : {}),
      });
      const fileReport = validatePdfBuffer(pdf);
      const file = path.join(OUT_DIR, `resume_${template}.pdf`);
      fs.writeFileSync(file, pdf);

      console.log(
        `${template.padEnd(14)} ${String(Date.now() - t0).padStart(5)}ms  ` +
          `${String((pdf.byteLength / 1024).toFixed(1)).padStart(7)}KB  ` +
          `pages=${countPdfPages(pdf)}  isPdf=${isPdfBuffer(pdf)}  valid=${fileReport.ok}` +
          (fileReport.warnings.length ? `  warn=${fileReport.warnings.map((w) => w.message).join("; ")}` : ""),
      );
      expect(isPdfBuffer(pdf)).toBe(true);
    }

    console.log(`\nArtifacts written to: ${OUT_DIR}\n`);
    expect(generated.empty).toBe(false);
  });
});
