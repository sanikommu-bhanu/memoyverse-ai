/**
 * A small Markdown parser for the subset the resume generator emits.
 *
 * Deliberately not a general Markdown implementation. The PDF renderer needs
 * typed blocks with inline runs it can lay out itself — headings, paragraphs,
 * list items, and bold/italic/link spans — and a full CommonMark parser would
 * produce an HTML-shaped tree that still has to be converted. Parsing straight
 * to the renderer's own model keeps the mapping explicit and total: every node
 * this produces has exactly one rendering rule.
 *
 * It also has to be tolerant, because the text it parses is user-editable. The
 * resume UI hands the contents of a text area to the PDF route, so malformed
 * markup is expected input, not a bug — unmatched markers degrade to literal
 * text rather than throwing.
 */

export interface InlineRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  /** Destination for a clickable link annotation. */
  link?: string;
}

export type Block =
  | { type: "h1" | "h2" | "h3"; runs: InlineRun[] }
  | { type: "paragraph"; runs: InlineRun[] }
  | { type: "listItem"; runs: InlineRun[] }
  | { type: "rule" };

// ─── Character sanitization ──────────────────────────────────────────────────

/**
 * PDF's standard 14 fonts use WinAnsi encoding, which has no glyph for most of
 * the Unicode punctuation that AI output and PDF text extraction produce. An
 * unmapped codepoint renders as a black box or vanishes, which is exactly the
 * "broken characters" failure a resume cannot ship with — so they are folded to
 * their closest representable equivalents first.
 */
const CHAR_MAP: Record<string, string> = {
  "‘": "'", "’": "'", "‚": ",", "‛": "'",
  "“": '"', "”": '"', "„": '"',
  "–": "–", // en dash — present in WinAnsi, kept
  "—": "—", // em dash — present in WinAnsi, kept
  "―": "-", "−": "-", "‐": "-", "‑": "-",
  "…": "...",
  " ": " ", " ": " ", " ": " ", " ": " ", " ": " ",
  "​": "", "‌": "", "‍": "", "﻿": "",
  "•": "•", // bullet — present in WinAnsi
  "‣": "•", "◦": "•", "●": "•", "▪": "•",
  "✓": "-", "✔": "-", "✗": "-", "✘": "-",
  "→": "->", "←": "<-", "⇒": "=>",
  "­": "",
  "⁄": "/",
  "ʼ": "'",
};

/** Codepoints WinAnsi can represent, beyond plain ASCII. */
const WINANSI_EXTRA = new Set(
  [
    0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160,
    0x2039, 0x0152, 0x017d, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
    0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x017e, 0x0178,
  ],
);

/**
 * Makes a string safe to draw with a standard PDF font. Mapped characters are
 * substituted; anything still unrepresentable is dropped, because a missing
 * ornament is better than a box glyph in the middle of a job title.
 */
export function sanitizeForPdf(input: string): string {
  let out = "";
  for (const ch of input) {
    const mapped = CHAR_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    const code = ch.codePointAt(0)!;
    if (code === 0x09 || code === 0x0a) {
      out += ch;
    } else if (code >= 0x20 && code <= 0x7e) {
      out += ch;
    } else if (code >= 0xa0 && code <= 0xff) {
      out += ch;
    } else if (WINANSI_EXTRA.has(code)) {
      out += ch;
    }
    // Everything else (emoji, CJK, symbols) is omitted.
  }
  return out;
}

// ─── Inline parsing ──────────────────────────────────────────────────────────

/**
 * Splits a line into styled runs.
 *
 * Handles `**bold**`, `*italic*`/`_italic_`, `[label](url)`, backslash escapes
 * and bare URLs. Markers without a closing partner are emitted as literal
 * text — a lone asterisk in "C*" must not swallow the rest of the resume.
 */
