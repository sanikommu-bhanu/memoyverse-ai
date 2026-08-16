/**
 * Section-aware chunking.
 *
 * Retrieval quality depends on chunks that correspond to something meaningful.
 * A fixed-width split through the middle of a resume's EXPERIENCE block gives
 * back half a job description with no indication of what it is; splitting on
 * the document's own headings first means a retrieved chunk arrives labelled
 * ("EXPERIENCE", "CERTIFICATIONS"), which both improves the vector match and
 * lets provenance record which section a fact came from.
 *
 * Sections are still hard-capped in size, so a document with no headings at all
 * degrades gracefully to plain overlapping windows.
 */

/** Headings that appear in professional documents, matched case-insensitively. */
const KNOWN_SECTIONS = [
  "summary",
  "objective",
  "profile",
  "about",
  "skills",
  "technical skills",
  "core competencies",
  "soft skills",
  "experience",
  "work experience",
  "professional experience",
  "employment",
  "internship",
  "internships",
  "projects",
  "personal projects",
  "academic projects",
  "education",
  "academic background",
  "qualifications",
  "certifications",
  "certificates",
  "licenses",
  "achievements",
  "awards",
  "honors",
  "accomplishments",
  "publications",
  "research",
  "activities",
  "volunteering",
  "languages",
  "interests",
  "references",
  "contact",
  "responsibilities",
  "abstract",
  "introduction",
  "methodology",
  "results",
  "conclusion",
];

const KNOWN_SECTION_SET = new Set(KNOWN_SECTIONS);

/**
 * Decides whether a line is a section heading.
 *
 * Two signals, either sufficient: the line matches a known professional heading
 * name, or it looks structurally like a heading (short, no terminal
 * punctuation, and either all-caps or title-cased). The structural rule is what
 * catches project-report headings the known list cannot enumerate.
 */
export function isHeading(line: string): boolean {
  const t = line.trim().replace(/[:•\-–—_*#]+$/g, "").replace(/^[#*\s]+/, "").trim();
  if (!t || t.length > 60) return false;
  if (/[.!?,;]$/.test(t)) return false;

  const normalized = t.toLowerCase().replace(/[^a-z\s&/]/g, "").replace(/\s+/g, " ").trim();
  if (KNOWN_SECTION_SET.has(normalized)) return true;

  const wordCount = t.split(/\s+/).length;
  if (wordCount > 6) return false;
  // Needs at least one letter — a bare "2024" or "—" is not a heading.
  if (!/[A-Za-z]/.test(t)) return false;

  const isAllCaps = t === t.toUpperCase() && /[A-Z]{3,}/.test(t);
  const isTitleCase = /^([A-Z][a-z'’]*)(\s+([A-Z][a-z'’]*|of|and|&|the|in|for))*$/.test(t);
  return isAllCaps || (isTitleCase && wordCount <= 4);
}

export interface Section {
  /** Heading text, or undefined for content before the first heading. */
  heading?: string;
  text: string;
}

/** Splits text at heading lines. Returns one section when nothing looks like a heading. */
export function splitIntoSections(text: string): Section[] {
  const lines = text.split(/\r?\n/);
  const sections: Section[] = [];
  let currentHeading: string | undefined;
  let buffer: string[] = [];

  const flush = () => {
    const body = buffer.join("\n").trim();
    if (body) sections.push({ ...(currentHeading ? { heading: currentHeading } : {}), text: body });
    buffer = [];
  };

  for (const line of lines) {
    if (isHeading(line)) {
      flush();
      currentHeading = line.trim().replace(/[:•\-–—_*#]+$/g, "").replace(/^[#*\s]+/, "").trim();
      continue;
    }
    buffer.push(line);
  }
  flush();

  if (!sections.length) {
    const body = text.trim();
    return body ? [{ text: body }] : [];
  }
  return sections;
}

export interface ChunkPiece {
  text: string;
  section?: string;
  index: number;
}

export interface ChunkOptions {
  maxChars?: number;
  overlapChars?: number;
  maxChunks?: number;
}

/** Splits one block into overlapping windows, preferring sentence boundaries. */
function windowize(text: string, maxChars: number, overlapChars: number): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const out: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + maxChars, clean.length);
    if (end < clean.length) {
      const slice = clean.slice(start, end);
      const brk = Math.max(
        slice.lastIndexOf("\n\n"),
        slice.lastIndexOf(". "),
        slice.lastIndexOf("\n"),
      );
      // Only honour a break point past the halfway mark, so a run of short
      // lines can't collapse the window down to a few characters.
      if (brk > maxChars * 0.5) end = start + brk + 1;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= clean.length) break;
    start = Math.max(end - overlapChars, start + 1);
  }
  return out;
}

/**
 * Produces the retrievable chunks for a document, each tagged with the section
 * it came from.
 *
 * `maxChunks` bounds the number of embedding API calls one document can cost.
 * When a document exceeds it, chunks are taken evenly across the whole document
 * rather than truncating at the cap — losing the second half of a long CV
 * entirely would be worse than sampling all of it.
 */
export function chunkDocument(text: string, opts: ChunkOptions = {}): ChunkPiece[] {
  const { maxChars = 1600, overlapChars = 200, maxChunks = 24 } = opts;

  const pieces: { text: string; section?: string }[] = [];
  for (const section of splitIntoSections(text)) {
    // Prefix each chunk with its heading so the embedded text itself carries
    // the context, not just the metadata beside it.
    const body = section.heading ? `${section.heading}\n${section.text}` : section.text;
    for (const w of windowize(body, maxChars, overlapChars)) {
      pieces.push({ text: w, ...(section.heading ? { section: section.heading } : {}) });
    }
  }

  const selected =
    pieces.length <= maxChunks
      ? pieces
      : Array.from({ length: maxChunks }, (_, i) =>
          pieces[Math.round((i * (pieces.length - 1)) / (maxChunks - 1))],
        );

  return selected.map((p, index) => ({ ...p, index }));
}
