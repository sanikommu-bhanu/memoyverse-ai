/**
 * Portfolio content assembly.
 *
 * Selects what the portfolio shows and, where an AI provider is available,
 * writes the prose — under the same verification rule the resume uses: a
 * sentence that introduces a number or a name absent from the user's documents
 * is rejected and the document's own wording is used instead.
 *
 * A portfolio has no length limit the way a resume does, so this includes
 * everything verified rather than a ranked subset. What it will not do is
 * render a section with nothing in it: an "Experience" heading above empty
 * space tells a visitor the person has none, which is both unflattering and
 * usually untrue — they simply have not uploaded that document yet.
 */
import { z } from "zod";
import { generate, hasKey, parseJSON } from "../cohere";
import { verifyClaim } from "../resume/generate";
import { buildTimeline, type TimelineEntry } from "../knowledge/profile";
import { formatDateRange } from "../knowledge/normalize";
import type { Entity, KnowledgeProfile, Relation } from "../knowledge/types";

// ─── Shapes ──────────────────────────────────────────────────────────────────

export interface PortfolioLink {
  label: string;
  url: string;
  kind: string;
}

export interface PortfolioItem {
  id: string;
  title: string;
  subtitle?: string;
  dateLabel?: string;
  /** Prose description — AI-written and verified, or the source's own text. */
  description?: string;
  /** Narrative fields, shown when the source document supplied them. */
  problem?: string;
  solution?: string;
  contribution?: string;
  outcome?: string;
  highlights: string[];
  technologies: string[];
  url?: string;
  /** Documents evidencing this item. */
  sourceTitles: string[];
}

export interface PortfolioContent {
  name: string;
  headline?: string;
  /** One-line hero statement. */
  tagline?: string;
  about?: string;
  location?: string;
  email?: string;
  links: PortfolioLink[];
  technicalSkills: string[];
  softSkills: string[];
  technologies: string[];
  projects: PortfolioItem[];
  experience: PortfolioItem[];
  internships: PortfolioItem[];
  education: PortfolioItem[];
  certifications: PortfolioItem[];
  achievements: PortfolioItem[];
  timeline: TimelineEntry[];
  sourceDocumentCount: number;
  /** True when there is nothing verified to show. */
  isEmpty: boolean;
  /** Reported to the caller so the UI can be honest about what happened. */
  aiReport: { used: boolean; rejected: number; error?: string };
}

/** Sections the UI lets the user toggle, matching the labels already shown. */
export const PORTFOLIO_SECTIONS = [
  "About Me",
  "Projects",
  "Skills",
  "Certifications",
  "Experience",
  "Contact",
] as const;

export type PortfolioSection = (typeof PORTFOLIO_SECTIONS)[number];

// ─── Item construction ───────────────────────────────────────────────────────

function dateLabelOf(entity: Entity): string | undefined {
  // The same formatter the resume uses — the portfolio previously printed the
  // raw stored ISO value, so one engagement read "2024-06-03 – 2024-08-30"
  // here and "Jun 2024 – Aug 2024" on the resume.
  return formatDateRange(entity.attributes.dates);
}

function technologiesOf(entity: Entity, relations: Relation[], byId: Map<string, Entity>): string[] {
  const names = new Set<string>();
  for (const r of relations) {
    if (r.fromId !== entity.id) continue;
    if (r.type !== "USES_TECHNOLOGY" && r.type !== "DEMONSTRATES_SKILL") continue;
    const t = byId.get(r.toId);
    if (t && t.subtype !== "soft") names.add(t.name);
  }
  return [...names];
}

function toItem(entity: Entity, relations: Relation[], byId: Map<string, Entity>): PortfolioItem {
  const a = entity.attributes;
  return {
    id: entity.id,
    title: a.title ?? entity.name,
    ...(a.organization || a.issuer || a.awardedBy
      ? { subtitle: a.organization ?? a.issuer ?? a.awardedBy }
      : {}),
    ...(dateLabelOf(entity) ? { dateLabel: dateLabelOf(entity) } : {}),
    ...(a.description ? { description: a.description } : {}),
    ...(a.problem ? { problem: a.problem } : {}),
    ...(a.solution ? { solution: a.solution } : {}),
    ...(a.contribution ? { contribution: a.contribution } : {}),
    ...(a.outcome ? { outcome: a.outcome } : {}),
    highlights: a.highlights ?? [],
    technologies: technologiesOf(entity, relations, byId),
    ...(a.url ? { url: a.url } : {}),
    sourceTitles: [...new Set(entity.sources.map((s) => s.docTitle))],
  };
}

