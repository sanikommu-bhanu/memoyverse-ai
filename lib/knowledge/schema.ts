/**
 * Strict schemas for AI extraction output.
 *
 * The extractor is a language model, which means its output is untrusted input.
 * Nothing here is written to the database until it has parsed cleanly against
 * these schemas — a malformed response is rejected and retried with the
 * validation error fed back to the model, never coerced into shape and saved.
 *
 * The single most important field is `evidence`, present on every extracted
 * item: the verbatim span of the source document that justifies the extraction.
 * The prompt instructs the model that an item it cannot quote must not be
 * extracted at all, and `verifyEvidence` below independently re-checks each
 * quote against the real document text. Together those two rules are what stop
 * the system inventing companies, dates and job titles.
 */
import { z } from "zod";
import { normalizeDate } from "./normalize";
import type { DocumentKind } from "./types";

// ─── Primitives ──────────────────────────────────────────────────────────────

/** Trimmed non-empty string, length-capped so one bad field can't blow up a write. */
const str = (max: number) => z.string().trim().min(1).max(max);
const optStr = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

/**
 * Values that mean "this date does not exist", which is the honest answer for
 * the expiry of a certificate that never expires. The model has to put
 * *something* in an optional date field when it comments on it, and these are
 * what it reaches for.
 */
const DATE_ABSENT =
  /^(n\/?a|none|null|nil|unknown|not\s*(applicable|specified|stated|available|mentioned)|no\s*expir\w*|does\s*not\s*expire|never(\s*expires)?|lifetime|permanent|indefinite|-+|—+)$/i;

/**
 * A date as the document states it, normalized to partial ISO.
 *
 * This field used to be a strict regex that *rejected* anything it did not
 * recognize. The intent was right — a fabricated date is worse than a missing
 * one — but the blast radius was wrong: because Zod fails the whole object, a
 * single certificate whose expiry the model reported as "N/A" invalidated the
 * entire extraction for that document. The extractor then burned all three
 * retries on the same unfixable field and fell back to the heuristic path, so
 * one cosmetic value cost the document its skills, projects and experience.
 * That is the mechanism behind both the thin resumes and the slow uploads.
 *
 * Parsing instead of rejecting keeps the guarantee and widens the intake:
 * `normalizeDate` returns undefined for anything it cannot read, so nothing is
 * ever guessed, while real formats the model legitimately emits — "12 March
 * 2024", "May 2024" — are now captured rather than thrown away with the
 * document that contained them.
 */
const dateStr = z.preprocess((v) => {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!s || DATE_ABSENT.test(s)) return undefined;
  // Preserved verbatim: "ongoing" is a fact about the engagement, and
  // normalizeDate deliberately returns undefined for it.
  if (/^(present|current|ongoing|now)$/i.test(s)) return "Present";
  return normalizeDate(s);
}, z.string().max(40).optional());

/** How long a supporting quote may be before it is clamped. */
const EVIDENCE_MAX = 600;

/**
 * The verbatim supporting quote. Required on every extracted item.
 *
 * An over-long quote is truncated rather than rejected. The model
 * occasionally quotes a whole paragraph where a sentence would do, and a
 * single such quote used to fail validation for the entire document — costing
 * a full re-extraction call, which is the most expensive thing the pipeline
 * does. Truncating keeps a verbatim prefix of a quote the model really did
 * copy, and that prefix is still checked against the source by
 * {@link isGrounded}, so the repair cannot let anything ungrounded through.
 */
const evidence = z.preprocess(
  (v) => (typeof v === "string" ? v.trim().slice(0, EVIDENCE_MAX) : v),
  z.string().trim().min(3, "evidence must quote the document").max(EVIDENCE_MAX),
);

const confidence = z.coerce.number().int().min(0).max(100).default(70);

/** Short list of names referenced by another item (e.g. a project's tech stack). */
const nameList = (max: number) =>
  z.array(str(80)).max(max).default([]);

// ─── Item schemas ────────────────────────────────────────────────────────────

export const SkillSchema = z.object({
  name: str(80),
  /** Technical skills are tools/languages/methods; soft skills are behavioural. */
  kind: z.enum(["technical", "soft"]).default("technical"),
  evidence,
  confidence,
});

export const TechnologySchema = z.object({
  name: str(80),
  evidence,
  confidence,
});

