/**
 * Assembles the user's complete knowledge profile from the entity graph.
 *
 * This is the single reader that the resume builder, the portfolio generator,
 * the chat, the timeline, the graph and the insights page all go through. That
 * is the point: when each feature assembled its own view of the user's data
 * they disagreed with each other, and a skill that appeared on the insights
 * page could be missing from the resume. One builder, one answer.
 */
import { dateSortValue, formatDateRange } from "./normalize";
import { listDocuments, listEntities, listRelations, getUserProfile } from "./store";
import type {
  Entity,
  EntityType,
  KnowledgeDocument,
  KnowledgeProfile,
  Relation,
  UserProfile,
} from "./types";

const EMPTY_PROFILE: UserProfile = {
  name: "",
  email: "",
  title: "",
  location: "",
  bio: "",
};

/** Number of distinct documents that evidence an entity. */
export function evidenceCount(entity: Entity): number {
  return new Set(entity.sources.map((s) => s.docId)).size;
}

/**
 * Ranking score for a skill or technology.
 *
 * Corroboration dominates: a skill named in three separate documents is a
 * stronger claim than one named once, however confidently. Relation degree
 * (how many projects and certifications point at it) is the secondary signal,
 * and extractor confidence only breaks ties.
 */
export function skillStrength(entity: Entity, relations: Relation[]): number {
  const evidence = evidenceCount(entity);
  const degree = relations.filter((r) => r.toId === entity.id || r.fromId === entity.id).length;
  return evidence * 100 + degree * 10 + entity.confidence / 100;
}

/** Most recent date associated with an entity, for reverse-chronological order. */
export function entityRecency(entity: Entity): number {
  const d = entity.attributes.dates;
  if (d?.current) return Number.MAX_SAFE_INTEGER;
  return Math.max(dateSortValue(d?.end), dateSortValue(d?.start));
}

function byRecencyThenEvidence(a: Entity, b: Entity): number {
  const recency = entityRecency(b) - entityRecency(a);
  if (recency !== 0) return recency;
  return evidenceCount(b) - evidenceCount(a);
}

function ofType(entities: Entity[], type: EntityType): Entity[] {
  return entities.filter((e) => e.type === type);
}

/**
 * Builds the full profile. Reads the three collections once and derives
 * everything in memory — callers that need several sections (the resume needs
 * nearly all of them) pay for one round trip, not one per section.
 */
export async function buildKnowledgeProfile(uid: string): Promise<KnowledgeProfile> {
  const [profile, entities, relations, documents] = await Promise.all([
    getUserProfile(uid),
    listEntities(uid),
    listRelations(uid),
    listDocuments(uid),
  ]);

  const skills = ofType(entities, "skill");
  const experiences = ofType(entities, "experience");

  const rankSkills = (list: Entity[]) =>
    [...list].sort((a, b) => skillStrength(b, relations) - skillStrength(a, relations));

  // Documents that contributed at least one entity. A document that failed
  // before structuring is stored and listed, but it has not contributed
  // knowledge and must not be counted as if it had.
  const contributing = new Set<string>();
  for (const e of entities) for (const s of e.sources) contributing.add(s.docId);

  return {
    profile: profile ?? EMPTY_PROFILE,
    technicalSkills: rankSkills(skills.filter((s) => s.subtype !== "soft")),
    softSkills: rankSkills(skills.filter((s) => s.subtype === "soft")),
    technologies: rankSkills(ofType(entities, "technology")),
    projects: ofType(entities, "project").sort(byRecencyThenEvidence),
    experience: experiences.filter((e) => e.subtype !== "internship").sort(byRecencyThenEvidence),
    internships: experiences.filter((e) => e.subtype === "internship").sort(byRecencyThenEvidence),
    education: ofType(entities, "education").sort(byRecencyThenEvidence),
    certifications: ofType(entities, "certification").sort(byRecencyThenEvidence),
    achievements: ofType(entities, "achievement").sort(byRecencyThenEvidence),
    organizations: ofType(entities, "organization").sort(
      (a, b) => evidenceCount(b) - evidenceCount(a),
    ),
    links: ofType(entities, "link"),
    documents,
    relations,
    sourceDocumentCount: contributing.size,
    generatedAt: new Date().toISOString(),
  };
}

// ─── Derived views ───────────────────────────────────────────────────────────

export interface TimelineEntry {
  id: string;
  /** Which entity produced this entry. */
  entityId: string;
  type: EntityType;
  subtype?: string;
  title: string;
  subtitle?: string;
  /** Display date range, verbatim where the document gave one. */
  dateLabel: string;
  year: string;
  sortValue: number;
  /** Documents evidencing this entry, for the "where did this come from" view. */
  sources: { docId: string; docTitle: string }[];
}

/**
 * Human-readable date range for display, plus the raw year the timeline groups
 * and sorts by.
 *
 * The label goes through the shared formatter so a milestone reads the same
 * here as it does on the resume and the portfolio; the year is taken from the
 * stored ISO value, because grouping must not depend on how a date is spelled.
 */
