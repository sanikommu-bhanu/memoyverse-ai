/**
 * Selects and orders what goes on the resume.
 *
 * Everything here comes from entities the ingestion pipeline extracted and
 * verified; nothing is invented and nothing is hard-coded. The job of this
 * module is editorial: a resume is a *selection*, and a knowledge base with 60
 * skills and 12 projects has to become one or two pages of the most relevant,
 * best-evidenced material.
 *
 * Selection rules, in order of importance:
 *   - Recency. Reverse-chronological is what recruiters and ATS parsers expect.
 *   - Corroboration. A project evidenced by three documents outranks one
 *     mentioned in passing.
 *   - Completeness. An entry with dates, an organization and highlights says
 *     more than a bare name, so it is preferred when space is short.
 */
import { dateSortValue, formatDateRange as formatRange } from "../knowledge/normalize";
import { entityRecency, evidenceCount, skillStrength } from "../knowledge/profile";
import type { Entity, KnowledgeProfile, Relation } from "../knowledge/types";

// ─── Shapes ──────────────────────────────────────────────────────────────────

export interface ResumeContact {
  name: string;
  email?: string;
  phone?: string;
  location?: string;
  title?: string;
  links: { label: string; url: string }[];
}

export interface ResumeBullet {
  /** The text as the source document stated it. */
  text: string;
  /** Documents backing this line. */
  sourceDocIds: string[];
}

export interface ResumeEntry {
  entityId: string;
  /** Job title, project name, degree, certificate name. */
  heading: string;
  /** Company, university, issuer. */
  organization?: string;
  location?: string;
  dateLabel?: string;
  bullets: ResumeBullet[];
  technologies: string[];
  url?: string;
  /** Everything the source documents actually say about this entry, joined. */
  sourceText: string;
  sourceDocIds: string[];
  sortValue: number;
}

export interface ResumeData {
  contact: ResumeContact;
  /** Skills grouped for a "Technical Skills" block. */
  technicalSkills: string[];
  softSkills: string[];
  experience: ResumeEntry[];
  internships: ResumeEntry[];
  projects: ResumeEntry[];
  education: ResumeEntry[];
  certifications: ResumeEntry[];
  achievements: ResumeEntry[];
  /** True when there is genuinely nothing to put on a resume. */
  isEmpty: boolean;
  /** Documents that contributed to this resume. */
  sourceDocumentCount: number;
}

// ─── Limits ──────────────────────────────────────────────────────────────────

/**
 * Caps chosen for a one-to-two page resume. They bound the *output*, not the
 * knowledge base: everything remains searchable and appears in the portfolio,
 * which has no length pressure.
 */
const LIMITS = {
  technicalSkills: 20,
  softSkills: 6,
  experience: 6,
  internships: 4,
  projects: 6,
  education: 4,
  certifications: 10,
  achievements: 8,
  bulletsPerEntry: 5,
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function formatDateRange(entity: Entity): string | undefined {
  return formatRange(entity.attributes.dates);
}

function docIds(entity: Entity): string[] {
  return [...new Set(entity.sources.map((s) => s.docId))];
}

/**
 * The verbatim source material for an entity: its extracted attributes plus the
 * evidence quotes from every document that mentioned it. The AI polish step is
 * fact-checked against exactly this string, so anything absent from it cannot
 * legitimately appear on the resume.
 */
function sourceTextFor(entity: Entity): string {
  const a = entity.attributes;
  const parts = [
    entity.name,
    a.title,
    a.organization,
    a.issuer,
    a.awardedBy,
    a.field,
    a.grade,
    a.location,
    a.description,
    a.problem,
    a.solution,
    a.contribution,
    a.outcome,
    a.credentialId,
    a.url,
    ...(a.highlights ?? []),
    ...(a.topics ?? []),
    a.dates?.raw,
    a.dates?.start,
    a.dates?.end,
    ...entity.sources.map((s) => s.quote).filter(Boolean),
    ...entity.aliases,
  ];
  return parts.filter(Boolean).join("\n");
}

/** Technologies attached to an entity by USES_TECHNOLOGY / DEMONSTRATES_SKILL. */
function technologiesFor(entity: Entity, relations: Relation[], byId: Map<string, Entity>): string[] {
  const names = new Set<string>();
  for (const r of relations) {
    if (r.fromId !== entity.id) continue;
    if (r.type !== "USES_TECHNOLOGY" && r.type !== "DEMONSTRATES_SKILL") continue;
    const target = byId.get(r.toId);
    if (target && (target.type === "technology" || target.subtype !== "soft")) {
      names.add(target.name);
    }
  }
  return [...names].slice(0, 10);
}

/** Words carrying no distinguishing meaning when comparing two bullets. */
const BULLET_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "at", "for", "with", "by", "from",
  "as", "into", "using", "used", "use", "that", "this", "it", "its", "was", "were", "is", "are",
  "be", "been", "which", "than", "then", "also", "our", "their", "my", "we", "i",
]);

