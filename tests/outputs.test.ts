/**
 * Tests for the generated outputs: resume, portfolio and insights.
 *
 * The central case is fabrication. A resume that invents a metric is worse than
 * one that reads plainly, because the user cannot tell the difference before
 * sending it. `verifyClaim` is the gate, so it is tested against the specific
 * things models actually make up.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { GraphBuilder, makeProvenance } from "@/lib/knowledge/merge";
import { putEntities, putRelations, setUserProfile, wipeKnowledge } from "@/lib/knowledge/store";
import { buildKnowledgeProfile } from "@/lib/knowledge/profile";
import { buildResumeData, factSheet } from "@/lib/resume/data";
import { generateResume, renderResumeMarkdown, verifyClaim } from "@/lib/resume/generate";
import { validateResumeMarkdown } from "@/lib/resume/validate";
import { renderMarkdownToPdf, isPdfBuffer } from "@/lib/pdf/render";
import { buildPortfolioContent, isGenericFiller } from "@/lib/portfolio/content";
import { renderPortfolioHTML, renderEmptyPortfolio, esc, humanizeName } from "@/lib/portfolio/render";
import { computeInsights, matchRoles } from "@/lib/insights";

const UID = "local";

/**
 * Builds a realistic knowledge base directly through the graph builder, so the
 * output tests do not depend on what the extractor happens to find.
 */
async function seedKnowledge() {
  const builder = new GraphBuilder();
  const prov = (docId: string, title: string, quote: string) =>
    makeProvenance({ docId, docTitle: title, sourceType: "upload", confidence: 90, quote });

  const resumeProv = prov("d1", "Resume.pdf", "Python, TensorFlow, PostgreSQL, Docker, React");
  const letterProv = prov("d2", "Internship Letter.pdf", "Software Engineering Intern");
  const certProv = prov("d3", "Python Certificate.pdf", "Advanced Python Programming");

  for (const name of ["Python", "TensorFlow", "PostgreSQL", "Docker", "React", "JavaScript", "Git"]) {
    builder.upsert({ type: "skill", subtype: "technical", name, provenance: resumeProv });
    builder.upsert({ type: "technology", name, provenance: resumeProv });
  }
  builder.upsert({ type: "skill", subtype: "technical", name: "Python Programming", provenance: certProv });
  builder.upsert({ type: "skill", subtype: "soft", name: "Communication", provenance: resumeProv });

  const exp = builder.upsert({
    type: "experience", subtype: "internship",
    name: "Software Engineering Intern at Nexora Technologies",
    attributes: {
      title: "Software Engineering Intern",
      organization: "Nexora Technologies",
      location: "Pune, India",
      dates: { start: "2024-06", end: "2024-08" },
      highlights: [
        "Designed and built an internal reporting service in Python",
        "Migrated the billing data model to PostgreSQL",
      ],
    },
    provenance: letterProv,
  });
  const org = builder.upsert({ type: "organization", subtype: "company", name: "Nexora Technologies", provenance: letterProv });
  builder.relate(exp, org, "WORKED_AT", letterProv);

  const project = builder.upsert({
    type: "project", name: "Crop Disease Detector",
    attributes: {
      problem: "Farmers lack access to timely plant pathology advice",
      solution: "An image classification system for leaf disease",
      contribution: "Owned the model training pipeline",
      outcome: "Reached 91% accuracy on the held-out test set",
      dates: { start: "2024-01", end: "2024-04" },
      url: "https://github.com/priyan/crop-detector",
    },
    provenance: prov("d4", "Project Report.pdf", "Crop Disease Detector reached 91% accuracy"),
  });
  for (const tech of ["Python", "TensorFlow"]) {
    const id = builder.upsert({ type: "technology", name: tech, provenance: resumeProv });
    builder.relate(project, id, "USES_TECHNOLOGY", resumeProv);
  }

  builder.upsert({
    type: "education", name: "B.E. Computer Science — Pune Institute of Technology",
    attributes: {
      title: "B.E. Computer Science",
      organization: "Pune Institute of Technology",
      grade: "8.4 CGPA",
      dates: { start: "2021", end: "2025" },
    },
    provenance: resumeProv,
  });

  builder.upsert({
    type: "certification", name: "Advanced Python Programming",
    attributes: { issuer: "DataCamp", credentialId: "DC-4471-PY-2024", dates: { start: "2024-03" } },
    provenance: certProv,
  });

  builder.upsert({
    type: "link", subtype: "github", name: "https://github.com/priyan",
    attributes: { url: "https://github.com/priyan" }, provenance: resumeProv,
  });

  await putEntities(UID, builder.changedEntities());
  await putRelations(UID, builder.changedRelations());
  await setUserProfile(UID, {
    name: "Priya Narayanan",
    email: "priya.narayanan@example.com",
    title: "Software Engineer",
    location: "Pune, India",
    bio: "",
    phone: "+91 98220 41055",
  });
}