function dateLabel(entity: Entity): { label: string; year: string; sort: number } {
  const d = entity.attributes.dates;
  const sort = entityRecency(entity);
  const end = d?.current ? "Present" : d?.end;
  const year = (end && end !== "Present" ? end : d?.start)?.slice(0, 4) ?? "";
  return { label: formatDateRange(d) ?? "", year, sort };
}

/**
 * Every entity the Journey is responsible for showing, dated or not.
 *
 * Kept in one place because the two lists must be built from the same source
 * set — the bug this replaced came from deriving "what is missing" separately
 * from "what is shown", and the two answers disagreed.
 */
const JOURNEY_SOURCE = (kp: KnowledgeProfile): Entity[] => [
  ...kp.experience,
  ...kp.internships,
  ...kp.education,
  ...kp.certifications,
  ...kp.projects,
  ...kp.achievements,
];

/** Converts one entity into its display row. */
function toEntry(e: Entity, label: string, year: string, sort: number): TimelineEntry {
  return {
    id: e.id,
    entityId: e.id,
    type: e.type,
    ...(e.subtype ? { subtype: e.subtype } : {}),
    title: e.attributes.title ?? e.name,
    ...(e.attributes.organization || e.attributes.issuer || e.attributes.awardedBy
      ? { subtitle: e.attributes.organization ?? e.attributes.issuer ?? e.attributes.awardedBy }
      : {}),
    dateLabel: label,
    year,
    sortValue: sort,
    sources: [...new Map(e.sources.map((s) => [s.docId, { docId: s.docId, docTitle: s.docTitle }])).values()],
  };
}

/**
 * Splits everything the Journey should show into what can be placed on a
 * timeline and what cannot.
 *
 * Both halves are real knowledge. An undated certificate is not a lesser fact
 * than a dated one — it is the same fact with one field missing — so it is
 * returned for display rather than dropped, and no date is invented for it.
 *
 * This exists because the page previously worked out its "not on the timeline"
 * list from *documents* whose id was absent from the timeline. A resume that
 * yielded even one dated entity counted as placed, so every undated project
 * and certificate extracted from that same resume appeared nowhere at all —
 * and resumes routinely list projects without dates. Splitting at the entity
 * level is what makes it impossible for an extracted fact to go missing.
 */
export function buildJourney(kp: KnowledgeProfile): {
  dated: TimelineEntry[];
  undated: TimelineEntry[];
} {
  const dated: TimelineEntry[] = [];
  const undated: TimelineEntry[] = [];

  for (const e of JOURNEY_SOURCE(kp)) {
    const { label, year, sort } = dateLabel(e);
    if (label) dated.push(toEntry(e, label, year, sort));
    else undated.push(toEntry(e, "", "", sort));
  }

  dated.sort((a, b) => b.sortValue - a.sortValue);
  // No date means no chronology, so order by evidence strength instead: the
  // thing the most documents attest to is the thing worth reading first.
  undated.sort((a, b) => b.sortValue - a.sortValue || a.title.localeCompare(b.title));
  return { dated, undated };
}

/**
 * The dated half of {@link buildJourney}, for callers that can only place
 * things chronologically (the portfolio's journey strip).
 */
export function buildTimeline(kp: KnowledgeProfile): TimelineEntry[] {
  return buildJourney(kp).dated;
}

export interface GraphNode {
  id: string;
  label: string;
  type: EntityType;
  subtype?: string;
  /** Evidence count — the UI sizes nodes by this. */
  weight: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  type: string;
  weight: number;
}

/**
 * Projects the graph for visualization, capped to the strongest nodes.
 *
 * The cap is on entities, not edges: a graph of every skill in a long CV is
 * unreadable at phone width. Edges whose endpoints both survived the cap are
 * kept, so the rendered graph is a true subgraph rather than an approximation.
 */
export function buildGraphView(
  kp: KnowledgeProfile,
  maxNodes = 60,
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const ranked: Entity[] = [
    ...kp.technicalSkills,
    ...kp.softSkills,
    ...kp.technologies,
    ...kp.projects,
    ...kp.experience,
    ...kp.internships,
    ...kp.certifications,
    ...kp.education,
    ...kp.organizations,
    ...kp.achievements,
  ];

  const scored = ranked
    .map((e) => ({ e, score: skillStrength(e, kp.relations) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, maxNodes);

  const kept = new Set(scored.map((s) => s.e.id));
  const nodes: GraphNode[] = scored.map(({ e }) => ({
    id: e.id,
    label: e.name,
    type: e.type,
    ...(e.subtype ? { subtype: e.subtype } : {}),
    weight: evidenceCount(e),
  }));

  const edges: GraphEdge[] = kp.relations
    .filter((r) => kept.has(r.fromId) && kept.has(r.toId))
    .map((r) => ({ from: r.fromId, to: r.toId, type: r.type, weight: r.weight }));

  return { nodes, edges };
}

/** Documents grouped by processing outcome, for the upload/status views. */
export function documentStats(documents: KnowledgeDocument[]) {
  return {
    total: documents.length,
    completed: documents.filter((d) => d.stage === "completed").length,
    failed: documents.filter((d) => d.stage === "failed").length,
    processing: documents.filter(
      (d) => d.stage !== "completed" && d.stage !== "failed",
    ).length,
  };
}