/** Content words of a bullet, lowercased and stemmed just enough to compare. */
function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9+#.]+/)) {
    if (!raw || BULLET_STOPWORDS.has(raw)) continue;
    // "developed"/"develop"/"developing" must collide, or the commonest form of
    // restatement — the same sentence in a different tense — reads as two facts.
    const stem = raw.replace(/(ing|ed|es|s)$/, "");
    out.add(stem.length >= 3 ? stem : raw);
  }
  return out;
}

/**
 * How much two bullets say the same thing, 0–1.
 *
 * Overlap is measured against the *smaller* bullet rather than the union.
 * "Built an internal reporting service" and "Built an internal reporting
 * service in Python for the finance team" share everything the first one says;
 * scored against the union they look only half alike, and the shorter, strictly
 * redundant line survives onto the resume beside the fuller one.
 */
function bulletOverlap(a: string, b: string): number {
  const wa = contentWords(a);
  const wb = contentWords(b);
  if (!wa.size || !wb.size) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.min(wa.size, wb.size);
}

/**
 * Above this, two bullets are treated as the same fact stated twice.
 *
 * 0.7 rather than something stricter because the duplicates that actually reach
 * a resume are paraphrases, not copies: the same internship described in the
 * candidate's resume and again in the employer's completion letter. Both merge
 * onto one entity, and both used to be printed.
 */
const BULLET_DUPLICATE_THRESHOLD = 0.7;

/**
 * How much a bullet is worth keeping when two say the same thing.
 *
 * A concrete number is the single most valuable thing a resume line can carry,
 * so a line with one outranks a longer line without. Length breaks ties after
 * that, on the assumption that the fuller statement of a fact is the better one.
 */
function bulletValue(text: string): number {
  const hasNumber = /\d/.test(text) ? 1000 : 0;
  return hasNumber + Math.min(text.length, 300);
}

/**
 * Removes bullets that restate one already kept.
 *
 * The graph merges one role's highlights from every document that mentions it,
 * which is correct for the knowledge base and wrong for a resume: a reader sees
 * "Developed internal reporting tools using Python and PostgreSQL" followed by
 * "Designed and built an internal reporting service in Python" and concludes
 * the writer padded. Deduplication happens here, deterministically, rather than
 * being left to the polish prompt — the model is not reliably able to notice,
 * and a rule that only holds when the model cooperates is not a rule.
 */
export function dedupeBullets(lines: string[]): string[] {
  const kept: string[] = [];
  // Best-first, so the survivor of any duplicate pair is the stronger line
  // rather than whichever document happened to be ingested first.
  for (const line of [...lines].sort((a, b) => bulletValue(b) - bulletValue(a))) {
    if (kept.some((k) => bulletOverlap(k, line) >= BULLET_DUPLICATE_THRESHOLD)) continue;
    kept.push(line);
  }
  // Restored to the order the documents stated them in: highest-value first is
  // the right rule for choosing, and the wrong one for reading.
  return lines.filter((l) => kept.includes(l));
}

/**
 * Turns an entity's stated content into resume bullets.
 *
 * Highlights are the document's own bullet points and are used as-is. When
 * there are none, the project narrative fields are used in the order a reader
 * expects: what the problem was, what was built, what this person did, what
 * came of it.
 */
