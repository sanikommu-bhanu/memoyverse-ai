/**
 * Real PDF generation with PDFKit.
 *
 * This produces an actual PDF document — a page tree with embedded fonts, text
 * objects and link annotations — not an HTML page renamed to `.pdf` and not a
 * screenshot. The text is selectable and machine-readable, which is what makes
 * the output usable by the applicant tracking systems these resumes are aimed
 * at.
 *
 * It replaced a headless-Chromium print pipeline. Chromium was the wrong tool
 * here for two reasons: the bundled binary is Linux-only, so PDF export failed
 * outright in local development on Windows and macOS and fell back to
 * downloading raw HTML; and print-to-PDF gave no control over page breaks, so
 * entries were routinely cut in half across a page boundary. Laying the
 * document out directly costs more code and removes both failure modes —
 * there is no browser to launch, so there is no platform on which the download
 * silently degrades.
 */
import type PDFDocumentType from "pdfkit";
import { parseMarkdown, sanitizeForPdf, type Block, type InlineRun } from "./markdown";

// ─── Template styles ─────────────────────────────────────────────────────────

export interface FontSet {
  regular: string;
  bold: string;
  italic: string;
  boldItalic: string;
}

export interface TemplateStyle {
  fonts: FontSet;
  size: { h1: number; h2: number; h3: number; body: number; contact: number };
  color: { text: string; heading: string; accent: string; muted: string; rule: string };
  margin: { top: number; bottom: number; left: number; right: number };
  space: { afterH1: number; beforeH2: number; afterH2: number; beforeH3: number; afterH3: number; paragraph: number; listItem: number };
  lineGap: number;
  /** Name and contact block centred (classic) or left-aligned (modern). */
  headerAlign: "center" | "left";
  /** Rule under each section heading. */
  h2Rule: "none" | "thin" | "thick" | "double";
  h2Transform: "uppercase" | "none";
  h2LetterSpacing: number;
  bullet: string;
}

/** 1pt = 1/72in. A4 is 595.28 x 841.89pt. */
const HELVETICA: FontSet = {
  regular: "Helvetica",
  bold: "Helvetica-Bold",
  italic: "Helvetica-Oblique",
  boldItalic: "Helvetica-BoldOblique",
};

const TIMES: FontSet = {
  regular: "Times-Roman",
  bold: "Times-Bold",
  italic: "Times-Italic",
  boldItalic: "Times-BoldItalic",
};

export const TEMPLATES: Record<string, TemplateStyle> = {
  /**
   * Maximum parser compatibility: one column, standard font, black text,
   * no decorative rules that an ATS text extractor could mistake for content.
   */
  ATS: {
    fonts: HELVETICA,
    size: { h1: 20, h2: 11, h3: 10.5, body: 10, contact: 9.5 },
    color: { text: "#000000", heading: "#000000", accent: "#000000", muted: "#333333", rule: "#000000" },
    margin: { top: 48, bottom: 48, left: 54, right: 54 },
    space: { afterH1: 4, beforeH2: 14, afterH2: 7, beforeH3: 9, afterH3: 2, paragraph: 5, listItem: 3 },
    lineGap: 1.5,
    headerAlign: "center",
    h2Rule: "thin",
    h2Transform: "uppercase",
    h2LetterSpacing: 0,
    bullet: "•",
  },
  Modern: {
    fonts: HELVETICA,
    size: { h1: 24, h2: 11.5, h3: 11, body: 10, contact: 9.5 },
    color: { text: "#1f2937", heading: "#111827", accent: "#1d4ed8", muted: "#4b5563", rule: "#d1d5db" },
    margin: { top: 52, bottom: 52, left: 56, right: 56 },
    space: { afterH1: 3, beforeH2: 17, afterH2: 8, beforeH3: 10, afterH3: 2, paragraph: 6, listItem: 4 },
    lineGap: 2.5,
    headerAlign: "left",
    h2Rule: "thin",
    h2Transform: "uppercase",
    h2LetterSpacing: 0.8,
    bullet: "•",
  },
  Professional: {
    fonts: TIMES,
    size: { h1: 22, h2: 12, h3: 11, body: 10.5, contact: 10 },
    color: { text: "#000000", heading: "#000000", accent: "#000000", muted: "#222222", rule: "#000000" },
    margin: { top: 54, bottom: 54, left: 60, right: 60 },
    space: { afterH1: 5, beforeH2: 16, afterH2: 8, beforeH3: 10, afterH3: 2, paragraph: 6, listItem: 3.5 },
    lineGap: 2,
    headerAlign: "center",
    h2Rule: "double",
    h2Transform: "uppercase",
    h2LetterSpacing: 0.5,
    bullet: "•",
  },
  Minimal: {
    fonts: HELVETICA,
    size: { h1: 21, h2: 9, h3: 10.5, body: 10, contact: 9 },
    color: { text: "#333333", heading: "#000000", accent: "#000000", muted: "#666666", rule: "#e5e5e5" },
    margin: { top: 60, bottom: 60, left: 68, right: 68 },
    space: { afterH1: 6, beforeH2: 20, afterH2: 9, beforeH3: 11, afterH3: 2, paragraph: 7, listItem: 4 },
    lineGap: 3,
    headerAlign: "center",
    h2Rule: "none",
    h2Transform: "uppercase",
    h2LetterSpacing: 2.5,
    bullet: "–",
  },
};

