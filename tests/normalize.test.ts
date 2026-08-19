import { describe, expect, it } from "vitest";
import {
  canonicalizeOrganization,
  canonicalizeSkill,
  canonicalizeUrl,
  dateToYear,
  findMatch,
  isSoftSkill,
  looseKey,
  nameSimilarity,
  normalizeDate,
  formatDateRange,
} from "@/lib/knowledge/normalize";

describe("canonicalizeSkill", () => {
  it("collapses the variants of one skill onto a single key", () => {
    // The exact case from the product spec: four documents, one skill.
    const variants = ["Python", "Python Programming", "python development", "PYTHON"];
    const keys = new Set(variants.map((v) => canonicalizeSkill(v).key));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toBe("python");
  });

  it("gives a technology one professional spelling whatever the model typed", () => {
    // The model writes the same technology three ways across three documents.
    // Only a name that already looks deliberately cased survives untouched, so
    // without a canonical entry "javascript" reached the resume as
    // "Javascript" — which is simply wrong on a professional document.
    for (const [variants, expected] of [
      [["javascript", "Javascript", "JavaScript", "JAVASCRIPT", "js"], "JavaScript"],
      [["opencv", "OpenCV", "Opencv", "OPENCV"], "OpenCV"],
      [["numpy", "NumPy", "Numpy"], "NumPy"],
      [["postgresql", "PostgreSQL", "postgres"], "PostgreSQL"],
      [["github", "GitHub", "Github"], "GitHub"],
      [["graphql", "GraphQL", "Graphql"], "GraphQL"],
      [["typescript", "TypeScript", "Typescript", "ts"], "TypeScript"],
    ] as [string[], string][]) {
      for (const v of variants) {
        expect(canonicalizeSkill(v).display, v).toBe(expected);
      }
      // And all of them must still resolve to one entity, not seven.
      expect(new Set(variants.map((v) => canonicalizeSkill(v).key)).size).toBe(1);
    }
  });

  it("strips course packaging from certificate titles", () => {
    expect(canonicalizeSkill("Advanced Python Programming Fundamentals").key).toBe("python");
    expect(canonicalizeSkill("Introduction to Machine Learning").key).toBe("machinelearning");
    expect(canonicalizeSkill("Complete React Developer Course").key).toBe("react");
  });

  it("strips version numbers and parentheticals", () => {
    expect(canonicalizeSkill("Python (3.11)").key).toBe("python");
    expect(canonicalizeSkill("React 18").key).toBe("react");
  });

  it("resolves abbreviations to their full names", () => {
    expect(canonicalizeSkill("JS").display).toBe("JavaScript");
    expect(canonicalizeSkill("k8s").display).toBe("Kubernetes");
    expect(canonicalizeSkill("nodejs").display).toBe("Node.js");
    expect(canonicalizeSkill("Node.js").key).toBe(canonicalizeSkill("node js").key);
  });

  it("keeps genuinely different skills apart", () => {
    // These pairs are the ones a naive prefix or substring rule would merge.
    expect(canonicalizeSkill("C++").key).not.toBe(canonicalizeSkill("C").key);
    expect(canonicalizeSkill("C#").key).not.toBe(canonicalizeSkill("C").key);
    expect(canonicalizeSkill("React").key).not.toBe(canonicalizeSkill("React Native").key);
    expect(canonicalizeSkill("Java").key).not.toBe(canonicalizeSkill("JavaScript").key);
  });

  it("does not lose a name made entirely of noise words", () => {
    const r = canonicalizeSkill("Fundamentals");
    expect(r.key.length).toBeGreaterThan(0);
  });
});

describe("canonicalizeOrganization", () => {
  it("drops legal suffixes", () => {
    const keys = ["Google LLC", "Google Inc.", "Google"].map((n) => canonicalizeOrganization(n).key);
    expect(new Set(keys).size).toBe(1);
  });

  it("expands abbreviations", () => {
    expect(canonicalizeOrganization("Stanford Univ.").key).toBe(
      canonicalizeOrganization("Stanford University").key,
    );
  });

  it("keeps distinct organizations distinct", () => {
    expect(canonicalizeOrganization("Infosys").key).not.toBe(
      canonicalizeOrganization("Wipro").key,
    );
  });
});

