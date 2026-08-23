/**
 * Tests for job-description tailoring and ATS scoring.
 *
 * The property that matters most is negative: tailoring must never put a skill
 * on the resume that the candidate's documents do not support. A test suite
 * that only checked the reordering would pass just as happily on a version
 * that "helpfully" filled the gaps in.
 */
import { describe, expect, it } from "vitest";
import {
  extractRequirements,
  matchRequirements,
  scoreResume,
  tailorResume,
} from "@/lib/resume/tailor";
import type { ResumeData, ResumeEntry } from "@/lib/resume/data";

function entry(over: Partial<ResumeEntry> & { entityId: string; heading: string }): ResumeEntry {
  return {
    bullets: [],
    technologies: [],
    sourceText: "",
    sourceDocIds: [],
    sortValue: 0,
    ...over,
  };
}

/** A candidate who does Python/ML work and has never touched Kubernetes. */
function candidate(): ResumeData {
  return {
    contact: {
      name: "Priya Narayanan",
      email: "priya@example.com",
      phone: "+91 98220 41055",
      location: "Pune, India",
      links: [{ label: "GitHub", url: "https://github.com/priyan" }],
    },
    technicalSkills: ["React", "Python", "TensorFlow", "PostgreSQL"],
    softSkills: ["Teamwork"],
    experience: [],
    internships: [
      entry({
        entityId: "e1",
        heading: "Intern",
        organization: "Nexora Technologies",
        technologies: ["Python", "PostgreSQL"],
        bullets: [{ text: "Built internal reporting tools in Python", sourceDocIds: ["d1"] }],
      }),
    ],
    projects: [
      entry({
        entityId: "p_web",
        heading: "Campus Bus Tracker",
        technologies: ["React"],
        bullets: [{ text: "Built a React web app showing live shuttle positions", sourceDocIds: ["d1"] }],
      }),
      entry({
        entityId: "p_ml",
        heading: "Crop Disease Detector",
        technologies: ["TensorFlow", "Python"],
        bullets: [{ text: "Trained a model on 3200 labelled images", sourceDocIds: ["d2"] }],
      }),
    ],
    education: [entry({ entityId: "ed1", heading: "B.E. Computer Science" })],
    certifications: [],
    achievements: [],
    isEmpty: false,
    sourceDocumentCount: 3,
  };
}

const ML_POSTING = `Machine Learning Engineer

Requirements
- Strong Python and TensorFlow experience
- Familiarity with Machine Learning workflows
- Kubernetes for model serving

Nice to have
- React for internal dashboards
`;

describe("extractRequirements", () => {
  it("finds the skills a posting names, weighted by section", () => {
    const reqs = extractRequirements(ML_POSTING);
    const byName = Object.fromEntries(reqs.map((r) => [r.name, r]));

    expect(byName["Python"]?.weight).toBe("required");
    expect(byName["TensorFlow"]?.weight).toBe("required");
    expect(byName["Kubernetes"]?.weight).toBe("required");
    // Under the "Nice to have" heading, so it must not be scored as essential.
    expect(byName["React"]?.weight).toBe("preferred");
  });

  it("treats spelling variants as one requirement", () => {
    const reqs = extractRequirements("We need Postgres. Deep PostgreSQL knowledge required.");
    const postgres = reqs.filter((r) => r.name === "PostgreSQL");
    expect(postgres).toHaveLength(1);
    expect(postgres[0].mentions).toBe(2);
  });

  it("prefers the longest known name over its parts", () => {
    const reqs = extractRequirements("Experience with Machine Learning is required.");
    expect(reqs.map((r) => r.name)).toContain("Machine Learning");
  });
});

describe("matchRequirements", () => {
  it("separates what the candidate evidences from what they do not", () => {
    const matched = matchRequirements(candidate(), extractRequirements(ML_POSTING));
    const met = matched.filter((m) => m.met).map((m) => m.name);
    const unmet = matched.filter((m) => !m.met).map((m) => m.name);

    expect(met).toEqual(expect.arrayContaining(["Python", "TensorFlow", "React"]));
    expect(unmet).toContain("Kubernetes");
  });
});

describe("tailorResume", () => {
  it("moves the posting-relevant project to the top", () => {
    const before = candidate();
    expect(before.projects[0].entityId).toBe("p_web");

    const { data } = tailorResume(before, ML_POSTING);
    // The ML project matches two required skills; the React one matches a
    // preferred skill. For a machine-learning posting the ML project leads.
    expect(data.projects[0].entityId).toBe("p_ml");
  });

  it("leads the skills section with what the posting asks for", () => {
    const { data } = tailorResume(candidate(), ML_POSTING);
    expect(data.technicalSkills.slice(0, 2)).toEqual(
      expect.arrayContaining(["Python", "TensorFlow"]),
    );
  });

  it("never adds a skill the candidate has no evidence for", () => {
    // The load-bearing test. Kubernetes is required by the posting and absent
    // from every document, so it must appear in the gap report and nowhere on
    // the resume itself.
    const { data, report } = tailorResume(candidate(), ML_POSTING);

    expect(report.gaps.map((g) => g.name)).toContain("Kubernetes");
    expect(data.technicalSkills).not.toContain("Kubernetes");

    const everything = JSON.stringify({
      skills: data.technicalSkills,
      soft: data.softSkills,
      entries: [...data.experience, ...data.internships, ...data.projects],
    });
    expect(everything).not.toMatch(/kubernetes/i);
  });

  it("does not reorder when the posting matches nothing", () => {
    const before = candidate();
    const { data } = tailorResume(before, "We are hiring a pastry chef. Must know lamination.");
    expect(data.projects.map((p) => p.entityId)).toEqual(
      before.projects.map((p) => p.entityId),
    );
  });
});

describe("scoreResume", () => {
  it("scores against a posting and explains every shortfall", () => {
    const report = scoreResume(candidate(), ML_POSTING);

    expect(report.generic).toBe(false);
    expect(report.score).toBeGreaterThan(0);
    expect(report.score).toBeLessThanOrEqual(100);

    // Every component that scored below full marks must say what to do about
    // it. A number with no instruction is the complaint about every other tool.
    for (const c of report.components) {
      if (c.score < 100) expect(c.advice, `${c.label} scored ${c.score} with no advice`).toBeTruthy();
    }
  });

  it("still scores without a posting, and says the score is generic", () => {
    const report = scoreResume(candidate());
    expect(report.generic).toBe(true);
    expect(report.matched).toHaveLength(0);
    // Weights are renormalised, so a resume missing only the keyword component
    // is not capped below 100.
    expect(report.score).toBeGreaterThan(50);
  });

  it("rewards a resume that meets every requirement over one that does not", () => {
    const strong = candidate();
    strong.technicalSkills = [...strong.technicalSkills, "Kubernetes"];
    expect(scoreResume(strong, ML_POSTING).score).toBeGreaterThan(
      scoreResume(candidate(), ML_POSTING).score,
    );
  });
});