export function resolveTemplate(name: string | undefined): TemplateStyle {
  return TEMPLATES[name ?? ""] ?? TEMPLATES.ATS;
}

// ─── Layout ──────────────────────────────────────────────────────────────────

type Doc = InstanceType<typeof PDFDocumentType>;

/** Font for a run given the block's base weight. */
function fontFor(style: TemplateStyle, run: InlineRun, baseBold = false): string {
  const bold = run.bold || baseBold;
  if (bold && run.italic) return style.fonts.boldItalic;
  if (bold) return style.fonts.bold;
  if (run.italic) return style.fonts.italic;
  return style.fonts.regular;
}

// ─── Line layout ─────────────────────────────────────────────────────────────

/**
 * One positioned word, ready to draw.
 *
 * Text is laid out word by word at explicit coordinates rather than through
 * PDFKit's own `continued: true` chaining. Chaining re-applies the alignment to
 * every segment independently, so a centred line built from several styled runs
 * — which is exactly what a resume's contact line is — draws each run centred
 * on the full column and stacks them on top of each other. Positioning words
 * directly also makes link rectangles exact and lets long unbroken URLs be
 * split instead of overflowing the margin.
 */
interface PositionedWord {
  text: string;
  font: string;
  width: number;
  x: number;
  link?: string;
}

interface Line {
  words: PositionedWord[];
  width: number;
  height: number;
}

interface LayoutOptions {
  width: number;
  align?: "left" | "center" | "right";
  baseBold?: boolean;
  characterSpacing?: number;
}

/** Splits runs into whitespace-separated tokens carrying their own styling. */
function tokenize(
  doc: Doc,
  style: TemplateStyle,
  runs: InlineRun[],
  size: number,
  opts: LayoutOptions,
): { text: string; font: string; width: number; link?: string; space: boolean }[] {
  const tokens: { text: string; font: string; width: number; link?: string; space: boolean }[] = [];
  const measureOpts = opts.characterSpacing ? { characterSpacing: opts.characterSpacing } : {};

  for (const run of runs) {
    const font = fontFor(style, run, opts.baseBold);
    doc.font(font).fontSize(size);
    for (const piece of run.text.split(/(\s+)/)) {
      if (!piece) continue;
      tokens.push({
        text: piece,
        font,
        width: doc.widthOfString(piece, measureOpts),
        ...(run.link ? { link: run.link } : {}),
        space: /^\s+$/.test(piece),
      });
    }
  }
  return tokens;
}

/**
 * Breaks tokens into lines that fit `width`.
 *
 * A single token wider than the column (a long URL, typically) is split across
 * lines by character rather than allowed to run past the right margin, since
 * text drawn beyond the margin is silently clipped by the viewer.
 */