export function parseInline(line: string): InlineRun[] {
  const runs: InlineRun[] = [];
  let buffer = "";
  let bold = false;
  let italic = false;
  let i = 0;

  const flush = () => {
    if (!buffer) return;
    runs.push({
      text: buffer,
      ...(bold ? { bold: true } : {}),
      ...(italic ? { italic: true } : {}),
    });
    buffer = "";
  };

  while (i < line.length) {
    const ch = line[i];

    if (ch === "\\" && i + 1 < line.length) {
      buffer += line[i + 1];
      i += 2;
      continue;
    }

    if (ch === "*" && line[i + 1] === "*") {
      // Only treat it as a marker if the matching close actually exists.
      if (bold || line.indexOf("**", i + 2) !== -1) {
        flush();
        bold = !bold;
        i += 2;
        continue;
      }
    }

    if ((ch === "*" || ch === "_") && line[i + 1] !== ch) {
      if (italic || line.indexOf(ch, i + 1) !== -1) {
        flush();
        italic = !italic;
        i += 1;
        continue;
      }
    }

    if (ch === "[") {
      const close = line.indexOf("]", i);
      if (close !== -1 && line[close + 1] === "(") {
        const end = line.indexOf(")", close + 2);
        if (end !== -1) {
          flush();
          const label = line.slice(i + 1, close);
          const url = line.slice(close + 2, end).trim();
          if (label) {
            runs.push({
              text: label,
              link: normalizeLink(url),
              ...(bold ? { bold: true } : {}),
              ...(italic ? { italic: true } : {}),
            });
          }
          i = end + 1;
          continue;
        }
      }
    }

    // Bare URLs become clickable too — resumes routinely paste them raw.
    if (ch === "h" && /^https?:\/\//.test(line.slice(i))) {
      const match = line.slice(i).match(/^https?:\/\/[^\s<>"')\]]+/);
      if (match) {
        flush();
        const url = match[0].replace(/[.,;:]+$/, "");
        runs.push({ text: url, link: url, ...(bold ? { bold: true } : {}) });
        i += url.length;
        continue;
      }
    }

    buffer += ch;
    i += 1;
  }

  flush();
  return runs.filter((r) => r.text.length > 0);
}

/** Adds a scheme to schemeless links and turns bare emails into mailto:. */
function normalizeLink(url: string): string {
  const u = url.trim();
  if (!u) return u;
  if (/^(https?|mailto|tel):/i.test(u)) return u;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u)) return `mailto:${u}`;
  return `https://${u}`;
}

// ─── Block parsing ───────────────────────────────────────────────────────────

/**
 * Parses a Markdown document into renderable blocks.
 *
 * Consecutive non-blank lines join into one paragraph, matching how the resume
 * generator writes contact lines, and blank lines separate blocks.
 */
export function parseMarkdown(markdown: string): Block[] {
  const blocks: Block[] = [];
  const lines = sanitizeForPdf(markdown).split(/\r?\n/);
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const text = paragraph.join(" ").trim();
    if (text) blocks.push({ type: "paragraph", runs: parseInline(text) });
    paragraph = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, "");
    const trimmed = line.trim();

    if (!trimmed) {
      flushParagraph();
      continue;
    }

    if (/^([-*_])\1{2,}$/.test(trimmed.replace(/\s/g, ""))) {
      flushParagraph();
      blocks.push({ type: "rule" });
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      const level = Math.min(heading[1].length, 3) as 1 | 2 | 3;
      blocks.push({
        type: (["h1", "h2", "h3"] as const)[level - 1],
        runs: parseInline(heading[2].trim()),
      });
      continue;
    }

    const listItem = trimmed.match(/^([-*+]|\d+[.)])\s+(.*)$/);
    if (listItem) {
      flushParagraph();
      blocks.push({ type: "listItem", runs: parseInline(listItem[2].trim()) });
      continue;
    }

    paragraph.push(trimmed);
  }

  flushParagraph();
  return blocks;
}

/** Concatenated visible text of a block — used for measurement and validation. */
export function blockText(block: Block): string {
  return block.type === "rule" ? "" : block.runs.map((r) => r.text).join("");
}