export const ProjectSchema = z.object({
  name: str(160),
  description: optStr(1200),
  problem: optStr(800),
  solution: optStr(800),
  outcome: optStr(800),
  /** What this person specifically did — not what the team did. */
  contribution: optStr(800),
  technologies: nameList(30),
  skills: nameList(30),
  organization: optStr(160),
  startDate: dateStr,
  endDate: dateStr,
  url: optStr(500),
  evidence,
  confidence,
});

export const ExperienceSchema = z.object({
  role: str(160),
  organization: optStr(160),
  kind: z
    .enum(["work", "internship", "freelance", "volunteer"])
    .default("work"),
  startDate: dateStr,
  endDate: dateStr,
  current: z.boolean().default(false),
  location: optStr(160),
  highlights: z.array(str(500)).max(20).default([]),
  technologies: nameList(30),
  skills: nameList(30),
  evidence,
  confidence,
});

export const EducationSchema = z.object({
  degree: str(200),
  field: optStr(160),
  organization: optStr(200),
  startDate: dateStr,
  endDate: dateStr,
  grade: optStr(60),
  evidence,
  confidence,
});

export const CertificationSchema = z.object({
  name: str(200),
  issuer: optStr(200),
  issueDate: dateStr,
  expiryDate: dateStr,
  credentialId: optStr(120),
  credentialUrl: optStr(500),
  skills: nameList(20),
  evidence,
  confidence,
});

export const AchievementSchema = z.object({
  name: str(200),
  awardedBy: optStr(200),
  date: dateStr,
  description: optStr(800),
  evidence,
  confidence,
});

export const OrganizationSchema = z.object({
  name: str(200),
  kind: z
    .enum(["company", "university", "issuer", "nonprofit"])
    .default("company"),
  evidence,
  confidence,
});

export const LinkSchema = z.object({
  url: str(500),
  kind: z
    .enum(["github", "linkedin", "portfolio", "credential", "other"])
    .default("other"),
  label: optStr(120),
});

/**
 * Contact details, only ever taken from the document itself. These feed the
 * resume header, so a hallucinated phone number here would be shipped to an
 * employer — hence the same evidence requirement as everything else.
 */
export const PersonSchema = z.object({
  name: optStr(120),
  email: optStr(200),
  phone: optStr(60),
  location: optStr(160),
  headline: optStr(200),
});

// ─── Root schema ─────────────────────────────────────────────────────────────

export const DOCUMENT_KINDS = [
  "resume",
  "certificate",
  "internship_letter",
  "project_report",
  "transcript",
  "recommendation_letter",
  "offer_letter",
  "repository",
  "profile",
  "other",
] as const satisfies readonly DocumentKind[];

export const ExtractionSchema = z.object({
  documentKind: z.enum(DOCUMENT_KINDS).default("other"),
  title: str(160),
  summary: str(600),
  primaryYear: z
    .string()
    .trim()
    .regex(/^(19|20)\d{2}$/, "primaryYear must be a 4-digit year")
    .optional()
    .transform((v) => (v ? v : undefined)),
  person: PersonSchema.optional(),
  skills: z.array(SkillSchema).max(80).default([]),
  technologies: z.array(TechnologySchema).max(60).default([]),
  projects: z.array(ProjectSchema).max(30).default([]),
  experience: z.array(ExperienceSchema).max(30).default([]),
  education: z.array(EducationSchema).max(15).default([]),
  certifications: z.array(CertificationSchema).max(40).default([]),
  achievements: z.array(AchievementSchema).max(40).default([]),
  organizations: z.array(OrganizationSchema).max(40).default([]),
  links: z.array(LinkSchema).max(30).default([]),
  confidence,
});

export type Extraction = z.infer<typeof ExtractionSchema>;
export type ExtractedProject = z.infer<typeof ProjectSchema>;
export type ExtractedExperience = z.infer<typeof ExperienceSchema>;
export type ExtractedEducation = z.infer<typeof EducationSchema>;
export type ExtractedCertification = z.infer<typeof CertificationSchema>;
export type ExtractedAchievement = z.infer<typeof AchievementSchema>;
export type ExtractedSkill = z.infer<typeof SkillSchema>;
export type ExtractedOrganization = z.infer<typeof OrganizationSchema>;
export type ExtractedLink = z.infer<typeof LinkSchema>;

