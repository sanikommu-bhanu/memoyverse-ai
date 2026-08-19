import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown, sanitizeForPdf, blockText } from "@/lib/pdf/markdown";
import { countPdfPages, isPdfBuffer, renderMarkdownToPdf, TEMPLATES } from "@/lib/pdf/render";
import { validatePdfBuffer, validateResumeMarkdown } from "@/lib/resume/validate";

const SAMPLE = `# Aditi Sharma

aditi@example.com | +91 98765 43210 | Bengaluru, India | [GitHub](https://github.com/aditi)

## Summary

Backend engineer who builds data pipelines and machine learning services.

## Skills

**Technical:** Python, TensorFlow, PostgreSQL, Docker, AWS

## Experience

### Software Engineering Intern

**Zeta Systems, Bengaluru** — *Jun 2024 – Dec 2024*

- Built an ingestion service handling 4 data sources in Python
- Reduced report generation time from 30 minutes to 4 minutes
- **Technologies:** Python, PostgreSQL, Docker

## Projects

### Retinal Scan Classifier

*2023*

- Trained a convolutional model on 5000 labelled fundus images
- [https://github.com/aditi/retina](https://github.com/aditi/retina)

## Education

### B.Tech Computer Science — RV College of Engineering

**RV College of Engineering** — *2021 – 2025*

## Certifications

- **Deep Learning Specialization** — DeepLearning.AI · Mar 2024
`;

describe("sanitizeForPdf", () => {
  it("folds smart punctuation to representable characters", () => {
    expect(sanitizeForPdf("“quoted” and ‘single’")).toBe('"quoted" and \'single\'');
    expect(sanitizeForPdf("a…b")).toBe("a...b");
  });

  it("keeps en and em dashes, which WinAnsi supports", () => {
    expect(sanitizeForPdf("2021 – 2025")).toBe("2021 – 2025");
    expect(sanitizeForPdf("A — B")).toBe("A — B");
  });

  it("drops glyphs no standard PDF font can draw", () => {
    // Emoji would otherwise render as boxes on the page.
    expect(sanitizeForPdf("Python 🚀 dev")).toBe("Python  dev");
    expect(sanitizeForPdf("✓ done")).toBe("- done");
  });

  it("preserves ordinary latin-1 accents", () => {
    expect(sanitizeForPdf("Café Zürich")).toBe("Café Zürich");
  });
});

describe("parseInline", () => {
  it("parses bold, italic and links", () => {
    const runs = parseInline("**bold** and *italic* and [label](https://x.com)");
    expect(runs.find((r) => r.text === "bold")?.bold).toBe(true);
    expect(runs.find((r) => r.text === "italic")?.italic).toBe(true);
    expect(runs.find((r) => r.text === "label")?.link).toBe("https://x.com");
  });

  it("treats an unmatched marker as literal text", () => {
    // User-edited resume text routinely contains stray asterisks.
    const runs = parseInline("Rated 4* overall");
    expect(runs.map((r) => r.text).join("")).toBe("Rated 4* overall");
  });

  it("honours backslash escapes", () => {
    expect(parseInline("C\\*\\*").map((r) => r.text).join("")).toBe("C**");
  });

  it("makes bare urls clickable", () => {
    const runs = parseInline("see https://github.com/x for more");
    expect(runs.find((r) => r.link)?.link).toBe("https://github.com/x");
  });

  it("adds a scheme to schemeless links and mailto to emails", () => {
    expect(parseInline("[a](github.com/x)")[0].link).toBe("https://github.com/x");
    expect(parseInline("[m](me@x.com)")[0].link).toBe("mailto:me@x.com");
  });
});

describe("parseMarkdown", () => {
  it("produces the expected block types", () => {
    const blocks = parseMarkdown(SAMPLE);
    expect(blocks.some((b) => b.type === "h1")).toBe(true);
    expect(blocks.filter((b) => b.type === "h2").length).toBeGreaterThanOrEqual(5);
    expect(blocks.filter((b) => b.type === "listItem").length).toBeGreaterThanOrEqual(5);
  });

  it("keeps the name as the first heading", () => {
    const blocks = parseMarkdown(SAMPLE);
    expect(blockText(blocks[0])).toBe("Aditi Sharma");
  });
});