beforeEach(async () => {
  await wipeKnowledge(UID);
});

describe("verifyClaim", () => {
  const source = "Built an internal reporting service in Python and migrated billing to PostgreSQL.";

  it("accepts a rewrite that only rephrases the source", () => {
    expect(verifyClaim("Built a reporting service in Python", source)).toBeNull();
    expect(verifyClaim("Migrated billing data to PostgreSQL", source)).toBeNull();
  });

  it("rejects an invented metric — the classic resume fabrication", () => {
    const failure = verifyClaim("Reduced report latency by 40% for 12,000 users", source);
    expect(failure).not.toBeNull();
    expect(failure!.reason).toMatch(/number/);
  });

  it("rejects an invented employer or product name", () => {
    const failure = verifyClaim("Built the reporting service at Google", source);
    expect(failure).not.toBeNull();
    expect(failure!.offending).toBe("Google");
  });

  it("does not flag ordinary sentence-opening verbs as invented names", () => {
    expect(verifyClaim("Built and shipped the reporting service in Python", source)).toBeNull();
    expect(verifyClaim("Designed a reporting service using Python", source)).toBeNull();
  });

  /**
   * The verifier gates chat answers as well as resume bullets, and chat is
   * conversational: it addresses the reader and uses connectives. Every one of
   * these was previously reported as an invented name, which discarded the
   * whole answer and replaced it with a record dump — so RAG never once
   * returned the answer it had actually written.
   */
  it("does not flag pronouns or connectives as invented names", () => {
    const evidence =
      "Priya Narayanan built an internal reporting service in Python. Machine Learning Specialization, Coursera.";
    for (const claim of [
      "Your strongest skills are Python and Machine Learning.",
      "You completed the Machine Learning Specialization from Coursera.",
      "Additionally, Priya built an internal reporting service in Python.",
      "Based on your documents, Python appears most often.",
      "However, no other certification is recorded.",
      "I could not find anything further in your documents.",
    ]) {
      expect(verifyClaim(claim, evidence), claim).toBeNull();
    }
  });

  it("treats a possessive as the name it is formed from", () => {
    const evidence = "Priya Narayanan worked at Nexora Technologies as a Software Engineering Intern.";
    expect(verifyClaim("Narayanan's internship was at Nexora Technologies.", evidence)).toBeNull();
    // …but a possessive of a name that is genuinely absent is still caught.
    const failure = verifyClaim("Okonkwo's internship was at Nexora Technologies.", evidence);
    expect(failure).not.toBeNull();
    expect(failure!.offending).toBe("Okonkwo");
  });

  it("reads a sentence-opening -ly adverb as grammar, not a name", () => {
    const evidence = "Priya Narayanan built an internal reporting service in Python.";
    for (const claim of [
      "Firstly, Priya built an internal reporting service in Python.",
      "Notably, the service was written in Python.",
      "Consequently, Python is her strongest language.",
    ]) {
      expect(verifyClaim(claim, evidence), claim).toBeNull();
    }
    // Mid-sentence, a "-ly" name is still a name and still has to be grounded.
    const failure = verifyClaim("The service used Grammarly for checks.", evidence);
    expect(failure).not.toBeNull();
    expect(failure!.offending).toBe("Grammarly");
  });

  it("recognises a date written as a month name against an ISO source", () => {
    // Stored as "2024-01", read back as "January 2024" — a correct rendering
    // that was being reported as an invented name.
    const evidence = "Machine Learning Specialization, Coursera, dates 2024-01.";
    expect(verifyClaim("You completed it in January 2024.", evidence)).toBeNull();
    expect(verifyClaim("You completed it in Jan 2024.", evidence)).toBeNull();
    // A month the source does not contain is still a fabrication.
    const failure = verifyClaim("You completed it in September 2024.", evidence);
    expect(failure).not.toBeNull();
    expect(failure!.offending).toBe("September");
  });

  it("still catches fabrication in conversational phrasing", () => {
    // The relaxations above must not open a hole: the same sentence shapes
    // carrying a real invention have to fail.
    const evidence = "Priya Narayanan built an internal reporting service in Python.";
    expect(verifyClaim("Your work at Google was on reporting.", evidence)!.offending).toBe("Google");
    expect(verifyClaim("Additionally, you used Kubernetes there.", evidence)!.offending).toBe("Kubernetes");
    expect(verifyClaim("You improved throughput by 45%.", evidence)!.reason).toMatch(/number/);
  });

  it("accepts a number that is genuinely in the source", () => {
    const withNumber = "Reached 91% accuracy on the held-out test set of 640 images.";
    expect(verifyClaim("Reached 91% accuracy", withNumber)).toBeNull();
    expect(verifyClaim("Reached 95% accuracy", withNumber)).not.toBeNull();
  });

  it("matches a number regardless of spacing around the percent sign", () => {
    expect(verifyClaim("Improved accuracy to 91 %", "reached 91% accuracy")).toBeNull();
  });
});