function layoutLines(
  doc: Doc,
  style: TemplateStyle,
  runs: InlineRun[],
  size: number,
  opts: LayoutOptions,
): Line[] {
  const tokens = tokenize(doc, style, runs, size, opts);
  if (!tokens.length) return [];

  const measureOpts = opts.characterSpacing ? { characterSpacing: opts.characterSpacing } : {};
  const lines: Line[] = [];
  let current: PositionedWord[] = [];
  let currentWidth = 0;

  const lineHeight = () => {
    doc.fontSize(size);
    return doc.currentLineHeight() + style.lineGap;
  };

  const flush = () => {
    // Trailing spaces must not affect centring.
    while (current.length && /^\s+$/.test(current[current.length - 1].text)) {
      currentWidth -= current.pop()!.width;
    }
    if (current.length) lines.push({ words: current, width: currentWidth, height: lineHeight() });
    current = [];
    currentWidth = 0;
  };

  for (const token of tokens) {
    // A space at the start of a line is dropped rather than indenting it.
    if (token.space && current.length === 0) continue;

    if (token.width > opts.width && !token.space) {
      flush();
      doc.font(token.font).fontSize(size);
      let chunk = "";
      for (const ch of token.text) {
        const candidate = chunk + ch;
        if (doc.widthOfString(candidate, measureOpts) > opts.width && chunk) {
          lines.push({
            words: [{ text: chunk, font: token.font, width: doc.widthOfString(chunk, measureOpts), x: 0, ...(token.link ? { link: token.link } : {}) }],
            width: doc.widthOfString(chunk, measureOpts),
            height: lineHeight(),
          });
          chunk = ch;
        } else {
          chunk = candidate;
        }
      }
      if (chunk) {
        const w = doc.widthOfString(chunk, measureOpts);
        current = [{ text: chunk, font: token.font, width: w, x: 0, ...(token.link ? { link: token.link } : {}) }];
        currentWidth = w;
      }
      continue;
    }

    if (currentWidth + token.width > opts.width && current.length && !token.space) {
      flush();
    }

    current.push({
      text: token.text,
      font: token.font,
      width: token.width,
      x: 0,
      ...(token.link ? { link: token.link } : {}),
    });
    currentWidth += token.width;
  }

  flush();
  return lines;
}

/** Total height a block of runs will occupy, without drawing it. */
function measure(
  doc: Doc,
  style: TemplateStyle,
  runs: InlineRun[],
  size: number,
  width: number,
  baseBold: boolean,
  characterSpacing?: number,
): number {
  const lines = layoutLines(doc, style, runs, size, {
    width,
    baseBold,
    ...(characterSpacing ? { characterSpacing } : {}),
  });
  return lines.reduce((sum, l) => sum + l.height, 0);
}

/**
 * Draws inline runs at the current cursor, honouring alignment and emitting a
 * link annotation for every linked word.
 */
function drawRuns(
  doc: Doc,
  style: TemplateStyle,
  runs: InlineRun[],
  size: number,
  opts: {
    width: number;
    align?: "left" | "center" | "right";
    color: string;
    baseBold?: boolean;
    indent?: number;
    characterSpacing?: number;
  },
): void {
  if (!runs.length) return;

  const originX = doc.page.margins.left + (opts.indent ?? 0);
  const align = opts.align ?? "left";
  const lines = layoutLines(doc, style, runs, size, {
    width: opts.width,
    ...(opts.baseBold ? { baseBold: true } : {}),
    ...(opts.characterSpacing ? { characterSpacing: opts.characterSpacing } : {}),
  });

  for (const line of lines) {
    // A line that would start below the bottom margin belongs on the next page.
    if (doc.y + line.height > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
    }

    const slack = opts.width - line.width;
    const startX =
      align === "center" ? originX + slack / 2 : align === "right" ? originX + slack : originX;

    let x = startX;
    const y = doc.y;
    for (const word of line.words) {
      const isSpace = /^\s+$/.test(word.text);

      // Whitespace is drawn, not merely stepped over.
      //
      // Because every word is positioned absolutely, skipping the space tokens
      // still *looked* correct — the gap came from the x advance. But the
      // content stream then held no space character anywhere, so extracting
      // the text returned "PriyaNarayanan" and "BuiltinternalreportingtoolswithPython".
      // An applicant tracking system reads a resume exactly that way, which
      // made the ATS template the one most damaged by the omission.
      doc
        .font(word.font)
        .fontSize(size)
        .fillColor(word.link && !isSpace ? style.color.accent : opts.color)
        .text(word.text, x, y, {
          lineBreak: false,
          continued: false,
          ...(opts.characterSpacing ? { characterSpacing: opts.characterSpacing } : {}),
        });

      if (word.link && !isSpace) {
        doc.link(x, y - 1, word.width, size + 2, word.link);
      }
      x += word.width;
    }

    // PDFKit advances the cursor itself after each text() call; the explicit
    // line height is what keeps spacing uniform across mixed font sizes.
    doc.y = y + line.height;
  }

  doc.x = doc.page.margins.left;
}