function bulletsFor(entity: Entity): ResumeBullet[] {
  const ids = docIds(entity);
  const a = entity.attributes;
  const lines: string[] = [];

  if (a.highlights?.length) {
    lines.push(...a.highlights);
  } else {
    if (a.problem) lines.push(a.problem);
    if (a.solution) lines.push(a.solution);
    if (a.contribution) lines.push(a.contribution);
    if (a.outcome) lines.push(a.outcome);
    if (!lines.length && a.description) lines.push(a.description);
  }

  const cleaned = lines.map((t) => t.trim()).filter((t) => t.length > 2);

  // Deduplicated before the cap, not after — otherwise five slots can be spent
  // on three facts and a genuinely distinct fourth never appears.
  return dedupeBullets(cleaned)
    .slice(0, LIMITS.bulletsPerEntry)
    .map((text) => ({ text, sourceDocIds: ids }));
}

function toEntry(entity: Entity, relations: Relation[], byId: Map<string, Entity>): ResumeEntry {
  const a = entity.attributes;
  return {
    entityId: entity.id,
    heading: a.title ?? entity.name,
    ...(a.organization || a.issuer || a.awardedBy
      ? { organization: a.organization ?? a.issuer ?? a.awardedBy }
      : {}),
    ...(a.location ? { location: a.location } : {}),
    ...(formatDateRange(entity) ? { dateLabel: formatDateRange(entity) } : {}),
    bullets: bulletsFor(entity),
    technologies: technologiesFor(entity, relations, byId),
    ...(a.url ? { url: a.url } : {}),
    sourceText: sourceTextFor(entity),
    sourceDocIds: docIds(entity),
    sortValue: entityRecency(entity),
  };
}

/**
 * Orders entries for the page: most recent first, then best-evidenced, then
 * most complete. The completeness tiebreak stops an entry with nothing but a
 * name from displacing one with dates, an employer and three bullet points.
 */
function rankEntries(entries: ResumeEntry[], entities: Map<string, Entity>): ResumeEntry[] {
  return [...entries].sort((a, b) => {
    if (b.sortValue !== a.sortValue) return b.sortValue - a.sortValue;
    const ea = entities.get(a.entityId);
    const eb = entities.get(b.entityId);
    const evidence = (eb ? evidenceCount(eb) : 0) - (ea ? evidenceCount(ea) : 0);
    if (evidence !== 0) return evidence;
    const completeness = (e: ResumeEntry) =>
      (e.dateLabel ? 2 : 0) + (e.organization ? 2 : 0) + e.bullets.length + (e.technologies.length ? 1 : 0);
    return completeness(b) - completeness(a);
  });
}

// ─── Contact ─────────────────────────────────────────────────────────────────

/** Picks the most useful links: GitHub and LinkedIn first, then a portfolio. */
function selectLinks(kp: KnowledgeProfile): { label: string; url: string }[] {
  const priority: Record<string, number> = { github: 0, linkedin: 1, portfolio: 2, credential: 4, other: 3 };
  const seen = new Set<string>();
  return kp.links
    .filter((l) => {
      const url = l.attributes.url ?? l.name;
      if (!url || seen.has(url)) return false;
      seen.add(url);
      return true;
    })
    .sort((a, b) => (priority[a.subtype ?? "other"] ?? 3) - (priority[b.subtype ?? "other"] ?? 3))
    .slice(0, 3)
    .map((l) => ({
      label:
        l.subtype === "github" ? "GitHub"
        : l.subtype === "linkedin" ? "LinkedIn"
        : l.subtype === "portfolio" ? "Portfolio"
        : l.attributes.description ?? "Link",
      url: l.attributes.url ?? l.name,
    }));
}

/**
 * The "Technical Skills" block.
 *
 * The knowledge model separates a `skill` ("Machine Learning") from a
 * `technology` ("PostgreSQL", "React", "Docker"), which is the right
 * distinction for a graph — but not for a resume, where a reader expects one
 * block listing both. Taking only `skill` entities produced a two-item Skills
 * section on a candidate whose documents named eight technologies, because
 * every concrete tool had been classified as a technology and dropped.
 *
 * Both sets are merged and re-ranked together, deduplicated on the canonical
 * key so "Python" from a resume and "Python Programming" from a certificate
 * count once rather than twice.
 */
