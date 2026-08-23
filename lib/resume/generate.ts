/**
 * Resume generation.
 *
 * The model is used for what it is good at — turning terse extracted facts into
 * strong professional prose — and structurally prevented from doing what it is
 * bad at: making things up.
 *
 * Three mechanisms enforce that:
 *
 *   1. The model never writes the resume. It receives a fact sheet and returns
 *      JSON containing only rewritten bullet text and a summary. Section
 *      structure, employers, dates, credential ids and links are rendered
 *      deterministically from the knowledge base and the model never touches
 *      them.
 *   2. Every rewritten line is verified against the source text for that exact
 *      entry. A number or proper noun that is not in the source is a
 *      fabrication, and the line is rejected.
 *   3. A rejected line falls back to the document's own wording. The resume
 *      still gets written; it just gets written truthfully.
 */
import { z } from "zod";
import { generate, hasKey, parseJSON } from "../cohere";
import { buildResumeData, factSheet, type ResumeData, type ResumeEntry } from "./data";
import { groupSkills } from "./skillGroups";
import { scoreResume, tailorResume, type AtsReport } from "./tailor";
import type { KnowledgeProfile } from "../knowledge/types";

// ─── Polish schema ───────────────────────────────────────────────────────────

const PolishSchema = z.object({
  summary: z.string().trim().max(700).optional(),
  entries: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        bullets: z.array(z.string().trim().min(3).max(400)).max(6).default([]),
      }),
    )
    .max(40)
    .default([]),
});

export type Polish = z.infer<typeof PolishSchema>;

// ─── Fact verification ───────────────────────────────────────────────────────

/**
 * Words a resume writer legitimately capitalizes without them being facts:
 * sentence openers, and the vocabulary of impact statements. Anything
 * capitalized and *not* on this list has to be traceable to the source, because
 * that is what an invented employer or product name looks like.
 */
const SAFE_CAPITALIZED = new Set([
  "a", "an", "the", "and", "or", "but", "for", "with", "using", "to", "of", "in", "on", "at",
  "by", "from", "as", "into", "across", "through", "via", "per", "over", "under",
  "built", "designed", "developed", "implemented", "created", "delivered", "led", "drove",
  "improved", "optimized", "reduced", "increased", "automated", "integrated", "deployed",
  "engineered", "architected", "collaborated", "coordinated", "managed", "maintained",
  "researched", "analyzed", "tested", "documented", "refactored", "migrated", "shipped",
  "owned", "partnered", "presented", "trained", "mentored", "supported", "streamlined",
  "achieved", "completed", "contributed", "applied", "produced", "enabled", "established",
  "this", "that", "these", "those", "it", "its", "their", "there", "when", "where", "while",
  "worked", "responsible", "key", "core", "end", "full", "cross", "team", "project",
  // Pronouns and discourse markers.
  //
  // This list was written for resume bullets, which are terse and third person.
  // The same verifier also gates chat answers, which are conversational and
  // address the reader directly — so "Your strongest skills are…" and
  // "Additionally, …" were reported as invented names and the entire answer
  // was discarded. None of these words names anything, so treating them as
  // safe cannot let a fabricated employer or metric through; it only stops the
  // gate from firing on ordinary English.
  "i", "you", "your", "yours", "my", "mine", "we", "our", "ours", "they", "them",
  "he", "she", "his", "her", "hers", "who", "whom", "whose", "what", "which", "why", "how",
  "additionally", "also", "however", "overall", "furthermore", "moreover", "although",
  "based", "according", "together", "both", "each", "all", "some", "several", "most",
  "if", "then", "so", "because", "since", "before", "after", "during", "between",
  "no", "not", "none", "nothing", "yes", "note",
]);

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/**
 * Lets a date be recognised however it is written.
 *
 * Dates are stored as "2024-01" but read back as "January 2024", so a
 * perfectly grounded sentence naming the month was reported as introducing
 * the invented name "January". Appending the month names implied by the
 * source's own ISO dates makes the haystack say what it already means.
 *
 * This cannot launder a fabrication: a month name is only accepted when the
 * source genuinely contains a date in that month.
 */
function withDateSynonyms(source: string): string {
  const extras: string[] = [];
  for (const m of source.matchAll(/\b\d{4}-(\d{2})\b/g)) {
    const index = Number(m[1]) - 1;
    if (index >= 0 && index < 12) extras.push(MONTH_NAMES[index], MONTH_NAMES[index].slice(0, 3));
  }
  return extras.length ? `${source} ${extras.join(" ")}` : source;
}

/** Digits appearing in a claim — the classic fabrication vector on a resume. */
function numbersIn(text: string): string[] {
  return [...text.matchAll(/\d+(?:[.,]\d+)*\s*%?/g)].map((m) => m[0].replace(/\s+/g, ""));
}

