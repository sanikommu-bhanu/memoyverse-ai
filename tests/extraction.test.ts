/**
 * Tests for the extraction schema and the evidence-grounding rule.
 *
 * These cover the boundary where untrusted model output becomes stored
 * knowledge. Every case here is a way a language model can produce something
 * that looks structurally fine and is factually invented.
 */
import { describe, expect, it } from "vitest";
import {
  EVIDENCE_THRESHOLD,
  evidenceScore,
  filterUngrounded,
  isGrounded,
  validateExtraction,
  ExtractionSchema,
} from "@/lib/knowledge/schema";
import { guessDocumentKind, heuristicExtract, deriveYear } from "@/lib/knowledge/extract";
import { CERTIFICATE, INTERNSHIP_LETTER, PROJECT_REPORT, RESUME } from "./fixtures";

const MINIMAL = {
  documentKind: "resume",
  title: "Test Resume",
  summary: "A resume for testing purposes with enough text.",
};

describe("schema validation", () => {
  it("accepts a minimal well-formed extraction and defaults the lists", () => {
    const outcome = validateExtraction(MINIMAL);
    expect(outcome.ok).toBe(true);
    expect(outcome.data!.skills).toEqual([]);
    expect(outcome.data!.confidence).toBe(70);
  });

  it("rejects an extraction missing required fields", () => {
    const outcome = validateExtraction({ documentKind: "resume" });
    expect(outcome.ok).toBe(false);
    expect(outcome.errors).toContain("title");
  });

  it("truncates an over-long quote rather than failing the whole document", () => {
    // A model that quotes a paragraph where a sentence would do used to cost a
    // full re-extraction call — the most expensive thing the pipeline does.
    const long = "Trained an image classification model to identify leaf disease. ".repeat(12);
    expect(long.length).toBeGreaterThan(600);
    const outcome = validateExtraction({
      ...MINIMAL,
      projects: [{ name: "Crop Disease Detector", evidence: long, confidence: 85 }],
    });
    expect(outcome.ok).toBe(true);
    const kept = outcome.data!.projects[0].evidence;
    expect(kept.length).toBeLessThanOrEqual(600);
    // The surviving prefix is still verbatim, so the grounding check still holds.
    expect(isGrounded(kept, long)).toBe(true);
  });

  it("rejects an item with no evidence quote", () => {
    const outcome = validateExtraction({
      ...MINIMAL,
      skills: [{ name: "Python", kind: "technical" }],
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.errors).toMatch(/evidence/);
  });

  it("drops a date it cannot parse rather than storing it", () => {
    const outcome = validateExtraction({
      ...MINIMAL,
      certifications: [{
        name: "Some Cert", issueDate: "sometime in spring",
        evidence: "Some Cert issued", confidence: 80,
      }],
    });
    // The guarantee is that an unreadable date is never stored — not that it
    // takes the rest of the document down with it. The certification itself is
    // real and evidenced, so it is kept with no date.
    expect(outcome.ok).toBe(true);
    expect(outcome.data!.certifications[0].issueDate).toBeUndefined();
    expect(outcome.data!.certifications[0].name).toBe("Some Cert");
  });

  it("keeps the document when an optional date is stated as absent", () => {
    // The regression this exists for: a certificate that never expires made the
    // model write "N/A" into expiryDate, which invalidated the whole extraction
    // and cost the document every skill and project in it.
    for (const expiryDate of ["N/A", "None", "Does not expire", "Lifetime", "—"]) {
      const outcome = validateExtraction({
        ...MINIMAL,
        skills: [{ name: "Python", kind: "technical", evidence: "used Python", confidence: 80 }],
        certifications: [{
          name: "Some Cert", issueDate: "2024-03", expiryDate,
          evidence: "Some Cert issued", confidence: 80,
        }],
      });
      expect(outcome.ok, `${expiryDate} should not invalidate the extraction`).toBe(true);
      expect(outcome.data!.certifications[0].expiryDate).toBeUndefined();
      expect(outcome.data!.skills).toHaveLength(1);
    }
  });

  it("normalizes the human date formats documents actually use", () => {
    const cases: [string, string][] = [
      ["12 March 2024", "2024-03-12"],
      ["May 2024", "2024-05"],
      ["March 12, 2024", "2024-03-12"],
      ["Issued 2023", "2023"],
    ];
    for (const [input, expected] of cases) {
      const outcome = validateExtraction({
        ...MINIMAL,
        certifications: [{ name: "C", issueDate: input, evidence: "C issued", confidence: 80 }],
      });
      expect(outcome.ok, `${input} should parse`).toBe(true);
      expect(outcome.data!.certifications[0].issueDate, input).toBe(expected);
    }
  });

  it("accepts every date format real documents use", () => {
    for (const issueDate of ["2024", "2024-05", "2024-05-12", "Present", "current"]) {
      const outcome = validateExtraction({
        ...MINIMAL,
        certifications: [{ name: "C", issueDate, evidence: "C issued", confidence: 80 }],
      });
      expect(outcome.ok, `${issueDate} should be accepted`).toBe(true);
    }
  });

  it("rejects an unknown document kind", () => {
    expect(validateExtraction({ ...MINIMAL, documentKind: "invoice" }).ok).toBe(false);
  });

  it("rejects a non-object response", () => {
    expect(validateExtraction("not json").ok).toBe(false);
    expect(validateExtraction(null).ok).toBe(false);
    expect(validateExtraction([]).ok).toBe(false);
  });

  it("caps list lengths so one bad response cannot flood the database", () => {
    const outcome = validateExtraction({
      ...MINIMAL,
      skills: Array.from({ length: 200 }, (_, i) => ({
        name: `Skill${i}`, kind: "technical", evidence: `Skill${i} appears`, confidence: 80,
      })),
    });
    expect(outcome.ok).toBe(false);
  });

  it("strips empty optional strings rather than storing them as values", () => {
    const parsed = ExtractionSchema.parse({
      ...MINIMAL,
      projects: [{ name: "P", description: "", url: "", evidence: "P was built", confidence: 80 }],
    });
    expect(parsed.projects[0].description).toBeUndefined();
    expect(parsed.projects[0].url).toBeUndefined();
  });
});

describe("evidence grounding", () => {
  const doc = "Priya worked as a Software Engineering Intern at Nexora Technologies from June 2024.";

  it("scores an exact quote as fully grounded", () => {
    expect(evidenceScore("Software Engineering Intern", doc)).toBe(1);
  });

  it("tolerates the whitespace damage PDF extraction produces", () => {
    expect(evidenceScore("Software   Engineering\nIntern", doc)).toBe(1);
  });

  it("tolerates smart quotes and case differences", () => {
    expect(evidenceScore("SOFTWARE ENGINEERING INTERN", doc)).toBe(1);
  });

  it("scores an invented quote as ungrounded", () => {
    // The model's favourite fabrication: a plausible achievement nobody wrote.
    expect(evidenceScore("led a team of twelve engineers at Google", doc)).toBeLessThan(EVIDENCE_THRESHOLD);
    expect(isGrounded("led a team of twelve engineers at Google", doc)).toBe(false);
  });

  it("scores a partially-invented quote below the threshold", () => {
    expect(
      isGrounded("Software Engineering Intern at Microsoft Research in London", doc),
    ).toBe(false);
  });

  it("treats a missing quote as ungrounded", () => {
    expect(isGrounded(undefined, doc)).toBe(false);
    expect(isGrounded("", doc)).toBe(false);
  });

  it("requires a single-word quote to actually be in the document", () => {
    expect(evidenceScore("Nexora", doc)).toBe(1);
    expect(evidenceScore("Google", doc)).toBe(0);
  });
});

describe("filterUngrounded", () => {
  const source = "Priya built a Crop Disease Detector using Python and TensorFlow.";

  it("keeps grounded items and drops invented ones", () => {
    const extraction = ExtractionSchema.parse({
      ...MINIMAL,
      skills: [
        { name: "Python", kind: "technical", evidence: "using Python and TensorFlow", confidence: 90 },
        { name: "Kubernetes", kind: "technical", evidence: "deployed on Kubernetes at scale", confidence: 90 },
      ],
      projects: [
        { name: "Crop Disease Detector", evidence: "built a Crop Disease Detector", confidence: 90 },
        { name: "Payment Gateway", evidence: "shipped a payment gateway handling $2M", confidence: 90 },
      ],
    });

    const { data, dropped } = filterUngrounded(extraction, source);

    expect(data.skills.map((s) => s.name)).toEqual(["Python"]);
    expect(data.projects.map((p) => p.name)).toEqual(["Crop Disease Detector"]);
    expect(dropped.skills).toBe(1);
    expect(dropped.projects).toBe(1);
  });

  it("reports nothing dropped when everything is grounded", () => {
    const extraction = ExtractionSchema.parse({
      ...MINIMAL,
      skills: [{ name: "Python", kind: "technical", evidence: "using Python", confidence: 90 }],
    });
    const { dropped } = filterUngrounded(extraction, source);
    expect(Object.keys(dropped)).toHaveLength(0);
  });
});

describe("document classification", () => {
  it("recognises the document types the extractor has guidance for", () => {
    expect(guessDocumentKind(RESUME, "priya_resume.pdf")).toBe("resume");
    expect(guessDocumentKind(CERTIFICATE, "certificate.pdf")).toBe("certificate");
    expect(guessDocumentKind(INTERNSHIP_LETTER, "letter.pdf")).toBe("internship_letter");
    expect(guessDocumentKind(PROJECT_REPORT, "report.pdf")).toBe("project_report");
    expect(guessDocumentKind("GitHub Repository: user/repo", "repo.md")).toBe("repository");
  });

  it("falls back to other for content it cannot classify", () => {
    expect(guessDocumentKind("milk bread rice", "list.txt")).toBe("other");
  });
});

describe("heuristic extraction", () => {
  it("finds real skills and quotes the line each came from", () => {
    const extraction = heuristicExtract(RESUME, "resume.txt", "resume");
    const names = extraction.skills.map((s) => s.name);
    expect(names).toContain("Python");
    expect(names).toContain("TensorFlow");

    for (const skill of extraction.skills) {
      expect(isGrounded(skill.evidence, RESUME), `${skill.name}'s quote must be in the document`).toBe(true);
    }
  });

  it("classifies soft skills separately from technical ones", () => {
    const extraction = heuristicExtract(
      "Strong Communication and Teamwork alongside Python development.",
      "notes.txt",
      "other",
    );
    const byName = new Map(extraction.skills.map((s) => [s.name, s.kind]));
    expect(byName.get("Communication")).toBe("soft");
    expect(byName.get("Python")).toBe("technical");
  });

  it("extracts an email but not a stray digit run as a phone number", () => {
    const extraction = heuristicExtract(RESUME, "resume.txt", "resume");
    expect(extraction.person?.email).toBe("priya.narayanan@example.com");

    const noPhone = heuristicExtract(
      "The model reached 91% accuracy on 3200 images in 2024.",
      "report.txt",
      "project_report",
    );
    expect(noPhone.person?.phone, "a metric is not a phone number").toBeUndefined();
  });

  it("never fabricates projects or experience it cannot quote", () => {
    const extraction = heuristicExtract(RESUME, "resume.txt", "resume");
    // The rule-based path deliberately claims no structured projects or roles —
    // it cannot identify their boundaries reliably, so it reports none.
    expect(extraction.projects).toHaveLength(0);
    expect(extraction.experience).toHaveLength(0);
  });

  it("produces a schema-valid extraction", () => {
    for (const [text, name] of [[RESUME, "r.txt"], [CERTIFICATE, "c.txt"], ["", "empty.txt"]] as const) {
      const extraction = heuristicExtract(text, name, "other");
      expect(validateExtraction(extraction).ok, `${name} produced invalid output`).toBe(true);
    }
  });
});

describe("deriveYear", () => {
  it("prefers the stated primary year", () => {
    const extraction = ExtractionSchema.parse({ ...MINIMAL, primaryYear: "2023" });
    expect(deriveYear(extraction)).toBe("2023");
  });

  it("falls back to the latest date across extracted items", () => {
    const extraction = ExtractionSchema.parse({
      ...MINIMAL,
      certifications: [{ name: "C", issueDate: "2022-05", evidence: "C issued 2022", confidence: 80 }],
      experience: [{ role: "Intern", endDate: "2024-08", evidence: "Intern until 2024", confidence: 80 }],
    });
    expect(deriveYear(extraction)).toBe("2024");
  });

  it("falls back to the current year when nothing is dated", () => {
    const extraction = ExtractionSchema.parse(MINIMAL);
    expect(deriveYear(extraction)).toBe(String(new Date().getFullYear()));
  });
});