function selectTechnicalSkills(kp: KnowledgeProfile): string[] {
  const seen = new Set<string>();
  return [...kp.technicalSkills, ...kp.technologies]
    .sort((a, b) => skillStrength(b, kp.relations) - skillStrength(a, kp.relations))
    .filter((e) => {
      const key = e.canonicalKey || e.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, LIMITS.technicalSkills)
    .map((e) => e.name);
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/**
 * Builds the resume's content from the knowledge profile. Sections with no
 * verified content come back empty and are omitted from the rendered document
 * rather than printed with a placeholder.
 */
export function buildResumeData(kp: KnowledgeProfile): ResumeData {
  const byId = new Map<string, Entity>();
  for (const list of [
    kp.technicalSkills, kp.softSkills, kp.technologies, kp.projects,
    kp.experience, kp.internships, kp.education, kp.certifications,
    kp.achievements, kp.organizations, kp.links,
  ]) {
    for (const e of list) byId.set(e.id, e);
  }

  const entries = (list: Entity[], limit: number) =>
    rankEntries(list.map((e) => toEntry(e, kp.relations, byId)), byId).slice(0, limit);

  const contact: ResumeContact = {
    name: kp.profile.name || "",
    ...(kp.profile.email ? { email: kp.profile.email } : {}),
    ...(kp.profile.phone ? { phone: kp.profile.phone } : {}),
    ...(kp.profile.location ? { location: kp.profile.location } : {}),
    ...(kp.profile.title ? { title: kp.profile.title } : {}),
    links: selectLinks(kp),
  };

  const data: ResumeData = {
    contact,
    technicalSkills: selectTechnicalSkills(kp),
    softSkills: kp.softSkills.slice(0, LIMITS.softSkills).map((s) => s.name),
    experience: entries(kp.experience, LIMITS.experience),
    internships: entries(kp.internships, LIMITS.internships),
    projects: entries(kp.projects, LIMITS.projects),
    education: entries(kp.education, LIMITS.education),
    certifications: entries(kp.certifications, LIMITS.certifications),
    achievements: entries(kp.achievements, LIMITS.achievements),
    isEmpty: false,
    sourceDocumentCount: kp.sourceDocumentCount,
  };

  data.isEmpty =
    !data.technicalSkills.length &&
    !data.softSkills.length &&
    !data.experience.length &&
    !data.internships.length &&
    !data.projects.length &&
    !data.education.length &&
    !data.certifications.length &&
    !data.achievements.length;

  return data;
}

/**
 * A compact, machine-checkable list of every fact on the resume. The AI polish
 * step receives this and nothing else, and its output is verified back against
 * it — so a metric or employer that is not in here cannot reach the page.
 */
export function factSheet(data: ResumeData): string {
  const lines: string[] = [];
  const section = (name: string, entries: ResumeEntry[]) => {
    if (!entries.length) return;
    lines.push(`## ${name}`);
    for (const e of entries) {
      lines.push(
        `- id: ${e.entityId}`,
        `  heading: ${e.heading}`,
        ...(e.organization ? [`  organization: ${e.organization}`] : []),
        ...(e.dateLabel ? [`  dates: ${e.dateLabel}`] : []),
        ...(e.technologies.length ? [`  technologies: ${e.technologies.join(", ")}`] : []),
        ...e.bullets.map((b) => `  fact: ${b.text}`),
      );
    }
  };

  lines.push(`## Contact`);
  lines.push(`  name: ${data.contact.name || "(not stated in any document)"}`);
  if (data.contact.email) lines.push(`  email: ${data.contact.email}`);
  if (data.contact.phone) lines.push(`  phone: ${data.contact.phone}`);
  if (data.contact.location) lines.push(`  location: ${data.contact.location}`);
  for (const l of data.contact.links) lines.push(`  link: ${l.label} ${l.url}`);

  if (data.technicalSkills.length) lines.push(`## Technical Skills\n  ${data.technicalSkills.join(", ")}`);
  if (data.softSkills.length) lines.push(`## Soft Skills\n  ${data.softSkills.join(", ")}`);

  section("Experience", data.experience);
  section("Internships", data.internships);
  section("Projects", data.projects);
  section("Education", data.education);
  section("Certifications", data.certifications);
  section("Achievements", data.achievements);

  lines.push(`\n(Derived from ${data.sourceDocumentCount} source document(s).)`);
  return lines.join("\n");
}

export { dateSortValue, skillStrength };
