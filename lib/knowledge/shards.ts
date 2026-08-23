/**
 * Sharded, line-cited knowledge extraction.
 *
 * This exists because of one measurement: analysis was 92–97% of an upload,
 * and analysis was a single chat call emitting up to 3000 tokens. Generation
 * speed is the clock — `command-a-03-2025` runs about 56 tok/s — so that call
 * could not finish in ten seconds no matter how the prompt was tuned. The only
 * way to a ten-second upload is to emit fewer tokens, and to emit them at the
 * same time.
 *
 * Three changes do that, and they compound:
 *
 *   Citations instead of quotes. Every extracted item used to carry a verbatim
 *   evidence sentence — 20–40 tokens each, and on a full resume the largest
 *   single category of output. The document is now sent with numbered lines and
 *   the model returns `"ev": 47`. One number replaces a sentence, and the
 *   provenance gets *stronger*: a line number is exact, where a quote could
 *   drift by a word and still pass a fuzzy match.
 *
 *   Shards instead of one call. The remaining output is split across
 *   independent calls that run concurrently, so wall time is the largest shard
 *   rather than the sum of all of them.
 *
 *   Only the shards that can apply. A certificate has no employment history,
 *   so the experience shard is not dispatched for one. This is not only faster;
 *   it removes the opportunity to invent, which is the failure this system
 *   exists to prevent.
 *
 * Grounding is unchanged in strictness and applied differently. Because the
 * evidence text now comes from the document by construction, checking it
 * against the document would be circular and would verify nothing. So each item
 * is instead grounded on its *own identifying text* — the skill's name, the
 * role's title, the employer — which must genuinely occur in the source. That
 * closes the loophole a quote-based check leaves open, where a model invents an
 * item and attaches a real but unrelated sentence to it.
 */
import { generate, parseJSON } from "../cohere";
import { ExtractionSchema, evidenceScore, EVIDENCE_THRESHOLD, type Extraction } from "./schema";
import type { DocumentKind } from "./types";

// ─── Line-numbered source ────────────────────────────────────────────────────

/** Longest single line sent to the model. Longer lines are cited by prefix. */
const MAX_LINE_CHARS = 400;

export interface CitedText {
  /** The numbered rendering handed to the model. */
  prompt: string;
  /** `lines[n - 1]` is the text of cited line `n`. */
  lines: string[];
}

/**
 * Renders the document as `n| text`, dropping blank lines.
 *
 * Blank lines are dropped rather than numbered because they cost a token each
 * and can never be cited as evidence — a resume with generous spacing was
 * spending a meaningful part of the input budget on nothing.
 */
export function numberLines(text: string, limitChars: number): CitedText {
  const lines: string[] = [];
  let used = 0;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const clipped = line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) : line;
    // Budget is measured on the rendered form, since that is what is sent.
    const cost = clipped.length + 6;
    if (used + cost > limitChars) break;
    used += cost;
    lines.push(clipped);
  }

  const prompt = lines.map((l, i) => `${i + 1}| ${l}`).join("\n");
  return { prompt, lines };
}

/** Resolves a cited line number to its text, tolerating the model's off-by-ones. */
function resolveCitation(ev: unknown, lines: string[]): string | undefined {
  const n = typeof ev === "number" ? ev : Number(ev);
  if (!Number.isFinite(n)) return undefined;
  const idx = Math.round(n) - 1;
  if (idx < 0 || idx >= lines.length) return undefined;

  // Neighbours are included because a fact frequently spans the heading line
  // and the line under it ("EXPERIENCE" / "Intern, Nexora — Jun 2024"), and
  // either is a defensible citation for the same item.
  return [lines[idx - 1], lines[idx], lines[idx + 1]].filter(Boolean).join(" ").trim();
}

// ─── Shard definitions ───────────────────────────────────────────────────────

export type ShardId = "identity" | "skills" | "experience" | "projects" | "credentials";

interface Shard {
  id: ShardId;
  /** Top-level Extraction keys this shard is responsible for. */
  fields: (keyof Extraction)[];
  /** Ceiling on emitted tokens. A ceiling, not an expectation. */
  maxTokens: number;
  instruction: string;
  shape: string;
}

