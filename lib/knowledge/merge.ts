/**
 * Merging extracted knowledge into the user's existing graph.
 *
 * This is where a second document about the same subject stops being a second
 * copy and becomes additional evidence for what is already known. Three rules
 * govern it:
 *
 *   1. Entities are matched by canonical key, then alias, then fuzzy name.
 *   2. Provenance accumulates. A skill seen in three documents keeps three
 *      source records; nothing is ever overwritten to make room.
 *   3. Disagreements are recorded, not resolved destructively. When an older
 *      resume says the role was "Intern" and a newer certificate says
 *      "Software Engineering Intern", both values are kept with their sources
 *      and the higher-priority one is marked as the current answer.
 */
import { canonicalize, findMatch, isSoftSkill, normalizeDate, dateSortValue } from "./normalize";
import type {
  AttributeConflict,
  DateRange,
  Entity,
  EntityAttributes,
  EntitySubtype,
  EntityType,
  Provenance,
  Relation,
  RelationType,
  SourceType,
} from "./types";

// ─── Source priority ─────────────────────────────────────────────────────────

/**
 * How much a source type is trusted when two documents disagree.
 *
 * Uploaded documents rank highest because they are the primary artifacts — the
 * actual certificate, the actual offer letter. Connected-source imports rank
 * lower because they carry metadata *about* work rather than the work's own
 * record: a Drive filename is weaker evidence of a job title than the letter
 * inside it, and LinkedIn's `openid profile` scope returns only a display name.
 */
const SOURCE_PRIORITY: Record<SourceType, number> = {
  upload: 5,
  profile: 4,
  github: 3,
  drive: 2,
  onedrive: 2,
  // An imported page is public material the user pointed at rather than a
  // document they hold, so it loses to their own files but beats a bare name.
  url: 2,
  linkedin: 1,
};

/**
 * Combined priority for a single provenance record. Source type dominates,
 * then the extractor's confidence, then how recent the underlying document is —
 * so a recent, high-confidence certificate outranks an older resume even though
 * both are uploads.
 */
export function provenancePriority(p: Provenance, documentDate?: string): number {
  const recency = Math.min(dateSortValue(documentDate ?? p.extractedAt.slice(0, 10)), 21001231);
  return SOURCE_PRIORITY[p.sourceType] * 1_000_000 + p.confidence * 10_000 + recency / 10_000;
}

// ─── Attribute merging ───────────────────────────────────────────────────────

/** Attributes that accumulate rather than compete. */
const LIST_ATTRIBUTES = new Set(["highlights", "topics"]);

/** Attributes where a disagreement is worth surfacing to the user. */
const CONFLICT_TRACKED = new Set([
  "title",
  "organization",
  "issuer",
  "credentialId",
  "grade",
  "field",
  "location",
  "url",
  "awardedBy",
]);

