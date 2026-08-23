/**
 * Job-description tailoring and ATS scoring.
 *
 * What this does is reorder and report. What it deliberately does not do is
 * write anything into the resume that the user's documents do not support.
 *
 * That distinction is the whole design. Every product in this category tailors
 * a resume by asking a model to rewrite it "for this role", which in practice
 * means the model adds the job description's keywords to the candidate's
 * experience — and the candidate then walks into an interview holding a
 * document claiming skills they never told anyone they had. This system is
 * built on the opposite promise, so tailoring here is:
 *
 *   Reordering. The projects and roles that evidence what the posting asks for
 *   move to the top, because a recruiter reads the first two bullets of the
 *   first entry and little else. Nothing is added or removed.
 *
 *   Reprioritising. The skills section leads with the ones the posting names,
 *   drawn from the skills the candidate already has evidence for.
 *
 *   Reporting the gap. Requirements with no evidence are shown to the *user* as
 *   things to address — they never appear on the document. A gap the candidate
 *   can see is useful; a gap silently papered over is a liability.
 *
 * Matching is deterministic and free. Both sides are canonicalized through the
 * same function the knowledge graph uses, so "PostgreSQL", "postgres" and
 * "Postgres" are one requirement rather than three, and no API call is needed
 * to notice it.
 */
import { canonicalizeSkill } from "../knowledge/normalize";
import { SKILL_VOCAB } from "../knowledge/extract";
import type { ResumeData, ResumeEntry } from "./data";

// ─── Requirement extraction ──────────────────────────────────────────────────

/**
 * Every skill name the system knows, canonicalized.
 *
 * Built from the deterministic extractor's vocabulary rather than a second list
 * maintained here, so a term the extractor can find in a document is a term the
 * matcher can find in a posting. Two vocabularies would drift, and the failure
 * would be silent: a requirement the candidate demonstrably meets, reported as
 * a gap.
 */
const KNOWN_SKILLS: Map<string, string> = (() => {
  const map = new Map<string, string>();
  for (const term of SKILL_VOCAB) {
    const { key, display } = canonicalizeSkill(term);
    if (key) map.set(key, display);
  }
  return map;
})();

/** Longest known skill name in words, so n-gram scanning knows where to stop. */
const MAX_SKILL_WORDS = 4;

/**
 * Sections of a posting that mark a requirement as optional.
 *
 * A posting's "nice to have" block is genuinely different from its
 * requirements, and scoring them the same way punishes a candidate for not
 * having something the employer already said was optional.
 */
const PREFERRED_MARKERS =
  /\b(nice[-\s]to[-\s]have|preferred|bonus|plus|desirable|good to have|advantageous)\b/i;

const REQUIRED_MARKERS =
  /\b(requirements?|qualifications?|must[-\s]have|essential|you will need|what you.{0,5}ll need|minimum)\b/i;

export type RequirementWeight = "required" | "preferred";

export interface Requirement {
  /** Canonical display name, matching how the resume spells it. */
  name: string;
  /** Deduplication key, shared with the knowledge graph. */
  key: string;
  weight: RequirementWeight;
  /** How many times the posting mentions it — a proxy for how much it matters. */
  mentions: number;
}

/**
 * Splits a posting into blocks and labels each required or preferred.
 *
 * Heading-driven rather than sentence-driven: postings put their optional
 * requirements under a heading and then list them plainly, so the heading is
 * the signal and the individual lines carry no marker of their own.
 */
function labelledBlocks(jd: string): { text: string; weight: RequirementWeight }[] {
  const lines = jd.split(/\r?\n/);
  const blocks: { text: string; weight: RequirementWeight }[] = [];
  let weight: RequirementWeight = "required";
  let buffer: string[] = [];

  const flush = () => {
    if (buffer.length) blocks.push({ text: buffer.join("\n"), weight });
    buffer = [];
  };

  for (const line of lines) {
    // A heading is short and names the section; a bullet that happens to
    // contain "preferred" is not a heading and must not switch the mode for
    // everything after it.
    const isHeading = line.trim().length > 0 && line.trim().length < 60;
    if (isHeading && PREFERRED_MARKERS.test(line)) {
      flush();
      weight = "preferred";
      continue;
    }
    if (isHeading && REQUIRED_MARKERS.test(line)) {
      flush();
      weight = "required";
      continue;
    }
    buffer.push(line);
  }
  flush();
  return blocks;
}