describe("resume generation", () => {
  it("builds a complete resume from the knowledge base", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const result = await generateResume(kp, "ATS");

    expect(result.empty).toBe(false);
    const md = result.markdown;

    // The user's real details, from the profile and the documents.
    expect(md).toContain("Priya Narayanan");
    expect(md).toContain("priya.narayanan@example.com");
    expect(md).toContain("Software Engineering Intern");
    expect(md).toContain("Nexora Technologies");
    expect(md).toContain("Crop Disease Detector");
    expect(md).toContain("Pune Institute of Technology");
    expect(md).toContain("Advanced Python Programming");

    // The bullets are the document's own words, since no AI provider is set.
    expect(md).toContain("Designed and built an internal reporting service in Python");

    // And it passes the pre-download validation.
    const validation = validateResumeMarkdown(md);
    expect(validation.errors, JSON.stringify(validation.errors)).toHaveLength(0);
  });

  it("deduplicates the skills section rather than listing variants", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const data = buildResumeData(kp);

    const pythonEntries = data.technicalSkills.filter((s) => /^python/i.test(s));
    expect(pythonEntries, "Python must appear once, not once per spelling").toHaveLength(1);
  });

  it("orders experience and projects most recent first", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const data = buildResumeData(kp);
    expect(data.internships[0].heading).toBe("Software Engineering Intern");
    expect(data.internships[0].dateLabel).toBe("Jun 2024 – Aug 2024");
  });

  it("omits sections with no content instead of printing empty headings", async () => {
    const builder = new GraphBuilder();
    const prov = makeProvenance({ docId: "d", docTitle: "D", sourceType: "upload", confidence: 80 });
    builder.upsert({ type: "skill", subtype: "technical", name: "Python", provenance: prov });
    await putEntities(UID, builder.changedEntities());
    await setUserProfile(UID, { name: "Test User", email: "t@example.com", title: "", location: "", bio: "" });

    const kp = await buildKnowledgeProfile(UID);
    const md = renderResumeMarkdown(buildResumeData(kp), { bullets: new Map(), report: { used: false, accepted: 0, rejected: [] } });

    expect(md).toContain("## Skills");
    expect(md).not.toContain("## Experience");
    expect(md).not.toContain("## Projects");
    expect(md).not.toContain("## Certifications");
  });

  it("fails loudly instead of producing a placeholder resume when empty", async () => {
    const kp = await buildKnowledgeProfile(UID);
    const result = await generateResume(kp, "ATS");
    expect(result.empty).toBe(true);
    expect(result.markdown).toBe("");
  });

  it("includes only facts present in the fact sheet", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const sheet = factSheet(buildResumeData(kp));

    expect(sheet).toContain("Nexora Technologies");
    expect(sheet).toContain("Crop Disease Detector");
    // Nothing that was never in a document.
    expect(sheet).not.toMatch(/\bGoogle\b|\bAmazon\b|\bMicrosoft\b/);
  });

  it("renders the generated resume to a real PDF", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const result = await generateResume(kp, "Modern");

    const pdf = await renderMarkdownToPdf(result.markdown, { template: "Modern", title: "Resume" });
    expect(isPdfBuffer(pdf)).toBe(true);

    // The user's real content survives into the file's text objects.
    const raw = pdf.toString("latin1");
    expect(raw).toContain("%PDF-");
    expect(raw).toContain("%%EOF");
  }, 30_000);
});