function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") {
    return a.trim().toLowerCase() === b.trim().toLowerCase();
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Union of two string lists, case-insensitively deduplicated, order preserved. */
function unionList(existing: string[] = [], incoming: string[] = []): string[] {
  const seen = new Set(existing.map((s) => s.trim().toLowerCase()));
  const out = [...existing];
  for (const item of incoming) {
    const k = item.trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/**
 * Merges a date range. A range that gains a previously-unknown end date, or
 * narrows a bare year to a year-month, is an improvement rather than a
 * conflict — so more precise values win without being flagged.
 */
/**
 * Whether two engagements ran at the same time.
 *
 * A range with a start but no end is treated as a point in time rather than an
 * open interval — "2023" alone should not swallow every later role at the same
 * employer. An explicitly ongoing range genuinely is open-ended.
 */
function datesOverlap(a?: DateRange, b?: DateRange): boolean {
  if (!a?.start || !b?.start) return false;
  const span = (d: DateRange): [number, number] => [
    dateSortValue(d.start),
    d.current ? Number.MAX_SAFE_INTEGER : dateSortValue(d.end ?? d.start),
  ];
  const [aStart, aEnd] = span(a);
  const [bStart, bEnd] = span(b);
  return aStart <= bEnd && bStart <= aEnd;
}

function mergeDates(existing?: DateRange, incoming?: DateRange): DateRange | undefined {
  if (!incoming) return existing;
  if (!existing) return incoming;
  const morePrecise = (a?: string, b?: string) => {
    if (!a) return b;
    if (!b) return a;
    return b.length > a.length ? b : a;
  };
  return {
    start: morePrecise(existing.start, incoming.start),
    end: morePrecise(existing.end, incoming.end),
    current: incoming.current || existing.current,
    raw: existing.raw ?? incoming.raw,
  };
}

/**
 * The more specific of two job titles, or null when neither contains the other.
 *
 * Containment is the whole test. "Intern" inside "Software Engineering Intern"
 * means the two name one role at different levels of detail, so the detailed
 * one wins. "Analyst" against "Engineer" share nothing, so they are a real
 * disagreement and the normal priority rule decides — this must not silently
 * pick the longer of two genuinely different titles.
 */
function preferSpecificTitle(a: string, b: string): string | null {
  const norm = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  const na = norm(a);
  const nb = norm(b);
  if (na === nb) return null;
  if (na.includes(nb)) return a;
  if (nb.includes(na)) return b;
  return null;
}

interface MergeAttributesResult {
  attributes: EntityAttributes;
  conflicts: AttributeConflict[];
}

/**
 * Combines incoming attributes into an entity's existing ones.
 *
 * Empty existing values are simply filled. Genuine disagreements on tracked
 * attributes produce an {@link AttributeConflict} carrying both values and both
 * sources; the higher-priority value becomes the one the rest of the app reads,
 * but the loser is never discarded.
 */
export function mergeAttributes(
  existing: EntityAttributes,
  incoming: EntityAttributes,
  existingConflicts: AttributeConflict[],
  incomingProv: Provenance,
  existingProvs: Provenance[],
  incomingDocDate?: string,
): MergeAttributesResult {
  const attributes: EntityAttributes = { ...existing };
  const conflicts = [...existingConflicts];
  const now = new Date().toISOString();
  const incomingPriority = provenancePriority(incomingProv, incomingDocDate);
  // The best priority among the sources that produced the current values.
  const existingPriority = existingProvs.length
    ? Math.max(...existingProvs.map((p) => provenancePriority(p)))
    : -Infinity;

  for (const [key, value] of Object.entries(incoming) as [keyof EntityAttributes, unknown][]) {
    if (value === undefined || value === null || value === "") continue;

    if (key === "dates") {
      attributes.dates = mergeDates(attributes.dates, value as DateRange);
      continue;
    }

    if (LIST_ATTRIBUTES.has(key as string)) {
      (attributes as Record<string, unknown>)[key] = unionList(
        (attributes as Record<string, string[]>)[key],
        value as string[],
      );
      continue;
    }

    const current = (attributes as Record<string, unknown>)[key];
    if (current === undefined || current === null || current === "") {
      (attributes as Record<string, unknown>)[key] = value;
      continue;
    }
    if (sameValue(current, value)) continue;

    // Untracked free text (descriptions, problem/solution prose) is not a
    // factual conflict — keep whichever version says more.
    if (!CONFLICT_TRACKED.has(key as string)) {
      if (typeof value === "string" && typeof current === "string" && value.length > current.length) {
        (attributes as Record<string, unknown>)[key] = value;
      }
      continue;
    }

    // Equal-priority sources need a tiebreak, and "whichever was processed
    // first" is not one. For a job title it is decidable: when one title
    // contains the other, the longer is strictly more specific — an internship
    // letter saying "Software Engineering Intern" and a resume saying "Intern"
    // describe one role, and the specific wording is what belongs on a resume.
    // Restricted to `title` on purpose: for an organization the longer form is
    // usually worse ("Nexora Technologies Pvt Ltd" over "Nexora Technologies").
    const tiedOnPriority = incomingPriority === existingPriority;
    const moreSpecific =
      tiedOnPriority && key === "title"
        ? preferSpecificTitle(String(current), String(value))
        : null;

    const winner =
      moreSpecific ?? (incomingPriority > existingPriority ? String(value) : String(current));
    const reason =
      moreSpecific !== null
        ? `both sources are equally authoritative; kept the more specific title`
        : incomingPriority > existingPriority
          ? `"${incomingProv.docTitle}" is a higher-priority or more recent source`
          : `existing value comes from a higher-priority or more recent source`;

    (attributes as Record<string, unknown>)[key] = winner;

    const idx = conflicts.findIndex((c) => c.attribute === key);
    const entry = {
      value: String(value),
      provenance: incomingProv,
      priority: incomingPriority,
    };
    if (idx === -1) {
      conflicts.push({
        attribute: key as string,
        values: [
          {
            value: String(current),
            provenance: existingProvs[existingProvs.length - 1] ?? incomingProv,
            priority: existingPriority === -Infinity ? 0 : existingPriority,
          },
          entry,
        ],
        resolvedTo: winner,
        reason,
        detectedAt: now,
      });
    } else if (!conflicts[idx].values.some((v) => sameValue(v.value, entry.value))) {
      conflicts[idx].values.push(entry);
      conflicts[idx].resolvedTo = winner;
      conflicts[idx].reason = reason;
      conflicts[idx].detectedAt = now;
    }
  }

  return { attributes, conflicts };
}

// ─── Graph builder ───────────────────────────────────────────────────────────

export interface UpsertInput {
  type: EntityType;
  subtype?: EntitySubtype;
  /** Surface form exactly as the document wrote it. */
  name: string;
  attributes?: EntityAttributes;
  provenance: Provenance;
  /** Effective date of the source document, used for conflict priority. */
  documentDate?: string;
}

/**
 * Accumulates upserts against an in-memory copy of the user's graph, then hands
 * back only the records that actually changed.
 *
 * Working in memory matters: a single resume produces dozens of entities that
 * reference each other ("project X uses Python", "certificate Y validates
 * Python"), and each needs to resolve to the same entity id. Round-tripping to
 * the database per lookup would be both slow and racy.
 */
export class GraphBuilder {
  private entities = new Map<string, Entity>();
  private relations = new Map<string, Relation>();
  private touchedEntities = new Set<string>();
  private touchedRelations = new Set<string>();
  /** Conflicts detected during this run, for reporting back to the caller. */
  readonly detectedConflicts: { entityId: string; conflict: AttributeConflict }[] = [];

  constructor(existingEntities: Entity[] = [], existingRelations: Relation[] = []) {
    for (const e of existingEntities) this.entities.set(e.id, e);
    for (const r of existingRelations) this.relations.set(r.id, r);
  }

  private candidatesOfType(type: EntityType): Entity[] {
    const out: Entity[] = [];
    for (const e of this.entities.values()) if (e.type === type) out.push(e);
    return out;
  }

  /**
   * Matches an engagement by where and when, not by what it was called.
   *
   * An experience entity is named by its job title, so title-based matching
   * treated an internship letter saying "Software Engineering Intern" and a
   * resume saying "Intern" as two different jobs at the same company over the
   * same three months. The resume then listed the same internship twice, which
   * is exactly the kind of thing a reader notices.
   *
   * Employer plus overlapping dates is the real identity. Requiring the overlap
   * matters: someone promoted at the same company held two genuinely distinct
   * roles, and those must stay separate. When this matches, the differing title
   * flows into the normal attribute merge and is recorded as a conflict with
   * both sources kept — which is what the conflict machinery is for.
   */
  private matchExperience(input: UpsertInput): Entity | undefined {
    if (input.type !== "experience") return undefined;
    const org = input.attributes?.organization;
    const dates = input.attributes?.dates;
    if (!org || !dates?.start) return undefined;

    const orgKey = canonicalize("organization", org).key;
    if (!orgKey) return undefined;

    for (const candidate of this.candidatesOfType("experience")) {
      const candidateOrg = candidate.attributes.organization;
      if (!candidateOrg) continue;
      if (canonicalize("organization", candidateOrg).key !== orgKey) continue;
      if (datesOverlap(candidate.attributes.dates, dates)) return candidate;
    }
    return undefined;
  }

  /**
   * Creates or updates an entity and returns its id. Matching is delegated to
   * {@link findMatch}, so "Python Programming" resolves onto an existing
   * "Python" rather than creating a second entity.
   */
  upsert(input: UpsertInput): string {
    const name = input.name.trim();
    if (!name) return "";

    const { key, display } = canonicalize(input.type, name);
    if (!key) return "";

    const existing =
      this.matchExperience(input) ?? findMatch(this.candidatesOfType(input.type), key, display);
    const now = new Date().toISOString();

    if (!existing) {
      const id = `${input.type}_${key}`;
      const subtype =
        input.subtype ?? (input.type === "skill" ? (isSoftSkill(name) ? "soft" : "technical") : undefined);
      const entity: Entity = {
        id,
        type: input.type,
        ...(subtype ? { subtype } : {}),
        name: display,
        canonicalKey: key,
        aliases: name === display ? [name] : [name, display],
        attributes: input.attributes ?? {},
        sources: [input.provenance],
        confidence: input.provenance.confidence,
        firstSeenAt: now,
        updatedAt: now,
      };
      this.entities.set(id, entity);
      this.touchedEntities.add(id);
      return id;
    }

    const { attributes, conflicts } = mergeAttributes(
      existing.attributes,
      input.attributes ?? {},
      existing.conflicts ?? [],
      input.provenance,
      existing.sources,
      input.documentDate,
    );

    for (const c of conflicts) {
      const wasKnown = (existing.conflicts ?? []).some(
        (old) => old.attribute === c.attribute && old.values.length === c.values.length,
      );
      if (!wasKnown) this.detectedConflicts.push({ entityId: existing.id, conflict: c });
    }

    // One provenance record per (document, entity) pair — re-processing the
    // same document must not inflate the evidence count.
    const sources = existing.sources.some((s) => s.docId === input.provenance.docId)
      ? existing.sources.map((s) => (s.docId === input.provenance.docId ? input.provenance : s))
      : [...existing.sources, input.provenance];

    const updated: Entity = {
      ...existing,
      subtype: existing.subtype ?? input.subtype,
      aliases: unionList(existing.aliases, [name, display]),
      attributes,
      ...(conflicts.length ? { conflicts } : {}),
      sources,
      confidence: Math.max(...sources.map((s) => s.confidence)),
      updatedAt: now,
    };
    this.entities.set(existing.id, updated);
    this.touchedEntities.add(existing.id);
    return existing.id;
  }

  /** Creates or reinforces a typed edge. Repeated evidence raises its weight. */
  relate(
    fromId: string,
    toId: string,
    type: RelationType,
    provenance: Provenance,
  ): void {
    if (!fromId || !toId || fromId === toId) return;
    const from = this.entities.get(fromId);
    const to = this.entities.get(toId);
    if (!from || !to) return;

    const id = `${fromId}|${type}|${toId}`;
    const now = new Date().toISOString();
    const existing = this.relations.get(id);

    if (!existing) {
      this.relations.set(id, {
        id,
        fromId,
        fromType: from.type,
        toId,
        toType: to.type,
        type,
        sources: [provenance],
        weight: 1,
        createdAt: now,
        updatedAt: now,
      });
      this.touchedRelations.add(id);
      return;
    }

    const sources = existing.sources.some((s) => s.docId === provenance.docId)
      ? existing.sources.map((s) => (s.docId === provenance.docId ? provenance : s))
      : [...existing.sources, provenance];

    this.relations.set(id, {
      ...existing,
      sources,
      weight: new Set(sources.map((s) => s.docId)).size,
      updatedAt: now,
    });
    this.touchedRelations.add(id);
  }

  /** Entities created or modified during this run — the set that needs writing. */
  changedEntities(): Entity[] {
    return [...this.touchedEntities].map((id) => this.entities.get(id)!).filter(Boolean);
  }

  changedRelations(): Relation[] {
    return [...this.touchedRelations].map((id) => this.relations.get(id)!).filter(Boolean);
  }

  /** Full working set, including untouched records — used for reporting. */
  allEntities(): Entity[] {
    return [...this.entities.values()];
  }

  getEntity(id: string): Entity | undefined {
    return this.entities.get(id);
  }
}

// ─── Provenance construction ─────────────────────────────────────────────────

export function makeProvenance(args: {
  docId: string;
  docTitle: string;
  sourceType: SourceType;
  section?: string;
  page?: number;
  quote?: string;
  confidence: number;
}): Provenance {
  return {
    docId: args.docId,
    docTitle: args.docTitle,
    sourceType: args.sourceType,
    ...(args.section ? { section: args.section } : {}),
    ...(args.page ? { page: args.page } : {}),
    ...(args.quote ? { quote: args.quote.slice(0, 600) } : {}),
    extractedAt: new Date().toISOString(),
    confidence: Math.max(0, Math.min(100, Math.round(args.confidence))),
  };
}

/** Builds a {@link DateRange} from extracted start/end strings. */
export function toDateRange(
  start?: string,
  end?: string,
  current?: boolean,
): DateRange | undefined {
  const s = normalizeDate(start);
  const e = normalizeDate(end);
  const isCurrent = current || /^(present|current|ongoing)$/i.test(end ?? "");
  if (!s && !e && !isCurrent) return undefined;
  return {
    ...(s ? { start: s } : {}),
    ...(e ? { end: e } : {}),
    ...(isCurrent ? { current: true } : {}),
    ...(start || end ? { raw: [start, end].filter(Boolean).join(" – ") } : {}),
  };
}