const SHARDS: Record<ShardId, Shard> = {
  identity: {
    id: "identity",
    fields: ["documentKind", "title", "summary", "primaryYear", "person", "links", "confidence"],
    maxTokens: 450,
    instruction:
      "Identify what this document is and whose it is. Extract only contact details printed in the document.",
    shape: `{
  "documentKind": "resume|certificate|internship_letter|project_report|transcript|recommendation_letter|offer_letter|repository|profile|other",
  "title": "concise document title, max 8 words",
  "summary": "two sentences describing what this document represents for this person's career",
  "primaryYear": "YYYY",
  "person": { "name": "", "email": "", "phone": "", "location": "", "headline": "" },
  "links": [{ "url": "", "kind": "github|linkedin|portfolio|credential|other", "label": "" }],
  "confidence": 85
}`,
  },

  skills: {
    id: "skills",
    fields: ["skills", "technologies", "organizations"],
    maxTokens: 900,
    instruction:
      'Extract capabilities and the organizations named. "skills" are capabilities (Python, Machine Learning, Communication). "technologies" are concrete tools, languages, frameworks and platforms. A name may legitimately appear in both.',
    shape: `{
  "skills": [{ "name": "Python", "kind": "technical|soft", "ev": 12, "confidence": 90 }],
  "technologies": [{ "name": "TensorFlow", "ev": 12, "confidence": 90 }],
  "organizations": [{ "name": "", "kind": "company|university|issuer|nonprofit", "ev": 4, "confidence": 90 }]
}`,
  },

  experience: {
    id: "experience",
    fields: ["experience"],
    maxTokens: 900,
    instruction:
      "Extract every distinct job, internship, freelance engagement and volunteer role. Never merge two roles into one entry. Highlights must be responsibilities the document actually states.",
    shape: `{
  "experience": [{ "role": "", "organization": "", "kind": "work|internship|freelance|volunteer", "startDate": "YYYY-MM", "endDate": "YYYY-MM", "current": false, "location": "", "highlights": [], "technologies": [], "skills": [], "ev": 18, "confidence": 85 }]
}`,
  },

  projects: {
    id: "projects",
    fields: ["projects"],
    maxTokens: 900,
    instruction:
      "Extract every distinct project. Do not turn a technology into a project, and do not turn a certificate into a project. Only fill problem/solution/outcome/contribution when the document states them.",
    shape: `{
  "projects": [{ "name": "", "description": "", "problem": "", "solution": "", "outcome": "", "contribution": "", "technologies": [], "skills": [], "organization": "", "startDate": "YYYY-MM", "endDate": "YYYY-MM", "url": "", "ev": 25, "confidence": 85 }]
}`,
  },

  credentials: {
    id: "credentials",
    fields: ["education", "certifications", "achievements"],
    maxTokens: 700,
    instruction:
      "Extract formal education, certifications and awards. A certificate is a certification, not a project. A degree is education, not experience.",
    shape: `{
  "education": [{ "degree": "", "field": "", "organization": "", "startDate": "YYYY", "endDate": "YYYY", "grade": "", "ev": 30, "confidence": 85 }],
  "certifications": [{ "name": "", "issuer": "", "issueDate": "YYYY-MM", "expiryDate": "", "credentialId": "", "credentialUrl": "", "skills": [], "ev": 33, "confidence": 90 }],
  "achievements": [{ "name": "", "awardedBy": "", "date": "YYYY", "description": "", "ev": 36, "confidence": 85 }]
}`,
  },
};

/**
 * Which shards are dispatched for each document kind.
 *
 * Omission is a correctness feature before it is a speed feature. Asking a
 * certificate for employment history invites the model to manufacture some;
 * the previous single-call prompt relied on a sentence of guidance to prevent
 * that, and a sentence the model can ignore is not a safeguard. Not asking is.
 */