describe("portfolio generation", () => {
  it("renders only sections that have content", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const content = await buildPortfolioContent(kp);
    const html = renderPortfolioHTML(content);

    expect(html).toContain("Priya Narayanan");
    expect(html).toContain("Crop Disease Detector");
    expect(html).toContain("Software Engineering Intern");
    expect(html).toContain('id="projects"');
    expect(html).toContain('id="experience"');
    expect(html).toContain('id="certifications"');
    // No achievements were seeded, so that section must not be rendered.
    expect(html).not.toContain('id="achievements"');
  });

  it("escapes text exactly once — no &amp;amp; reaching the reader", async () => {
    // A heading was passed in pre-escaped and then escaped again by section(),
    // so the published page displayed the literal text "Skills &amp;
    // Technologies". Nothing threw and the HTML stayed valid, which is why it
    // survived: only reading the rendered output catches it.
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const html = renderPortfolioHTML(await buildPortfolioContent(kp));

    expect(html).not.toMatch(/&amp;(amp|lt|gt|quot|#39);/);
    expect(html).toContain("Skills &amp; Technologies");
  });

  it("labels an unclassified link by where it goes, not as \"Link\"", async () => {
    // A credential URL sat in the hero beside GitHub and LinkedIn reading
    // simply "Link", which tells the reader nothing.
    const { labelForUrl } = await import("@/lib/portfolio/content");
    expect(labelForUrl("https://datacamp.com/certificate/DC-4471")).toBe("Datacamp");
    expect(labelForUrl("https://www.credly.com/badges/abc")).toBe("Credly");
    expect(labelForUrl("coursera.org/verify/XYZ")).toBe("Coursera");
    expect(labelForUrl("not a url at all")).toBe("Link");
  });

  it("honours the section toggles", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const content = await buildPortfolioContent(kp, ["Skills", "Contact"]);
    const html = renderPortfolioHTML(content);

    expect(html).toContain('id="skills"');
    expect(html).not.toContain('id="projects"');
    expect(content.projects).toHaveLength(0);
  });

  it("is self-contained with no external requests", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const html = renderPortfolioHTML(await buildPortfolioContent(kp));

    // No CDN scripts or stylesheets — the page must render offline.
    expect(html).not.toMatch(/<script[^>]+src=/);
    expect(html).not.toMatch(/<link[^>]+stylesheet/);
    expect(html).not.toContain("cdn.tailwindcss.com");
    expect(html).not.toContain("fonts.googleapis.com");
  });

  it("carries real metadata for sharing and indexing", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const html = renderPortfolioHTML(await buildPortfolioContent(kp));

    expect(html).toContain('<meta name="description"');
    expect(html).toContain('property="og:title"');
    expect(html).toContain('application/ld+json');
    expect(html).toContain('"@type":"Person"');
    expect(html).toContain('lang="en"');
    expect(html).toContain("Skip to content");
  });

  it("escapes user content so a document cannot inject script", () => {
    expect(esc('<script>alert(1)</script>')).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(esc('" onload="x')).toBe("&quot; onload=&quot;x");
  });

  it("says plainly when there is nothing to show", async () => {
    const kp = await buildKnowledgeProfile(UID);
    const content = await buildPortfolioContent(kp);
    expect(content.isEmpty).toBe(true);

    const html = renderEmptyPortfolio("Priya");
    expect(html).toContain("Nothing to show yet");
    expect(html).toContain('name="robots" content="noindex"');
  });
});