/** Remaining vertical space on the current page. */
function spaceLeft(doc: Doc): number {
  return doc.page.height - doc.page.margins.bottom - doc.y;
}

/**
 * Starts a new page when `needed` points will not fit.
 *
 * Called before every block, with headings additionally reserving room for the
 * first lines of their content. That reservation is what prevents the classic
 * broken-resume artefacts: a section title alone at the foot of page one, or a
 * job title separated from its bullet points.
 */
function ensureSpace(doc: Doc, needed: number): void {
  if (spaceLeft(doc) < needed) doc.addPage();
}

/**
 * Draws a horizontal rule as a filled rectangle rather than a stroked path.
 *
 * A stroked hairline is the obvious implementation and renders inconsistently:
 * its width is subject to the stroke colour space being set, and at sub-pixel
 * thickness some rasterizers drop it entirely. A filled rectangle has explicit
 * geometry and a fill colour, so it appears identically in every viewer.
 */
function drawRule(doc: Doc, style: TemplateStyle, kind: "thin" | "thick" | "double"): void {
  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const thickness = kind === "thick" ? 1.4 : kind === "double" ? 0.9 : 0.7;

  doc.save().fillColor(style.color.rule);
  doc.rect(left, doc.y, width, thickness).fill();
  if (kind === "double") {
    doc.rect(left, doc.y + 2.6, width, thickness).fill();
    doc.y += 2.6 + thickness;
  } else {
    doc.y += thickness;
  }
  doc.restore();
  doc.y += 1;
}

// ─── Rendering ───────────────────────────────────────────────────────────────

export interface RenderOptions {
  template?: string;
  /** Document title recorded in the PDF metadata. */
  title?: string;
  author?: string;
}

/**
 * Renders Markdown to a PDF buffer.
 *
 * Resolves only once the document has been fully written and flushed, so the
 * caller never receives a truncated buffer.
 */