describe("nameSimilarity", () => {
  it("treats an abbreviation and its expansion as the same organization", () => {
    expect(nameSimilarity("Stanford", "Stanford University")).toBeGreaterThan(0.9);
  });

  it("does not merge organizations that share only a generic word", () => {
    expect(nameSimilarity("Data Science Institute", "Data Analytics Institute")).toBeLessThan(0.9);
  });

  it("tolerates a typo", () => {
    expect(nameSimilarity("PostgreSQL", "PostgreSQL")).toBe(1);
    expect(nameSimilarity("Microsoft", "Micrsoft")).toBeGreaterThan(0.85);
  });
});

describe("findMatch", () => {
  const existing = [
    { id: "skill_python", canonicalKey: "python", name: "Python", aliases: ["Python", "Python Programming"] },
    { id: "skill_react", canonicalKey: "react", name: "React", aliases: ["React"] },
  ];

  it("matches on the canonical key", () => {
    expect(findMatch(existing, "python", "Python")?.id).toBe("skill_python");
  });

  it("matches on a recorded alias", () => {
    expect(findMatch(existing, "pythonprogramming", "Python Programming")?.id).toBe("skill_python");
  });

  it("returns null for a genuinely new skill", () => {
    expect(findMatch(existing, "rust", "Rust")).toBeNull();
  });

  it("does not match React Native onto React", () => {
    expect(findMatch(existing, "reactnative", "React Native")).toBeNull();
  });
});

describe("normalizeDate", () => {
  it("parses the formats real documents use", () => {
    expect(normalizeDate("2024")).toBe("2024");
    expect(normalizeDate("2024-05")).toBe("2024-05");
    expect(normalizeDate("May 2024")).toBe("2024-05");
    expect(normalizeDate("May 12, 2024")).toBe("2024-05-12");
    expect(normalizeDate("12 June 2023")).toBe("2023-06-12");
  });

  it("refuses to invent a date it cannot parse", () => {
    expect(normalizeDate("sometime last spring")).toBeUndefined();
    expect(normalizeDate("")).toBeUndefined();
    expect(normalizeDate("Present")).toBeUndefined();
  });

  it("rejects years outside a plausible range", () => {
    expect(normalizeDate("1234")).toBeUndefined();
  });

  it("extracts the year", () => {
    expect(dateToYear("May 2024")).toBe("2024");
    expect(dateToYear("nonsense")).toBeUndefined();
  });
});

describe("misc helpers", () => {
  it("keeps + and # so C, C++ and C# stay distinct", () => {
    expect(looseKey("C++")).toBe("c++");
    expect(looseKey("C#")).toBe("c#");
    expect(looseKey("C")).toBe("c");
  });

  it("strips accents", () => {
    expect(looseKey("Café")).toBe("cafe");
  });

  it("classifies soft skills", () => {
    expect(isSoftSkill("Communication")).toBe(true);
    expect(isSoftSkill("Python")).toBe(false);
  });

  it("normalizes urls for deduplication", () => {
    const a = canonicalizeUrl("https://www.github.com/user/repo/");
    const b = canonicalizeUrl("github.com/user/repo");
    expect(a.key).toBe(b.key);
  });
});

describe("formatDateRange", () => {
  it("renders a stored range the way a reader expects", () => {
    expect(formatDateRange({ start: "2024-06", end: "2024-08" })).toBe("Jun 2024 – Aug 2024");
    expect(formatDateRange({ start: "2021", end: "2025" })).toBe("2021 – 2025");
    expect(formatDateRange({ start: "2024-01", current: true })).toBe("Jan 2024 – Present");
    expect(formatDateRange({ start: "2024-03" })).toBe("Mar 2024");
    expect(formatDateRange(undefined)).toBeUndefined();
  });

  it("drops the day — a career summary does not want that precision", () => {
    expect(formatDateRange({ start: "2024-06-03", end: "2024-08-30" })).toBe("Jun 2024 – Aug 2024");
  });

  it("collapses a range whose ends read the same", () => {
    // "2023 – 2023" is a worse way of writing "2023".
    expect(formatDateRange({ start: "2023", end: "2023" })).toBe("2023");
    expect(formatDateRange({ start: "2024-05", end: "2024-05" })).toBe("May 2024");
  });
});