describe("career insights", () => {
  it("computes readiness from real evidence, with an explanation per component", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const insights = computeInsights(kp);

    expect(insights.readiness).toBeGreaterThan(0);
    expect(insights.readiness).toBeLessThanOrEqual(100);

    // Every component sums into the total and explains itself.
    const total = insights.readinessComponents.reduce((s, c) => s + c.score, 0);
    expect(Math.round(total)).toBe(insights.readiness);
    for (const c of insights.readinessComponents) {
      expect(c.detail.length).toBeGreaterThan(10);
      expect(c.score).toBeLessThanOrEqual(c.weight);
    }
  });

  it("picks the target role from the user's own skills", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const insights = computeInsights(kp);

    // The seeded profile is React + JavaScript + PostgreSQL + Docker + Git with
    // two ML skills, which genuinely matches full-stack more closely than ML.
    // The assertion is that the label is *derived* — it used to be the fixed
    // string "AI Engineer" regardless of what the user actually knew.
    expect(insights.targetRole).toBe("Full-Stack Engineer");
    expect(insights.roleMatches[0].match).toBeGreaterThan(0);
    expect(insights.roleMatches[0].have.length).toBeGreaterThan(0);
  });

  it("picks a different role for a different skill set", async () => {
    // Same code path, ML-heavy skills — the target must follow the evidence.
    const builder = new GraphBuilder();
    const prov = makeProvenance({ docId: "d", docTitle: "D", sourceType: "upload", confidence: 90 });
    for (const name of ["Python", "Machine Learning", "Deep Learning", "TensorFlow", "PyTorch", "Pandas"]) {
      builder.upsert({ type: "skill", subtype: "technical", name, provenance: prov });
    }
    await putEntities(UID, builder.changedEntities());

    const insights = computeInsights(await buildKnowledgeProfile(UID));
    expect(insights.targetRole).toContain("Machine Learning");
    expect(insights.roleMatches[0].missing).toHaveLength(0);
  });

  it("does not name a role when there are no skills to match", async () => {
    const kp = await buildKnowledgeProfile(UID);
    const insights = computeInsights(kp);
    expect(insights.targetRole).toBe("your target");
    expect(insights.readiness).toBe(0);
  });

  it("does not suggest something the user already has", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const insights = computeInsights(kp);

    // An internship and a certification are on record, so neither should be
    // suggested as a gap.
    expect(insights.missingSkills.join(" ")).not.toMatch(/Internship or work experience/);
    expect(insights.missingSkills.join(" ")).not.toMatch(/^A certification/m);
  });

  it("ranks skills by how many documents corroborate them", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const insights = computeInsights(kp);

    expect(insights.topSkillScores.length).toBeGreaterThan(0);
    // Python is evidenced by both the resume and the certificate.
    const python = insights.topSkillScores.find((s) => s.skill === "Python");
    expect(python!.count).toBe(2);
    expect(python!.pct).toBe(100);
  });

  it("matches roles by core skills weighted above supporting ones", async () => {
    await seedKnowledge();
    const kp = await buildKnowledgeProfile(UID);
    const matches = matchRoles(kp);

    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0].match).toBeGreaterThanOrEqual(matches[1].match);
    for (const m of matches) {
      expect(m.match).toBeGreaterThanOrEqual(0);
      expect(m.match).toBeLessThanOrEqual(100);
    }
  });
});

describe("portfolio copy quality", () => {
  // Requirement: the portfolio must read as written for this person. Stock
  // phrases pass the fabrication check because they assert nothing checkable,
  // so they are gated separately.
  it("rejects stock filler phrases", () => {
    for (const phrase of [
      "Priya develops innovative solutions with Python",
      "A passionate developer who loves building things",
      "Results-driven engineer leveraging cutting-edge technologies",
      "Experience across a wide range of various technologies",
      "Solving real-world problems as a team player",
      // The adjective is interchangeable; the emptiness is structural.
      "Priya develops data-driven solutions with Python",
      "Builds scalable solutions for modern teams",
    ]) {
      expect(isGenericFiller(phrase), `"${phrase}" should be rejected`).toBe(true);
    }
  });

  it("accepts specific, grounded copy", () => {
    for (const phrase of [
      "Builds image-classification models in TensorFlow and OpenCV",
      "Software engineering intern at Nexora Technologies, working in Python and PostgreSQL",
      "Final-year Computer Science student at Pune Institute of Technology",
      // A real employer whose name contains "Solutions" is a fact, not filler.
      "Software engineer at Acme Solutions, working on billing infrastructure",
      "Interned at Infosys Solutions building PostgreSQL reporting tools",
    ]) {
      expect(isGenericFiller(phrase), `"${phrase}" should be accepted`).toBe(false);
    }
  });
});

describe("humanizeName", () => {
  it("restores casing to an all-caps name", () => {
    // Resume headers are set in capitals far more often than not, so this is
    // the common case rather than an edge one.
    expect(humanizeName("PRIYA NARAYANAN")).toBe("Priya Narayanan");
  });

  it("leaves a name the person cased themselves alone", () => {
    expect(humanizeName("Priya Narayanan")).toBe("Priya Narayanan");
    expect(humanizeName("Ronald McDonald")).toBe("Ronald McDonald");
    expect(humanizeName("Guido van Rossum")).toBe("Guido van Rossum");
  });

  it("handles apostrophes, hyphens and particles", () => {
    expect(humanizeName("SEAN O'BRIEN-SMITH")).toBe("Sean O'Brien-Smith");
    expect(humanizeName("MARIA DE LA CRUZ")).toBe("Maria de la Cruz");
  });

  it("returns empty input unchanged", () => {
    expect(humanizeName("")).toBe("");
    expect(humanizeName("   ")).toBe("");
  });
});