export async function renderMarkdownToPdf(
  markdown: string,
  options: RenderOptions = {},
): Promise<Buffer> {
  const style = resolveTemplate(options.template);
  const blocks = parseMarkdown(markdown);
  if (!blocks.length) throw new Error("There is no content to render into a PDF.");

  const PDFDocument = (await import("pdfkit")).default;
  const doc: Doc = new PDFDocument({
    size: "A4",
    margins: style.margin,
    bufferPages: true,
    info: {
      Title: sanitizeForPdf(options.title ?? "Resume"),
      ...(options.author ? { Author: sanitizeForPdf(options.author) } : {}),
      Creator: "MemoryVerse AI",
      Producer: "MemoryVerse AI",
      CreationDate: new Date(),
    },
  });

  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const contentWidth = doc.page.width - style.margin.left - style.margin.right;

  // The first paragraph directly after the name is the contact line, and is
  // aligned and coloured with the header rather than as body text.
  const h1Index = blocks.findIndex((b) => b.type === "h1");
  const contactIndex =
    h1Index !== -1 && blocks[h1Index + 1]?.type === "paragraph" ? h1Index + 1 : -1;

  blocks.forEach((block, index) => {
    switch (block.type) {
      case "h1": {
        ensureSpace(doc, style.size.h1 * 2);
        drawRuns(doc, style, block.runs, style.size.h1, {
          width: contentWidth,
          align: style.headerAlign,
          color: style.color.heading,
          baseBold: true,
        });
        doc.y += style.space.afterH1;
        break;
      }

      case "h2": {
        const text = block.runs.map((r) => r.text).join("");
        const runs: InlineRun[] = [
          { text: style.h2Transform === "uppercase" ? text.toUpperCase() : text, bold: true },
        ];
        // Reserve the heading plus roughly two lines of what follows it.
        const headingHeight = measure(
          doc, style, runs, style.size.h2, contentWidth, true, style.h2LetterSpacing,
        );
        ensureSpace(doc, style.space.beforeH2 + headingHeight + style.size.body * 3.5);

        doc.y += style.space.beforeH2;
        drawRuns(doc, style, runs, style.size.h2, {
          width: contentWidth,
          color: style.color.heading,
          baseBold: true,
          ...(style.h2LetterSpacing ? { characterSpacing: style.h2LetterSpacing } : {}),
        });
        if (style.h2Rule !== "none") {
          doc.y += 2;
          drawRule(doc, style, style.h2Rule);
        }
        doc.y += style.space.afterH2;
        break;
      }

      case "h3": {
        const headingHeight = measure(doc, style, block.runs, style.size.h3, contentWidth, true);
        // Keep an entry title with its subtitle and first bullet.
        ensureSpace(doc, style.space.beforeH3 + headingHeight + style.size.body * 2.6);
        doc.y += style.space.beforeH3;
        drawRuns(doc, style, block.runs, style.size.h3, {
          width: contentWidth,
          color: style.color.heading,
          baseBold: true,
        });
        doc.y += style.space.afterH3;
        break;
      }

      case "paragraph": {
        const isContact = index === contactIndex;
        const size = isContact ? style.size.contact : style.size.body;
        const height = measure(doc, style, block.runs, size, contentWidth, false);
        ensureSpace(doc, Math.min(height, style.size.body * 3));
        drawRuns(doc, style, block.runs, size, {
          width: contentWidth,
          align: isContact ? style.headerAlign : "left",
          color: isContact ? style.color.muted : style.color.text,
        });
        doc.y += isContact ? style.space.afterH1 + 2 : style.space.paragraph;
        if (isContact && style.h2Rule !== "none") {
          drawRule(doc, style, style.h2Rule === "double" ? "thin" : style.h2Rule);
          doc.y += 2;
        }
        break;
      }

      case "listItem": {
        const indent = 14;
        const textWidth = contentWidth - indent;
        const height = measure(doc, style, block.runs, style.size.body, textWidth, false);
        ensureSpace(doc, Math.min(height + style.space.listItem, style.size.body * 4));

        const bulletY = doc.y;
        doc
          .font(style.fonts.regular)
          .fontSize(style.size.body)
          .fillColor(style.color.muted)
          // The trailing space is deliberate: the marker and the item text are
          // drawn at separate absolute positions, so without it the extracted
          // text reads "•Built internal reporting tools" with the bullet
          // fused to the first word.
          .text(`${style.bullet} `, doc.page.margins.left + 2, bulletY, {
            width: indent,
            lineGap: style.lineGap,
            continued: false,
          });
        // Drawing the marker advanced the cursor; put it back so the item text
        // starts on the same line as its bullet.
        doc.y = bulletY;

        drawRuns(doc, style, block.runs, style.size.body, {
          width: textWidth,
          color: style.color.text,
          indent,
        });
        doc.y += style.space.listItem;
        break;
      }

      case "rule": {
        ensureSpace(doc, 12);
        doc.y += 4;
        drawRule(doc, style, "thin");
        doc.y += 6;
        break;
      }
    }
  });

  doc.end();
  return finished;
}

/** True when the buffer really is a PDF — checked before it is served. */
export function isPdfBuffer(buf: Buffer): boolean {
  return buf.length > 1000 && buf.subarray(0, 5).toString("latin1") === "%PDF-";
}

/** Number of pages, read back from the rendered file. */
export function countPdfPages(buf: Buffer): number {
  const matches = buf.toString("latin1").match(/\/Type\s*\/Page[^s]/g);
  return matches ? matches.length : 0;
}