const KIND_SHARDS: Record<DocumentKind, ShardId[]> = {
  resume: ["identity", "skills", "experience", "projects", "credentials"],
  profile: ["identity", "skills", "experience", "projects", "credentials"],
  other: ["identity", "skills", "experience", "projects", "credentials"],
  certificate: ["identity", "skills", "credentials"],
  transcript: ["identity", "skills", "credentials"],
  offer_letter: ["identity", "experience"],
  internship_letter: ["identity", "skills", "experience"],
  recommendation_letter: ["identity", "skills", "experience"],
  project_report: ["identity", "skills", "projects"],
  repository: ["identity", "skills", "projects"],
};

export function shardsFor(kind: DocumentKind): ShardId[] {
  return KIND_SHARDS[kind] ?? KIND_SHARDS.other;
}

// ─── Prompt ──────────────────────────────────────────────────────────────────

const CITATION_RULES = `HARD RULES — these decide whether the output is accepted:
1. "ev" is the LINE NUMBER (the integer before "|") of the line that proves the item. Every item needs one. If no line proves it, omit the item.
2. Never invent organizations, job titles, dates, metrics, credential ids, grades, or outcomes. Anything not written in the document must be omitted, not guessed.
3. Omit a field entirely rather than filling it with "", "N/A", "unknown", or a placeholder.
4. Dates must be "YYYY", "YYYY-MM", "YYYY-MM-DD", or "Present". Never approximate a date that is not stated.
5. Extract each distinct item separately. Do not merge two jobs, two projects, or two certificates.
6. Return ONLY the JSON object described. No prose, no markdown fences, no keys beyond the shape.`;

function buildShardPrompt(
  shard: Shard,
  cited: CitedText,
  fileName: string,
  kindGuidance: string,
  priorErrors?: string,
): string {
  const retry = priorErrors
    ? `\nYour previous response was REJECTED with these errors:\n${priorErrors}\nFix exactly these problems and return valid JSON.\n`
    : "";

  return `You are one stage of an extraction engine for a professional knowledge system. You handle exactly one part of the document and ignore the rest.

YOUR TASK: ${shard.instruction}

DOCUMENT CONTEXT: ${kindGuidance}

${CITATION_RULES}
${retry}
Return JSON matching this exact shape:
${shard.shape}

File name: ${fileName}

Document, one numbered line each:
"""
${cited.prompt}
"""`;
}

// ─── Citation expansion ──────────────────────────────────────────────────────

/**
 * Rewrites every `ev` line number into the `evidence` text the rest of the
 * pipeline already understands, so nothing downstream needs to know that the
 * prompt format changed.
 */
function expandCitations(node: unknown, lines: string[]): unknown {
  if (Array.isArray(node)) return node.map((n) => expandCitations(n, lines));
  if (!node || typeof node !== "object") return node;

  const obj = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === "ev") continue;
    out[key] = expandCitations(value, lines);
  }
  if ("ev" in obj && typeof out.evidence !== "string") {
    const text = resolveCitation(obj.ev, lines);
    if (text) out.evidence = text;
  }
  return out;
}

// ─── Identity grounding ──────────────────────────────────────────────────────

/**
 * Fields naming a third party. These are the checkable claims — the ones a
 * recruiter can phone — so an invented one is the expensive failure.
 */
const EXTERNAL_FIELDS = ["organization", "issuer", "awardedBy"] as const;

/**
 * Fields naming the item itself: the skill, the project, the job title, the
 * degree, the discipline. Real, but the model may legitimately restate them.
 *
 * `field` belongs here and its absence was a bug. An education entry's degree
 * is the field most often rewritten ("B.E." → "Bachelor of Engineering") and
 * its discipline is the one most often copied verbatim ("Computer Science"),
 * so leaving `field` out meant the group's only survivor was the member least
 * likely to match.
 */
const SELF_FIELDS = ["name", "role", "degree", "field"] as const;