/** Scans text for known skill names, longest match first. */
function skillsIn(text: string): Map<string, number> {
  const found = new Map<string, number>();
  const words = text.split(/[^A-Za-z0-9+#.]+/).filter(Boolean);

  for (let i = 0; i < words.length; i++) {
    // Longest first so "Machine Learning" is one requirement, not evidence for
    // a "Learning" that nobody asked for.
    for (let n = Math.min(MAX_SKILL_WORDS, words.length - i); n >= 1; n--) {
      const phrase = words.slice(i, i + n).join(" ");
      const { key } = canonicalizeSkill(phrase);
      if (!key || !KNOWN_SKILLS.has(key)) continue;
      found.set(key, (found.get(key) ?? 0) + 1);
      i += n - 1;
      break;
    }
  }
  return found;
}

/**
 * The skills a posting asks for, deduplicated and weighted.
 *
 * A term appearing in both a required and a preferred block is required: the
 * employer listed it as essential somewhere, and the softer mention does not
 * retract that.
 */
export function extractRequirements(jobDescription: string): Requirement[] {
  const byKey = new Map<string, Requirement>();

  for (const block of labelledBlocks(jobDescription)) {
    for (const [key, mentions] of skillsIn(block.text)) {
      const existing = byKey.get(key);
      if (existing) {
        existing.mentions += mentions;
        if (block.weight === "required") existing.weight = "required";
        continue;
      }
      byKey.set(key, {
        key,
        name: KNOWN_SKILLS.get(key) ?? key,
        weight: block.weight,
        mentions,
      });
    }
  }

  return [...byKey.values()].sort(
    (a, b) =>
      Number(b.weight === "required") - Number(a.weight === "required") ||
      b.mentions - a.mentions ||
      a.name.localeCompare(b.name),
  );
}

// ─── Matching ────────────────────────────────────────────────────────────────

/** Canonical keys for everything the candidate has evidence for. */
function candidateSkillKeys(data: ResumeData): Map<string, string> {
  const map = new Map<string, string>();
  const add = (name: string) => {
    const { key, display } = canonicalizeSkill(name);
    if (key && !map.has(key)) map.set(key, display);
  };

  for (const s of data.technicalSkills) add(s);
  for (const s of data.softSkills) add(s);
  // Technologies attached to a project or a role count as evidence even when
  // they never made the skills list, which is capped for length. A candidate
  // whose posting-relevant technology was cut by that cap is exactly the case
  // tailoring exists to fix.
  for (const entry of [
    ...data.experience,
    ...data.internships,
    ...data.projects,
  ]) {
    for (const t of entry.technologies) add(t);
  }
  return map;
}

export interface RequirementMatch extends Requirement {
  /** Whether the candidate has evidence for this requirement. */
  met: boolean;
  /** How the candidate's documents spell it, when met. */
  asStated?: string;
}

export function matchRequirements(data: ResumeData, requirements: Requirement[]): RequirementMatch[] {
  const have = candidateSkillKeys(data);
  return requirements.map((r) => {
    const asStated = have.get(r.key);
    return { ...r, met: Boolean(asStated), ...(asStated ? { asStated } : {}) };
  });
}

// ─── Scoring ─────────────────────────────────────────────────────────────────

export interface ScoreComponent {
  label: string;
  /** 0–100 for this component. */
  score: number;
  /** Share of the overall score, 0–1. */
  weight: number;
  /** What the user should do about it. Absent when the component is fine. */
  advice?: string;
}

export interface AtsReport {
  /** 0–100 overall. */
  score: number;
  components: ScoreComponent[];
  matched: RequirementMatch[];
  /** Requirements with no evidence — shown to the user, never to an employer. */
  gaps: RequirementMatch[];
  /** Present when no job description was supplied: the score is generic. */
  generic: boolean;
}

/** Bullets across every entry that would be printed. */
function allBullets(data: ResumeData): string[] {
  return [...data.experience, ...data.internships, ...data.projects]
    .flatMap((e) => e.bullets)
    .map((b) => b.text);
}

/**
 * Scores a resume, against a posting when one is supplied.
 *
 * The components are the things a real applicant tracking system and a real
 * screener both react to, and each carries advice rather than only a number —
 * a score with no instruction attached tells the user they are failing without
 * telling them at what, which is the standard complaint about every tool that
 * prints one.
 */
export function scoreResume(data: ResumeData, jobDescription?: string): AtsReport {
  const requirements = jobDescription ? extractRequirements(jobDescription) : [];
  const matched = matchRequirements(data, requirements);
  const gaps = matched.filter((m) => !m.met);
  const components: ScoreComponent[] = [];

  // ── Keyword coverage ──
  if (matched.length) {
    // Required requirements are worth double a preferred one, so a candidate
    // meeting every hard requirement and no optional extras still scores well.
    const weightOf = (m: RequirementMatch) => (m.weight === "required" ? 2 : 1);
    const total = matched.reduce((sum, m) => sum + weightOf(m), 0);
    const earned = matched.filter((m) => m.met).reduce((sum, m) => sum + weightOf(m), 0);
    const missedRequired = gaps.filter((g) => g.weight === "required");
    components.push({
      label: "Keyword match",
      score: Math.round((earned / total) * 100),
      weight: 0.45,
      ...(missedRequired.length
        ? {
            advice: `The posting requires ${missedRequired
              .slice(0, 5)
              .map((g) => g.name)
              .join(", ")}. Upload a document that evidences ${
              missedRequired.length === 1 ? "it" : "them"
            } — a certificate, a project write-up or a repository.`,
          }
        : {}),
    });
  }

  // ── Contact completeness ──
  const contactBits = [
    data.contact.name,
    data.contact.email,
    data.contact.phone,
    data.contact.location,
    data.contact.links.length ? "links" : "",
  ].filter(Boolean);
  components.push({
    label: "Contact details",
    score: Math.round((contactBits.length / 5) * 100),
    weight: 0.1,
    ...(contactBits.length < 5
      ? { advice: "Add your missing contact fields in Profile — parsers reject resumes with no reachable contact." }
      : {}),
  });

  // ── Quantification ──
  const bullets = allBullets(data);
  const quantified = bullets.filter((b) => /\d/.test(b)).length;
  const quantRate = bullets.length ? quantified / bullets.length : 0;
  components.push({
    label: "Quantified impact",
    // A third of bullets carrying a number is the realistic target; treating
    // 100% as the goal would push the user toward inventing metrics, which is
    // the one thing this system exists to prevent.
    score: Math.round(Math.min(quantRate / 0.33, 1) * 100),
    weight: 0.2,
    ...(quantRate < 0.33
      ? {
          advice: `${quantified} of ${bullets.length} bullets carry a number. Numbers are the strongest thing a bullet can hold — add real figures to your source documents and re-upload.`,
        }
      : {}),
  });

  // ── Section coverage ──
  const sections = [
    data.experience.length || data.internships.length,
    data.projects.length,
    data.education.length,
    data.technicalSkills.length,
  ].filter(Boolean).length;
  components.push({
    label: "Section coverage",
    score: Math.round((sections / 4) * 100),
    weight: 0.15,
    ...(sections < 4
      ? { advice: "Screeners look for experience, projects, education and skills. Upload a document covering whichever is missing." }
      : {}),
  });

  // ── Evidence depth ──
  components.push({
    label: "Evidence depth",
    // Three source documents is where a knowledge base starts corroborating
    // itself — one document is a single unverified account.
    score: Math.round(Math.min(data.sourceDocumentCount / 3, 1) * 100),
    weight: 0.1,
    ...(data.sourceDocumentCount < 3
      ? { advice: "Only " + data.sourceDocumentCount + " document(s) back this resume. More sources mean stronger, better-corroborated entries." }
      : {}),
  });

  // Reweighted across whatever components apply, so a resume scored without a
  // posting is not capped at 55 for missing a component that was never run.
  const totalWeight = components.reduce((sum, c) => sum + c.weight, 0);
  const score = Math.round(
    components.reduce((sum, c) => sum + c.score * c.weight, 0) / totalWeight,
  );

  return { score, components, matched, gaps, generic: !jobDescription };
}

// ─── Tailoring ───────────────────────────────────────────────────────────────

/** How strongly one entry speaks to the posting. */
function entryRelevance(entry: ResumeEntry, requirements: Requirement[]): number {
  if (!requirements.length) return 0;
  const haystack = [
    entry.heading,
    entry.organization ?? "",
    ...entry.technologies,
    ...entry.bullets.map((b) => b.text),
  ]
    .join(" ")
    .toLowerCase();

  let score = 0;
  for (const r of requirements) {
    if (!haystack.includes(r.name.toLowerCase())) continue;
    score += r.weight === "required" ? 3 : 1;
  }
  return score;
}

/**
 * Reorders entries and skills so the posting-relevant ones lead.
 *
 * Stable within a relevance band: entries the posting says nothing about keep
 * their existing recency order rather than being shuffled arbitrarily, so
 * tailoring for a role the candidate is a poor match for changes nothing
 * instead of producing a scrambled resume.
 *
 * Returns a new ResumeData. Nothing is mutated, because the untailored version
 * is what the user gets back when they clear the posting.
 */
export function tailorResume(data: ResumeData, jobDescription: string): {
  data: ResumeData;
  report: AtsReport;
} {
  const requirements = extractRequirements(jobDescription);
  const report = scoreResume(data, jobDescription);

  const reorder = (entries: ResumeEntry[]): ResumeEntry[] =>
    entries
      .map((entry, index) => ({ entry, index, relevance: entryRelevance(entry, requirements) }))
      .sort((a, b) => b.relevance - a.relevance || a.index - b.index)
      .map((x) => x.entry);

  // The posting's own vocabulary first, in the order the posting emphasises it,
  // then everything else in its existing strength order.
  const wanted = new Set(requirements.map((r) => r.key));
  const rankSkill = (name: string): number => {
    const { key } = canonicalizeSkill(name);
    if (!wanted.has(key)) return Number.MAX_SAFE_INTEGER;
    return requirements.findIndex((r) => r.key === key);
  };
  const prioritise = (skills: string[]): string[] =>
    skills
      .map((name, index) => ({ name, index, rank: rankSkill(name) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((x) => x.name);

  return {
    data: {
      ...data,
      technicalSkills: prioritise(data.technicalSkills),
      experience: reorder(data.experience),
      internships: reorder(data.internships),
      projects: reorder(data.projects),
    },
    report,
  };
}