describe("renderMarkdownToPdf", () => {
  it("produces a genuine PDF for every template", async () => {
    for (const template of Object.keys(TEMPLATES)) {
      const buf = await renderMarkdownToPdf(SAMPLE, { template, title: "Resume" });
      expect(isPdfBuffer(buf), `${template} produced a non-PDF buffer`).toBe(true);
      expect(buf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      // A trailer is what makes the file readable by a viewer.
      expect(buf.toString("latin1")).toContain("%%EOF");
      expect(countPdfPages(buf)).toBeGreaterThanOrEqual(1);
      expect(buf.length).toBeGreaterThan(2000);
    }
  }, 60_000);

  it("paginates long content instead of clipping it", async () => {
    const long = `# Test Person\n\nx@y.com\n\n` +
      Array.from({ length: 90 }, (_, i) =>
        `### Role Number ${i}\n\n**Company ${i}** — *2020 – 2021*\n\n- Did a thing that took a reasonable number of words to describe properly\n`,
      ).join("\n");
    const buf = await renderMarkdownToPdf(long, { template: "ATS" });
    expect(countPdfPages(buf)).toBeGreaterThan(1);
    expect(validatePdfBuffer(buf).ok).toBe(true);
  }, 60_000);

  /**
   * The ATS test that actually matters.
   *
   * Every word is positioned absolutely, so a PDF can look perfect while
   * containing no space characters at all — the gaps being pure geometry. It
   * renders identically and reads back as "PriyaNarayanan" and
   * "BuiltaningestionserviceinPython". An applicant tracking system parses a
   * resume exactly the way this test does, so a visual check would never have
   * caught it.
   */
  it("emits real space characters so extracted text is readable, not run together", async () => {
    const pdfParse = (await import("pdf-parse")).default;
    for (const template of Object.keys(TEMPLATES)) {
      const buf = await renderMarkdownToPdf(SAMPLE, { template, title: "Resume" });
      const { text } = await pdfParse(buf);

      expect(text, template).toMatch(/Aditi Sharma/);
      expect(text, template).toMatch(/Software Engineering Intern/);
      expect(text, template).toMatch(/Built an ingestion service/);
      // The bullet marker must not fuse to the first word of its item.
      expect(text, template).not.toMatch(/[•–-]\S*Built/);
      // A page of prose with no spaces is the exact failure being guarded.
      const spaces = (text.match(/ /g) ?? []).length;
      expect(spaces, `${template} had ${spaces} spaces`).toBeGreaterThan(80);
    }
  }, 60_000);

  it("refuses to render empty content rather than emitting a blank file", async () => {
    await expect(renderMarkdownToPdf("   ")).rejects.toThrow(/no content/i);
  });
});

describe("validateResumeMarkdown", () => {
  it("accepts a real resume", () => {
    const report = validateResumeMarkdown(SAMPLE);
    expect(report.errors, JSON.stringify(report.errors)).toHaveLength(0);
    expect(report.ok).toBe(true);
  });

  it("rejects undefined values", () => {
    const report = validateResumeMarkdown(SAMPLE.replace("Bengaluru, India", "undefined"));
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.code === "broken_value")).toBe(true);
  });

  it("rejects template placeholders", () => {
    const report = validateResumeMarkdown(SAMPLE.replace("Aditi Sharma", "Your Name"));
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.code === "placeholder")).toBe(true);
  });

  it("rejects an empty document", () => {
    expect(validateResumeMarkdown("").ok).toBe(false);
  });

  it("rejects a document with headings but no content", () => {
    const report = validateResumeMarkdown("# Name\n\n## Experience\n\n## Skills\n");
    expect(report.ok).toBe(false);
  });

  it("warns about a section with nothing under it", () => {
    const withEmpty = SAMPLE + "\n## Publications\n\n## Awards\n\n- Something real here\n";
    const report = validateResumeMarkdown(withEmpty);
    expect(report.warnings.some((w) => w.code === "empty_section")).toBe(true);
  });
});