/**
 * Capitalized tokens that look like names of things.
 *
 * A possessive is reduced to the name it is formed from: the source says
 * "Priya Narayanan", the sentence says "Narayanan's internship", and the
 * apostrophe-s is grammar rather than a second entity. Without this the
 * verifier reported a correctly grounded name as invented.
 */
function properNounsIn(text: string): string[] {
  const trimmed = text.trimStart();
  return [...text.matchAll(/\b[A-Z][A-Za-z0-9+#.&'’-]{1,}\b/g)]
    .filter((m) => {
      // A sentence-opening adverb is capitalized by grammar, not because it
      // names anything: "Firstly, …", "Notably, …", "Consequently, …".
      // Enumerating them never ends, so the class is recognised instead — but
      // only in first position, so a genuine "-ly" product name appearing mid
      // sentence is still checked against the source.
      const isFirstWord = m.index === text.length - trimmed.length;
      return !(isFirstWord && /ly$/i.test(m[0]));
    })
    .map((m) => m[0].replace(/['’]s$/i, "").replace(/['’]$/, ""))
    .filter((w) => w.length > 1 && !SAFE_CAPITALIZED.has(w.toLowerCase()));
}

export interface VerificationFailure {
  reason: string;
  offending: string;
}

/**
 * Checks that a rewritten line introduces no fact absent from its source.
 *
 * Only *additions* are policed. Rewording, reordering and compressing the
 * source are all fine — that is the point of the polish step. What is not fine
 * is a number or a name that has no origin in the user's documents.
 */
export function verifyClaim(claim: string, source: string): VerificationFailure | null {
  const haystack = withDateSynonyms(source).toLowerCase();
  const haystackDigits = haystack.replace(/\s+/g, "");

  for (const n of numbersIn(claim)) {
    // Compare with whitespace removed so "30 %" in the claim matches "30%" in
    // the source, and a bare year matches inside a date range.
    if (!haystackDigits.includes(n.toLowerCase())) {
      return { reason: "introduces a number that is not in the source document", offending: n };
    }
  }

  for (const noun of properNounsIn(claim)) {
    if (!haystack.includes(noun.toLowerCase())) {
      return { reason: "introduces a name that is not in the source document", offending: noun };
    }
  }

  return null;
}

// ─── Prompt ──────────────────────────────────────────────────────────────────

const POLISH_RULES = `You are rewriting the wording of a resume. You are NOT writing the resume itself — sections, employers, dates and links are already handled.

ABSOLUTE RULES:
1. Use ONLY the facts given. Never add a company, product, technology, metric, percentage, team size, duration or outcome that is not in the facts.
2. If a fact has no number, write an impact-oriented line WITHOUT a number. Never estimate, never write "significantly", "drastically", or invent a percentage.
3. Keep every proper noun exactly as written in the facts. Do not rename anything.
4. Start each bullet with a strong past-tense verb. No first-person pronouns. No "Responsible for".
5. One line per bullet, 12–28 words, no trailing period required.
6. Do not pad with buzzwords ("passionate", "results-driven", "synergy", "dynamic professional").
7. Return one entry per id you were given. Keep the same number of bullets as facts provided, or fewer.

The summary is 2–3 sentences describing what this person actually does, built only from the facts. No adjectives that the facts do not support.`;

function buildPolishPrompt(data: ResumeData, template: string): string {
  const entries = [
    ...data.experience,
    ...data.internships,
    ...data.projects,
  ].filter((e) => e.bullets.length);

  const entryBlocks = entries
    .map((e) => {
      const facts = e.bullets.map((b) => `    - ${b.text}`).join("\n");
      return `  id: ${e.entityId}
    heading: ${e.heading}${e.organization ? `\n    organization: ${e.organization}` : ""}${
      e.technologies.length ? `\n    technologies: ${e.technologies.join(", ")}` : ""
    }
    facts:
${facts}`;
    })
    .join("\n\n");

  return `${POLISH_RULES}

Resume style: ${template}.

Candidate facts:
${factSheet(data)}

Entries to rewrite:
${entryBlocks || "  (none)"}

Return ONLY this JSON:
{
  "summary": "2-3 sentence professional summary built strictly from the facts above",
  "entries": [
    { "id": "<exact id from above>", "bullets": ["rewritten line", "rewritten line"] }
  ]
}`;
}

// ─── Polish ──────────────────────────────────────────────────────────────────

export interface PolishReport {
  /** Whether the model was used at all. */
  used: boolean;
  /** Bullets the model rewrote and that passed verification. */
  accepted: number;
  /** Bullets rejected as fabrications, with the reason. */
  rejected: { entityId: string; text: string; reason: string; offending: string }[];
  /** Set when the summary itself failed verification and was discarded. */
  summaryRejected?: string;
  error?: string;
}

export interface PolishedResume {
  summary?: string;
  /** entityId → verified rewritten bullets. Absent ids keep their source text. */
  bullets: Map<string, string[]>;
  report: PolishReport;
}

/**
 * Runs the polish step and verifies every line it returns.
 *
 * Returns an empty polish (not an error) when there is no AI key or the call
 * fails — the deterministic renderer produces a complete, accurate resume on
 * its own, so an unavailable model degrades wording quality rather than
 * blocking the feature.
 */
export async function polishResume(
  data: ResumeData,
  template: string,
): Promise<PolishedResume> {
  const empty = (report: PolishReport): PolishedResume => ({ bullets: new Map(), report });

  if (!hasKey()) {
    return empty({ used: false, accepted: 0, rejected: [], error: "No AI provider configured." });
  }

  let parsed: Polish;
  try {
    const raw = await generate(buildPolishPrompt(data, template), 2200, {
      json: true,
      timeoutMs: 45_000,
    });
    const json = parseJSON<unknown>(raw, null);
    const result = PolishSchema.safeParse(json);
    if (!result.success) {
      return empty({
        used: false,
        accepted: 0,
        rejected: [],
        error: `AI response failed validation: ${result.error.issues
          .slice(0, 4)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}`,
      });
    }
    parsed = result.data;
  } catch (e: unknown) {
    return empty({
      used: false,
      accepted: 0,
      rejected: [],
      error: e instanceof Error ? e.message : String(e),
    });
  }

  const byId = new Map<string, ResumeEntry>();
  for (const e of [...data.experience, ...data.internships, ...data.projects]) {
    byId.set(e.entityId, e);
  }

  const report: PolishReport = { used: true, accepted: 0, rejected: [] };
  const bullets = new Map<string, string[]>();

  for (const entry of parsed.entries) {
    const source = byId.get(entry.id);
    if (!source) continue; // an id the model invented — nothing to attach it to
    const verified: string[] = [];
    for (const line of entry.bullets) {
      const failure = verifyClaim(line, source.sourceText);
      if (failure) {
        report.rejected.push({
          entityId: entry.id,
          text: line,
          reason: failure.reason,
          offending: failure.offending,
        });
        continue;
      }
      verified.push(line);
      report.accepted++;
    }
    if (verified.length) bullets.set(entry.id, verified);
  }

  // The summary draws on the whole resume, so it is checked against every
  // entry's source text plus the contact and skills facts.
  let summary: string | undefined;
  if (parsed.summary) {
    const allSource = [
      factSheet(data),
      ...[...byId.values()].map((e) => e.sourceText),
      ...data.education.map((e) => e.sourceText),
      ...data.certifications.map((e) => e.sourceText),
      ...data.achievements.map((e) => e.sourceText),
    ].join("\n");
    const failure = verifyClaim(parsed.summary, allSource);
    if (failure) {
      report.summaryRejected = `${failure.reason} ("${failure.offending}")`;
    } else {
      summary = parsed.summary;
    }
  }

  return { ...(summary ? { summary } : {}), bullets, report };
}

// ─── Markdown rendering ──────────────────────────────────────────────────────

function escapeMd(s: string): string {
  return s.replace(/([*_`[\]])/g, "\\$1");
}

function contactLine(data: ResumeData): string {
  const parts = [
    data.contact.email,
    data.contact.phone,
    data.contact.location,
    ...data.contact.links.map((l) => `[${l.label}](${l.url})`),
  ].filter(Boolean);
  return parts.join(" | ");
}

/** Renders one entry, preferring verified AI wording over the raw source. */
function renderEntry(entry: ResumeEntry, polished: Map<string, string[]>, showTech: boolean): string {
  const lines: string[] = [];
  const right = entry.dateLabel ? ` *${entry.dateLabel}*` : "";
  lines.push(`### ${escapeMd(entry.heading)}`);

  // Built conditionally: a personal project has no organization, and emitting
  // the bold markers around an empty string printed a literal "****" before the
  // date on every such entry.
  const subtitleParts = [entry.organization, entry.location].filter(Boolean);
  if (subtitleParts.length && entry.dateLabel) {
    lines.push(`**${escapeMd(subtitleParts.join(", "))}** —${right}`);
  } else if (subtitleParts.length) {
    lines.push(`**${escapeMd(subtitleParts.join(", "))}**`);
  } else if (entry.dateLabel) {
    lines.push(right.trim());
  }

  const bullets = polished.get(entry.entityId) ?? entry.bullets.map((b) => b.text);
  for (const b of bullets) lines.push(`- ${escapeMd(b)}`);

  if (showTech && entry.technologies.length) {
    lines.push(`- **Technologies:** ${entry.technologies.map(escapeMd).join(", ")}`);
  }
  if (entry.url) lines.push(`- [${entry.url}](${entry.url})`);

  return lines.join("\n");
}

/**
 * Renders the resume as Markdown — the format the existing UI shows in its
 * editable text area and hands back for PDF generation, so user edits survive
 * all the way to the printed page.
 *
 * Every section is conditional. An empty section is omitted entirely rather
 * than printed with "N/A", because a heading with nothing under it makes a
 * resume look unfinished.
 */
export function renderResumeMarkdown(data: ResumeData, polish: PolishedResume): string {
  const out: string[] = [];

  out.push(`# ${data.contact.name || "Your Name"}`);
  const contact = contactLine(data);
  if (contact) out.push(contact);

  if (polish.summary) {
    out.push(`\n## Summary\n${polish.summary}`);
  } else if (data.contact.title) {
    // No AI summary: the user's own stated title is the honest substitute.
    out.push(`\n## Summary\n${escapeMd(data.contact.title)}`);
  }

  if (data.technicalSkills.length || data.softSkills.length) {
    out.push(`\n## Skills`);
    // Grouped rather than listed. A single undifferentiated line of twenty
    // names is the clearest signal a resume was generated; the same names split
    // by category are the fastest way for a reader to place the candidate.
    // Falls back to one line when there is only one group, since a lone
    // category label duplicates the section heading.
    const groups = groupSkills(data.technicalSkills);
    if (groups.length > 1) {
      for (const group of groups) {
        out.push(`**${group.category}:** ${group.skills.map(escapeMd).join(", ")}`);
      }
    } else if (data.technicalSkills.length) {
      out.push(`**Technical:** ${data.technicalSkills.map(escapeMd).join(", ")}`);
    }
    if (data.softSkills.length) {
      out.push(`**Professional:** ${data.softSkills.map(escapeMd).join(", ")}`);
    }
  }

  const section = (title: string, entries: ResumeEntry[], showTech: boolean) => {
    if (!entries.length) return;
    out.push(`\n## ${title}`);
    for (const e of entries) out.push(renderEntry(e, polish.bullets, showTech));
  };

  section("Experience", data.experience, true);
  section("Internships", data.internships, true);
  section("Projects", data.projects, true);
  section("Education", data.education, false);

  if (data.certifications.length) {
    out.push(`\n## Certifications`);
    for (const c of data.certifications) {
      const bits = [c.organization, c.dateLabel].filter(Boolean).join(" · ");
      out.push(`- **${escapeMd(c.heading)}**${bits ? ` — ${escapeMd(bits)}` : ""}`);
    }
  }

  if (data.achievements.length) {
    out.push(`\n## Achievements`);
    for (const a of data.achievements) {
      const bits = [a.organization, a.dateLabel].filter(Boolean).join(" · ");
      out.push(`- **${escapeMd(a.heading)}**${bits ? ` — ${escapeMd(bits)}` : ""}`);
    }
  }

  return out.join("\n\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export interface GeneratedResume {
  markdown: string;
  data: ResumeData;
  report: PolishReport;
  /** True when the knowledge base has nothing to build a resume from. */
  empty: boolean;
  /**
   * Scoring and gap analysis. Always present — a resume built without a job
   * description still gets the generic checks, because "your bullets carry no
   * numbers" is useful whether or not a specific role is in mind.
   */
  ats: AtsReport;
}

export interface GenerateOptions {
  /**
   * A posting to tailor against. Reorders and reprioritises verified content
   * and reports what the posting asks for that the user cannot evidence. It
   * never adds anything to the document — see lib/resume/tailor.ts.
   */
  jobDescription?: string;
}

/**
 * Builds a resume from the user's verified knowledge.
 *
 * Fails loudly when there is nothing to build from. Returning a plausible-
 * looking template with placeholder content would be worse than an error: the
 * user would not notice until an employer did.
 */
export async function generateResume(
  kp: KnowledgeProfile,
  template: string,
  opts: GenerateOptions = {},
): Promise<GeneratedResume> {
  const built = buildResumeData(kp);

  if (built.isEmpty) {
    return {
      markdown: "",
      data: built,
      report: { used: false, accepted: 0, rejected: [] },
      empty: true,
      ats: scoreResume(built, opts.jobDescription),
    };
  }

  // Tailoring runs before polishing, so the model rewrites the entries in the
  // order they will actually be read — and so its bullet budget is spent on
  // the entries the posting cares about rather than on whichever happened to
  // be most recent.
  const jd = opts.jobDescription?.trim();
  const { data, ats } = jd
    ? (() => {
        const tailored = tailorResume(built, jd);
        return { data: tailored.data, ats: tailored.report };
      })()
    : { data: built, ats: scoreResume(built) };

  const polish = await polishResume(data, template);
  return {
    markdown: renderResumeMarkdown(data, polish),
    data,
    report: polish.report,
    empty: false,
    ats,
  };
}