/** Everything the source documents say about an item, for fact verification. */
function itemSourceText(item: PortfolioItem, entity: Entity): string {
  return [
    item.title,
    item.subtitle,
    item.dateLabel,
    item.description,
    item.problem,
    item.solution,
    item.contribution,
    item.outcome,
    ...item.highlights,
    ...item.technologies,
    ...entity.sources.map((s) => s.quote).filter(Boolean),
    ...entity.aliases,
  ]
    .filter(Boolean)
    .join("\n");
}

// ─── AI writing ──────────────────────────────────────────────────────────────

const WriteSchema = z.object({
  tagline: z.string().trim().max(160).optional(),
  about: z.string().trim().max(1200).optional(),
  projects: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        description: z.string().trim().min(20).max(700),
      }),
    )
    .max(40)
    .default([]),
});

/**
 * Stock phrases that carry no information about this particular person.
 *
 * A portfolio's job is to say what someone actually did; a sentence that would
 * read identically on any developer's site has failed at that regardless of
 * whether it is technically true. These survive the fabrication check precisely
 * because they assert nothing checkable, so they need their own gate.
 */
const GENERIC_FILLER = new RegExp(
  [
    "cutting[- ]edge", "passionate", "dynamic professional", "wide range of",
    "various technologies", "real[- ]world problems", "tech enthusiast",
    "eager to learn", "team player", "think outside the box", "leverag(e|ing)",
    "state[- ]of[- ]the[- ]art", "seamless(ly)? integrat", "robust and scalable",
    "results[- ]driven", "value[- ]driven", "solutions?[- ]oriented",
  ].join("|"),
  "i",
);

/**
 * "… solutions" used as a stand-in for the actual work.
 *
 * Structural rather than a fixed phrase, because blocking "innovative
 * solutions" alone is whack-a-mole — the model answered "data-driven
 * solutions" on the very next run. What makes it empty is the noun standing in
 * for the work, whatever adjective precedes it.
 *
 * Deliberately case-sensitive on the preceding word: an employer genuinely
 * named "Acme Solutions" or "Infosys Solutions" is a fact and must survive.
 * Only a lowercase modifier marks the vague usage.
 */
const VAGUE_SOLUTIONS = /\b[a-z]+(?:[- ][a-z]+)?\s+solutions?\b/;

export function isGenericFiller(text: string): boolean {
  return GENERIC_FILLER.test(text) || VAGUE_SOLUTIONS.test(text);
}

const WRITE_RULES = `You are writing copy for a personal professional portfolio website.

ABSOLUTE RULES:
1. Use ONLY the facts provided. Never invent a company, product, technology, metric, percentage, duration, team size or result.
2. If a project has no stated outcome or numbers, describe what was built and why — do not imply impact that is not recorded.
3. Keep every proper noun exactly as written in the facts.
4. Write in third person or neutral voice. Banned phrases — these say nothing and make the page read as generated: "passionate", "results-driven", "journey", "cutting-edge", "leveraging", "innovative solutions", "solutions-oriented", "dynamic professional", "wide range of", "various technologies", "real-world problems", "tech enthusiast", "eager to learn".
4a. Prefer the concrete over the abstract. Name the actual domain and tools — "builds image-classification models in TensorFlow" — never a category like "develops innovative solutions". If you cannot be specific from the facts, be shorter.
5. Each project description is 2–3 sentences following: what problem it addresses, what was built and with what, and what the person contributed — only for the parts the facts actually cover.
6. The tagline is one clause, at most 12 words, naming what this person actually works on.
7. The about paragraph is 3–4 sentences grounded entirely in the listed experience, education and projects.`;