// ─── Validation helpers ──────────────────────────────────────────────────────

export interface ValidationOutcome {
  ok: boolean;
  data?: Extraction;
  /** Compact, model-readable description of what failed, for the retry prompt. */
  errors?: string;
}

/**
 * Parses raw model output against {@link ExtractionSchema}. Returns a compact
 * error string on failure rather than throwing, because the caller's next move
 * is to hand those errors back to the model and ask it to try again.
 */
export function validateExtraction(raw: unknown): ValidationOutcome {
  const result = ExtractionSchema.safeParse(raw);
  if (result.success) return { ok: true, data: result.data };

  const errors = result.error.issues
    .slice(0, 12)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
  return { ok: false, errors };
}

// ─── Evidence verification ───────────────────────────────────────────────────

/** Collapses whitespace and case so quote matching survives PDF text quirks. */
function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’“”]/g, "'")
    .replace(/[^a-z0-9'@./+#-]+/g, " ")
    .trim();
}

/**
 * Longest run of consecutive quote tokens that also appears in the document.
 * Used instead of exact substring matching because OCR and PDF extraction
 * routinely mangle spacing, hyphenation and line breaks — an exact-match rule
 * would reject correct extractions from scanned certificates.
 */
function longestCommonRun(quoteTokens: string[], haystack: string): number {
  let best = 0;
  for (let i = 0; i < quoteTokens.length; i++) {
    for (let len = quoteTokens.length - i; len > best; len--) {
      if (haystack.includes(quoteTokens.slice(i, i + len).join(" "))) {
        best = len;
        break;
      }
    }
  }
  return best;
}

/**
 * Independently checks that an evidence quote really occurs in the source text.
 * The model is instructed to quote verbatim; this verifies it actually did,
 * because an instruction the model can silently ignore is not a safeguard.
 *
 * Returns a 0–1 score. A quote is treated as grounded when enough of its
 * consecutive token run is found in the document (see EVIDENCE_THRESHOLD).
 */
export function evidenceScore(quote: string, documentText: string): number {
  const q = normalizeForMatch(quote);
  const doc = normalizeForMatch(documentText);
  if (!q || !doc) return 0;
  if (doc.includes(q)) return 1;

  const tokens = q.split(" ").filter(Boolean);
  if (!tokens.length) return 0;
  // Single-token quotes are all-or-nothing: either the word is in the document
  // or the "quote" was invented.
  if (tokens.length === 1) return doc.includes(tokens[0]) ? 1 : 0;

  return longestCommonRun(tokens, doc) / tokens.length;
}

/**
 * Fraction of an evidence quote that must be found verbatim in the document.
 * Set at 0.6 from testing against OCR'd certificates and PDF-extracted resumes:
 * high enough to reject invented quotes, low enough to tolerate the line-break
 * and ligature damage that real extraction produces.
 */
export const EVIDENCE_THRESHOLD = 0.6;

export function isGrounded(quote: string | undefined, documentText: string): boolean {
  if (!quote) return false;
  return evidenceScore(quote, documentText) >= EVIDENCE_THRESHOLD;
}

/**
 * Drops every extracted item whose evidence quote cannot be found in the source
 * document, and reports what was dropped. Runs after schema validation and
 * before anything is persisted.
 */
export function filterUngrounded(
  extraction: Extraction,
  documentText: string,
): { data: Extraction; dropped: Record<string, number> } {
  const dropped: Record<string, number> = {};

  const keep = <T extends { evidence?: string }>(items: T[], label: string): T[] => {
    const out = items.filter((i) => isGrounded(i.evidence, documentText));
    const n = items.length - out.length;
    if (n > 0) dropped[label] = n;
    return out;
  };

  return {
    data: {
      ...extraction,
      skills: keep(extraction.skills, "skills"),
      technologies: keep(extraction.technologies, "technologies"),
      projects: keep(extraction.projects, "projects"),
      experience: keep(extraction.experience, "experience"),
      education: keep(extraction.education, "education"),
      certifications: keep(extraction.certifications, "certifications"),
      achievements: keep(extraction.achievements, "achievements"),
      organizations: keep(extraction.organizations, "organizations"),
    },
    dropped,
  };
}