function stringField(item: Record<string, unknown>, key: string): string | undefined {
  const value = item[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Whether an item's named fields really occur in the source.
 *
 * Each field is scored *separately*. Scoring them joined — which is what the
 * first version of this did — invents a string that appears nowhere: the page
 * reads "B.E. Computer Science, Pune Institute of Technology" and the joined
 * identity came out as "Pune Institute of Technology Bachelor of Engineering",
 * whose longest matching run is four tokens of seven. That scores 0.57, below
 * the threshold, and a real degree from a real university was dropped as a
 * fabrication. The document had not changed; only the order the fields were
 * pasted together in.
 *
 * The two field groups are then held to different standards, because they
 * carry different risk:
 *
 *   An external name must ground. There is no benign reason for an employer,
 *   an issuer or an awarding body to be absent from the document it supposedly
 *   appears in, and this is the claim that does damage when invented.
 *
 *   A self-name need only be grounded by *one* of its group. The model
 *   legitimately normalizes these — "B.E." becomes "Bachelor of Engineering"
 *   while "Computer Science" beside it is copied verbatim — and rejecting an
 *   expanded abbreviation would discard true information for no safety. One of
 *   the group still has to match, which is what stops a real employer from
 *   being used to smuggle in a job title nobody held.
 */
function isItemGrounded(item: Record<string, unknown>, documentText: string): boolean {
  const externals = EXTERNAL_FIELDS.map((k) => stringField(item, k)).filter(
    (v): v is string => Boolean(v),
  );
  for (const value of externals) {
    if (evidenceScore(value, documentText) < EVIDENCE_THRESHOLD) return false;
  }

  const selves = SELF_FIELDS.map((k) => stringField(item, k)).filter((v): v is string => Boolean(v));

  // Nothing named at all. The schema requires a name on every one of these, so
  // an item reaching here named neither itself nor anyone else is malformed.
  if (!selves.length && !externals.length) return false;

  // An item that named only third parties is already fully verified above.
  if (!selves.length) return true;

  return selves.some((value) => evidenceScore(value, documentText) >= EVIDENCE_THRESHOLD);
}

/**
 * Drops items whose named entities do not occur in the source.
 *
 * This replaces the quote check for cited extractions. The quote check asked
 * "did the model copy a real sentence"; with citations the answer is yes by
 * construction, which is why it must be replaced rather than kept. It also
 * left a real loophole: a model could invent an item and attach a genuine but
 * unrelated sentence to it, and the check would pass. Verifying the names the
 * item itself asserts closes that, and is the question that actually matters.
 */
export function filterUncited(
  extraction: Extraction,
  documentText: string,
): { data: Extraction; dropped: Record<string, number> } {
  const dropped: Record<string, number> = {};

  const keep = <T extends object>(items: T[], label: string): T[] => {
    const out = items.filter((item) =>
      isItemGrounded(item as Record<string, unknown>, documentText),
    );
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

// ─── Dispatch ────────────────────────────────────────────────────────────────

/**
 * The base every shard's result is merged into.
 *
 * `summary` carries a truthful placeholder rather than an empty string: the
 * schema requires the field, and the identity shard normally replaces it. When
 * that shard is the one that failed, this is what the document is left with —
 * so it says what actually happened instead of implying an analysis that did
 * not occur.
 */
export function emptyExtraction(kind: DocumentKind, fileName: string): Extraction {
  const title =
    fileName.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").trim() || "Untitled document";
  return ExtractionSchema.parse({
    documentKind: kind,
    title,
    summary: `${title} — stored without a summary because document identification did not complete.`,
    person: {},
    skills: [],
    technologies: [],
    projects: [],
    experience: [],
    education: [],
    certifications: [],
    achievements: [],
    organizations: [],
    links: [],
    confidence: 0,
  });
}

export interface ShardOutcome {
  id: ShardId;
  ok: boolean;
  ms: number;
  error?: string;
}

export interface ShardedResult {
  extraction: Extraction;
  outcomes: ShardOutcome[];
  /** True when at least one shard returned usable data. */
  anySucceeded: boolean;
}

const SHARD_TIMEOUT_MS = Number(process.env.EXTRACT_SHARD_TIMEOUT_MS) || 25_000;
const SHARD_ATTEMPTS = 2;

/**
 * Runs one shard, retrying once with the validation errors fed back.
 *
 * Two attempts rather than three: a shard is a fifth of the work, so a failure
 * costs a fifth as much, and the whole point of the design is that the other
 * four shards still land. Spending a third attempt would extend the wall clock
 * for every document to rescue a fraction of one.
 */
async function runShard(
  shard: Shard,
  cited: CitedText,
  fileName: string,
  kindGuidance: string,
): Promise<{ id: ShardId; data?: Record<string, unknown>; error?: string; ms: number }> {
  const startedAt = Date.now();
  let priorErrors: string | undefined;
  let lastError = "shard failed";

  for (let attempt = 1; attempt <= SHARD_ATTEMPTS; attempt++) {
    try {
      const raw = await generate(
        buildShardPrompt(shard, cited, fileName, kindGuidance, priorErrors),
        shard.maxTokens,
        { json: true, timeoutMs: SHARD_TIMEOUT_MS },
      );
      const parsed = parseJSON<unknown>(raw, null);
      if (!parsed || typeof parsed !== "object") {
        priorErrors = "Response was not a parseable JSON object.";
        lastError = priorErrors;
        continue;
      }
      const expanded = expandCitations(parsed, cited.lines) as Record<string, unknown>;
      return { id: shard.id, data: expanded, ms: Date.now() - startedAt };
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e);
      priorErrors = undefined; // a transport failure is not a prompt problem
    }
  }

  return { id: shard.id, error: lastError, ms: Date.now() - startedAt };
}

/**
 * Dispatches every applicable shard concurrently and merges what comes back.
 *
 * Partial success is the normal, intended outcome rather than an error path.
 * If the projects shard times out, the document still gains its skills, its
 * employment history and its certifications — where the single-call design
 * lost the entire analysis to any one failure and fell back to the heuristic
 * extractor for all of it.
 */
export async function extractSharded(
  text: string,
  fileName: string,
  kind: DocumentKind,
  kindGuidance: string,
  charLimit: number,
): Promise<ShardedResult> {
  const cited = numberLines(text, charLimit);
  const ids = shardsFor(kind);

  const settled = await Promise.all(
    ids.map((id) => runShard(SHARDS[id], cited, fileName, kindGuidance)),
  );

  const merged: Record<string, unknown> = {
    ...(emptyExtraction(kind, fileName) as unknown as Record<string, unknown>),
  };
  const outcomes: ShardOutcome[] = [];
  let anySucceeded = false;

  for (const result of settled) {
    outcomes.push({
      id: result.id,
      ok: Boolean(result.data),
      ms: result.ms,
      ...(result.error ? { error: result.error } : {}),
    });
    if (!result.data) continue;

    // Only the fields this shard owns are taken from it. A shard that answered
    // outside its remit — a skills shard that also volunteered an employer —
    // is ignored for those keys, so two shards can never fight over one field.
    for (const field of SHARDS[result.id].fields) {
      const value = (result.data as Record<string, unknown>)[field];
      if (value === undefined || value === null) continue;
      if (Array.isArray(value) && value.length === 0) continue;
      if (typeof value === "string" && !value.trim()) continue;
      merged[field] = value;
      anySucceeded = true;
    }
  }

  // The merge is re-validated as a whole: each shard was checked for parseable
  // JSON, but only the assembled object is checked against the real schema.
  const outcome = ExtractionSchema.safeParse(merged);
  if (outcome.success) {
    return { extraction: outcome.data, outcomes, anySucceeded };
  }

  // A field-level rejection must not discard the shards that were fine, so the
  // offending paths are dropped and the rest is kept.
  for (const issue of outcome.error.issues) {
    const top = issue.path[0];
    if (typeof top === "string" && top in merged) {
      const blank = (emptyExtraction(kind, fileName) as unknown as Record<string, unknown>)[top];
      merged[top] = blank;
    }
  }
  const salvaged = ExtractionSchema.safeParse(merged);
  return {
    extraction: salvaged.success ? salvaged.data : emptyExtraction(kind, fileName),
    outcomes,
    anySucceeded: anySucceeded && salvaged.success,
  };
}
