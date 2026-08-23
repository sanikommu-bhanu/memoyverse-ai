/**
 * Tests for the sharded, line-cited extractor.
 *
 * The behaviour worth pinning is not "does it call the model" — it is the two
 * places where speed could quietly cost correctness: the citation format, and
 * the grounding rule that replaced the quote check.
 */
import { describe, it, expect } from "vitest";
import {
  numberLines,
  filterUncited,
  emptyExtraction,
  shardsFor,
} from "../lib/knowledge/shards";
import { RESUME } from "./fixtures";
import type { Extraction } from "../lib/knowledge/schema";

/** Builds a valid Extraction carrying only the items under test. */
function withItems(partial: Partial<Extraction>): Extraction {
  return { ...emptyExtraction("resume", "test.pdf"), ...partial } as Extraction;
}

describe("numberLines", () => {
  it("numbers from 1 and drops blank lines", () => {
    const { prompt, lines } = numberLines("alpha\n\n\nbeta\n  \ngamma", 10_000);
    expect(prompt).toBe("1| alpha\n2| beta\n3| gamma");
    expect(lines).toEqual(["alpha", "beta", "gamma"]);
  });

  it("keeps line numbers usable as indices into lines", () => {
    const { lines } = numberLines(RESUME, 10_000);
    // The contract the whole citation scheme rests on: cited line n is
    // lines[n - 1]. A regression here silently reattributes every fact in the
    // document to the wrong sentence.
    const n = lines.findIndex((l) => /EDUCATION/i.test(l)) + 1;
    expect(n).toBeGreaterThan(0);
    expect(lines[n - 1]).toMatch(/EDUCATION/i);
  });

  it("stops at the character budget rather than truncating mid-corpus", () => {
    const { lines } = numberLines("aaaa\nbbbb\ncccc\ndddd", 22);
    expect(lines.length).toBeLessThan(4);
    expect(lines[0]).toBe("aaaa");
  });
});

describe("shardsFor", () => {
  it("does not ask a certificate for employment or projects", () => {
    const ids = shardsFor("certificate");
    expect(ids).not.toContain("experience");
    expect(ids).not.toContain("projects");
    expect(ids).toContain("credentials");
  });

  it("asks a resume for everything", () => {
    expect(shardsFor("resume")).toHaveLength(5);
  });
});

describe("filterUncited", () => {
  const doc = "B.E. Computer Science, Pune Institute of Technology\n2021 - 2025\nCGPA: 8.4";

  it("keeps a degree the model expanded from an abbreviation", () => {
    // The exact regression that motivated the per-field rule: the page says
    // "B.E.", the model returned "Bachelor of Engineering", and scoring the
    // fields joined together dropped a real degree from a real university.
    const { data, dropped } = filterUncited(
      withItems({
        education: [
          {
            degree: "Bachelor of Engineering",
            field: "Computer Science",
            organization: "Pune Institute of Technology",
            evidence: "B.E. Computer Science, Pune Institute of Technology",
            confidence: 85,
          },
        ] as Extraction["education"],
      }),
      doc,
    );
    expect(data.education).toHaveLength(1);
    expect(dropped.education).toBeUndefined();
  });

  it("drops an item whose organization is not in the document", () => {
    const { data, dropped } = filterUncited(
      withItems({
        experience: [
          {
            role: "Intern",
            organization: "Globex Corporation",
            kind: "internship",
            highlights: [],
            technologies: [],
            skills: [],
            evidence: "B.E. Computer Science, Pune Institute of Technology",
            confidence: 85,
          },
        ] as Extraction["experience"],
      }),
      doc,
    );
    expect(data.experience).toHaveLength(0);
    expect(dropped.experience).toBe(1);
  });

  it("drops an invented item even when it cites a real line", () => {
    // The loophole the quote check left open. The evidence here is a verbatim
    // sentence from the document, so a quote-based check passes it; nothing it
    // names is in the document, so this one must not.
    const { data } = filterUncited(
      withItems({
        skills: [
          {
            name: "Rust",
            kind: "technical",
            evidence: "B.E. Computer Science, Pune Institute of Technology",
            confidence: 90,
          },
        ] as Extraction["skills"],
      }),
      doc,
    );
    expect(data.skills).toHaveLength(0);
  });

  it("does not let a real organization smuggle in an invented role", () => {
    // The failure mode the "one self-name must match" half of the rule exists
    // for. The university is genuinely on the page; the title is not, and a
    // rule that stopped at verifying the external name would print it.
    const { data, dropped } = filterUncited(
      withItems({
        experience: [
          {
            role: "Chief Architect",
            organization: "Pune Institute of Technology",
            kind: "work",
            highlights: [],
            technologies: [],
            skills: [],
            evidence: "B.E. Computer Science, Pune Institute of Technology",
            confidence: 85,
          },
        ] as Extraction["experience"],
      }),
      doc,
    );
    expect(data.experience).toHaveLength(0);
    expect(dropped.experience).toBe(1);
  });

  it("keeps a skill that genuinely appears", () => {
    const { data } = filterUncited(
      withItems({
        skills: [
          { name: "Computer Science", kind: "technical", evidence: "x", confidence: 90 },
        ] as Extraction["skills"],
      }),
      doc,
    );
    expect(data.skills).toHaveLength(1);
  });
});