function buildWritePrompt(content: PortfolioContent, items: Map<string, string>): string {
  const factLines: string[] = [];
  factLines.push(`Name: ${content.name || "(not stated)"}`);
  if (content.headline) factLines.push(`Stated title: ${content.headline}`);
  if (content.location) factLines.push(`Location: ${content.location}`);
  if (content.technicalSkills.length)
    factLines.push(`Technical skills: ${content.technicalSkills.join(", ")}`);
  if (content.softSkills.length) factLines.push(`Soft skills: ${content.softSkills.join(", ")}`);

  const listFacts = (label: string, list: PortfolioItem[]) => {
    if (!list.length) return;
    factLines.push(`\n${label}:`);
    for (const i of list) {
      factLines.push(
        `- ${i.title}${i.subtitle ? ` (${i.subtitle})` : ""}${i.dateLabel ? ` [${i.dateLabel}]` : ""}`,
      );
      for (const h of i.highlights) factLines.push(`    ${h}`);
      for (const key of ["problem", "solution", "contribution", "outcome", "description"] as const) {
        if (i[key]) factLines.push(`    ${key}: ${i[key]}`);
      }
      if (i.technologies.length) factLines.push(`    technologies: ${i.technologies.join(", ")}`);
    }
  };

  listFacts("Experience", content.experience);
  listFacts("Internships", content.internships);
  listFacts("Education", content.education);
  listFacts("Certifications", content.certifications);
  listFacts("Achievements", content.achievements);

  const projectBlocks = [...items.entries()]
    .map(([id, text]) => `  id: ${id}\n    facts: ${text.replace(/\n/g, " | ").slice(0, 900)}`)
    .join("\n");

  return `${WRITE_RULES}

FACTS:
${factLines.join("\n")}

PROJECTS TO DESCRIBE:
${projectBlocks || "  (none)"}

Return ONLY this JSON:
{
  "tagline": "one clause, max 12 words",
  "about": "3-4 sentences grounded in the facts",
  "projects": [{ "id": "<exact id above>", "description": "2-3 sentences" }]
}`;
}

/**
 * Runs the AI writing pass and discards anything that fails verification.
 *
 * Every rejection falls back to text the user's own documents contain, so a
 * badly-behaved model degrades the portfolio's polish and never its accuracy.
 */
