/**
 * Pre-flight validation for the resume.
 *
 * Runs between generation and download. The failure this guards against is
 * specific: a resume that looks fine in the preview pane, downloads without
 * error, and reaches an employer containing the word "undefined" or a
 * placeholder name. By the time anyone notices, it has been read.
 *
 * Errors block the download; warnings are reported alongside a successful one.
 * The distinction is whether the document would embarrass the user if sent as
 * is.
 */
import { blockText, parseMarkdown, type Block } from "../pdf/markdown";
import { countPdfPages, isPdfBuffer } from "../pdf/render";

export interface ValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  /** The offending text, when there is a specific one. */
  context?: string;
}

export interface ValidationReport {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

/**
 * Tokens that mean a value failed to render rather than a value the user typed.
 * Matched case-insensitively as whole words so a legitimate "Null Island" or a
 * project genuinely called "NaN" is not caught.
 */
const BROKEN_VALUE_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /\bundefined\b/i, label: "undefined" },
  { pattern: /\bNaN\b/, label: "NaN" },
  { pattern: /\[object Object\]/i, label: "[object Object]" },
  { pattern: /\bnull\b(?!\s*island)/i, label: "null" },
  { pattern: /\{\{[^}]*\}\}/, label: "unsubstituted template placeholder" },
];

/**
 * Placeholder content from resume templates. These are exactly the strings a
 * generator emits when it has no real data, which is the situation this whole
 * system exists to avoid shipping.
 */
const PLACEHOLDER_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /\byour name\b/i, label: "Your Name" },
  { pattern: /\bemail@example\.com\b/i, label: "email@example.com" },
  { pattern: /\bjohn (doe|smith)\b/i, label: "John Doe" },
  { pattern: /\bjane doe\b/i, label: "Jane Doe" },
  { pattern: /\bcity,\s*(country|state)\b/i, label: "City, Country" },
  { pattern: /\blorem ipsum\b/i, label: "Lorem ipsum" },
  { pattern: /\bxxx+\b/i, label: "XXX" },
  { pattern: /\b(todo|tbd|fixme)\b/i, label: "TODO" },
  { pattern: /\bn\/a\b/i, label: "N/A" },
  { pattern: /\b123-456-7890\b/, label: "placeholder phone number" },
  { pattern: /\bcompany name\b/i, label: "Company Name" },
  { pattern: /\blorem\b/i, label: "Lorem" },
];

/** Characters that survive a broken text extraction and look wrong on a page. */
const MOJIBAKE = /[�]|â€™|â€œ|â€|Ã©|Ã¢|Â /;

const MAX_REASONABLE_PAGES = 6;
const MIN_MEANINGFUL_CHARS = 120;

/**
 * Validates the resume's Markdown before it is rendered.
 *
 * Structural checks (a name heading exists, at least one section has content)
 * matter as much as the text checks: a document with a header and nothing under
 * it renders to a perfectly valid, perfectly useless PDF.
 */