async function writeCopy(
  content: PortfolioContent,
  entityById: Map<string, Entity>,
): Promise<void> {
  if (!hasKey()) {
    content.aiReport = { used: false, rejected: 0, error: "No AI provider configured." };
    return;
  }

  const projectSources = new Map<string, string>();
  for (const p of content.projects) {
    const entity = entityById.get(p.id);
    if (entity) projectSources.set(p.id, itemSourceText(p, entity));
  }

  let parsed: z.infer<typeof WriteSchema>;
  try {
    const raw = await generate(buildWritePrompt(content, projectSources), 2200, {
      json: true,
      timeoutMs: 45_000,
    });
    const result = WriteSchema.safeParse(parseJSON<unknown>(raw, null));
    if (!result.success) {
      content.aiReport = { used: false, rejected: 0, error: "AI response failed validation." };
      return;
    }
    parsed = result.data;
  } catch (e: unknown) {
    content.aiReport = {
      used: false,
      rejected: 0,
      error: e instanceof Error ? e.message : String(e),
    };
    return;
  }

  const allSource = [
    content.name,
    content.headline,
    content.location,
    ...content.technicalSkills,
    ...content.softSkills,
    ...content.technologies,
    ...[...projectSources.values()],
    ...[...content.experience, ...content.internships, ...content.education,
        ...content.certifications, ...content.achievements].map((i) => {
      const e = entityById.get(i.id);
      return e ? itemSourceText(i, e) : "";
    }),
  ]
    .filter(Boolean)
    .join("\n");

  let rejected = 0;

  // The tagline and the about paragraph are the two places the model reaches
  // for filler, because they are the only free-form prose on the page. The
  // prompt forbids it; this enforces it. Rejecting is safe — both fields are
  // optional, and the renderer omits what is absent rather than showing a
  // placeholder, so an empty tagline beats "develops innovative solutions".
  if (parsed.tagline) {
    if (verifyClaim(parsed.tagline, allSource) || isGenericFiller(parsed.tagline)) rejected++;
    else content.tagline = parsed.tagline;
  }
  if (parsed.about) {
    if (verifyClaim(parsed.about, allSource) || isGenericFiller(parsed.about)) rejected++;
    else content.about = parsed.about;
  }
  for (const p of parsed.projects) {
    const source = projectSources.get(p.id);
    if (!source) continue;
    if (verifyClaim(p.description, source)) {
      rejected++;
      continue;
    }
    const item = content.projects.find((x) => x.id === p.id);
    if (item) item.description = p.description;
  }

  content.aiReport = { used: true, rejected };
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/**
 * A readable name for a link the extractor could not classify.
 *
 * "Link" is not a label, it is the absence of one — and a credential
 * verification URL sitting in a portfolio hero beside "GitHub" and "LinkedIn"
 * reading simply "Link" tells the reader nothing about where it goes. The host
 * name is a fact about the URL, so using it invents nothing.
 */
export function labelForUrl(raw: string): string {
  try {
    const host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname
      .replace(/^www\./i, "")
      .replace(/\.(com|org|net|io|ai|dev|co|edu)(\.[a-z]{2})?$/i, "");
    if (!host) return "Link";
    return host
      .split(".")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  } catch {
    return "Link";
  }
}

/**
 * Builds the portfolio's content from the knowledge profile.
 *
 * The `sections` argument mirrors the toggles already present in the portfolio
 * UI. A section the user switched off is omitted; a section they switched on
 * but have no data for is also omitted, because the toggle expresses intent,
 * not content.
 */
export async function buildPortfolioContent(
  kp: KnowledgeProfile,
  sections: readonly string[] = PORTFOLIO_SECTIONS,
): Promise<PortfolioContent> {
  const enabled = new Set(sections);
  const byId = new Map<string, Entity>();
  for (const list of [
    kp.technicalSkills, kp.softSkills, kp.technologies, kp.projects,
    kp.experience, kp.internships, kp.education, kp.certifications,
    kp.achievements, kp.organizations, kp.links,
  ]) {
    for (const e of list) byId.set(e.id, e);
  }

  const items = (list: Entity[]) => list.map((e) => toItem(e, kp.relations, byId));

  const links: PortfolioLink[] = kp.links.map((l) => ({
    label:
      l.subtype === "github" ? "GitHub"
      : l.subtype === "linkedin" ? "LinkedIn"
      : l.subtype === "portfolio" ? "Website"
      : l.attributes.description ?? labelForUrl(l.attributes.url ?? l.name),
    url: l.attributes.url ?? l.name,
    kind: l.subtype ?? "other",
  }));

  const showSkills = enabled.has("Skills");
  const showProjects = enabled.has("Projects");
  const showExperience = enabled.has("Experience");
  const showCerts = enabled.has("Certifications");
  const showContact = enabled.has("Contact");

  const content: PortfolioContent = {
    name: kp.profile.name || "",
    ...(kp.profile.title ? { headline: kp.profile.title } : {}),
    ...(kp.profile.location ? { location: kp.profile.location } : {}),
    ...(showContact && kp.profile.email ? { email: kp.profile.email } : {}),
    links: showContact ? links : links.filter((l) => l.kind === "github"),
    technicalSkills: showSkills ? kp.technicalSkills.map((s) => s.name) : [],
    softSkills: showSkills ? kp.softSkills.map((s) => s.name) : [],
    technologies: showSkills ? kp.technologies.map((t) => t.name) : [],
    projects: showProjects ? items(kp.projects) : [],
    experience: showExperience ? items(kp.experience) : [],
    internships: showExperience ? items(kp.internships) : [],
    education: items(kp.education),
    certifications: showCerts ? items(kp.certifications) : [],
    achievements: items(kp.achievements),
    timeline: buildTimeline(kp),
    sourceDocumentCount: kp.sourceDocumentCount,
    isEmpty: false,
    aiReport: { used: false, rejected: 0 },
  };

  content.isEmpty =
    !content.technicalSkills.length &&
    !content.projects.length &&
    !content.experience.length &&
    !content.internships.length &&
    !content.education.length &&
    !content.certifications.length &&
    !content.achievements.length;

  if (!content.isEmpty && enabled.has("About Me")) {
    await writeCopy(content, byId);
  }

  return content;
}