export function validateResumeMarkdown(markdown: string): ValidationReport {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  const text = markdown.trim();
  if (!text) {
    return {
      ok: false,
      errors: [
        {
          severity: "error",
          code: "empty",
          message:
            "The resume is empty. Upload documents so MemoryVerse can extract your experience, then generate again.",
        },
      ],
      warnings: [],
    };
  }

  const blocks = parseMarkdown(markdown);
  const visible = blocks.map(blockText).join(" ").trim();

  if (visible.length < MIN_MEANINGFUL_CHARS) {
    errors.push({
      severity: "error",
      code: "too_short",
      message: `The resume has only ${visible.length} characters of content — too little to be a usable document.`,
    });
  }

  for (const { pattern, label } of BROKEN_VALUE_PATTERNS) {
    const match = visible.match(pattern);
    if (match) {
      errors.push({
        severity: "error",
        code: "broken_value",
        message: `The resume contains "${label}", which means a value failed to render.`,
        context: excerpt(visible, match.index ?? 0),
      });
    }
  }

  for (const { pattern, label } of PLACEHOLDER_PATTERNS) {
    const match = visible.match(pattern);
    if (match) {
      errors.push({
        severity: "error",
        code: "placeholder",
        message: `The resume contains the placeholder "${label}" instead of real content.`,
        context: excerpt(visible, match.index ?? 0),
      });
    }
  }

  if (MOJIBAKE.test(visible)) {
    warnings.push({
      severity: "warning",
      code: "encoding",
      message:
        "Some characters did not decode cleanly from the source document. Review the text before sending.",
    });
  }

  // ─── Structure ─────────────────────────────────────────────────────────────
  const headings = blocks.filter((b): b is Extract<Block, { type: "h1" | "h2" | "h3" }> =>
    b.type === "h1" || b.type === "h2" || b.type === "h3",
  );
  const h1 = blocks.find((b) => b.type === "h1");
  if (!h1 || !blockText(h1).trim()) {
    errors.push({
      severity: "error",
      code: "no_name",
      message:
        "The resume has no name heading. Add your name in Profile, or upload a document that contains it.",
    });
  }

  const sections = blocks.filter((b) => b.type === "h2");
  if (!sections.length) {
    errors.push({
      severity: "error",
      code: "no_sections",
      message: "The resume has no sections. There is not enough verified information to build one.",
    });
  }

  // A section heading immediately followed by another heading has no content.
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type !== "h2") continue;
    const next = blocks[i + 1];
    if (!next || next.type === "h2") {
      warnings.push({
        severity: "warning",
        code: "empty_section",
        message: `Section "${blockText(b)}" has no content under it.`,
      });
    }
  }

  if (headings.length && !blocks.some((b) => b.type === "listItem" || b.type === "paragraph")) {
    errors.push({
      severity: "error",
      code: "headings_only",
      message: "The resume contains only headings and no actual content.",
    });
  }

  // ─── Links ─────────────────────────────────────────────────────────────────
  for (const block of blocks) {
    if (block.type === "rule") continue;
    for (const run of block.runs) {
      if (!run.link) continue;
      if (!/^(https?|mailto|tel):/i.test(run.link)) {
        warnings.push({
          severity: "warning",
          code: "bad_link",
          message: `The link on "${run.text}" is not a valid URL and may not be clickable.`,
          context: run.link,
        });
      }
    }
  }

  // ─── Dates ─────────────────────────────────────────────────────────────────
  const currentYear = new Date().getFullYear();
  for (const year of visible.matchAll(/\b(19|20)\d{2}\b/g)) {
    const y = Number(year[0]);
    if (y > currentYear + 1) {
      warnings.push({
        severity: "warning",
        code: "future_date",
        message: `The resume mentions the year ${y}, which is in the future.`,
      });
      break;
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

function excerpt(text: string, index: number): string {
  return text.slice(Math.max(0, index - 40), index + 60).replace(/\s+/g, " ").trim();
}

/**
 * Validates the rendered file itself. Confirms the bytes really are a PDF and
 * that the page count is sane, so a corrupt or runaway render is caught before
 * it is handed to the browser as a download.
 */
export function validatePdfBuffer(buf: Buffer): ValidationReport {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  if (!isPdfBuffer(buf)) {
    errors.push({
      severity: "error",
      code: "not_pdf",
      message: "PDF generation produced a file that is not a valid PDF.",
    });
    return { ok: false, errors, warnings };
  }

  const pages = countPdfPages(buf);
  if (pages < 1) {
    errors.push({
      severity: "error",
      code: "no_pages",
      message: "The generated PDF contains no pages.",
    });
  } else if (pages > MAX_REASONABLE_PAGES) {
    warnings.push({
      severity: "warning",
      code: "too_long",
      message: `The resume is ${pages} pages. Most roles expect one or two — consider trimming.`,
    });
  }

  return { ok: errors.length === 0, errors, warnings };
}

/** Single-line summary of a report, for API error responses. */
export function describeReport(report: ValidationReport): string {
  return report.errors.map((e) => e.message).join(" ");
}
