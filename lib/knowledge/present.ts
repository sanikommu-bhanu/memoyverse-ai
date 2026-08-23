/**
 * Client-facing shapes.
 *
 * Two jobs: strip what the browser must not receive, and present the knowledge
 * model in the vocabulary the existing pages already speak.
 *
 * The second job is why `cat` and `entities` exist here. The app's timeline,
 * home and document pages were written against a flat document record with a
 * category string and a bag of skill names. Rather than rewrite every view at
 * once, those fields are *derived* from the graph on each response: `cat` maps
 * from the document's kind, and `entities` is assembled from the entities that
 * document actually evidenced. They are real, current values computed from the
 * source of truth — not a second copy of the data that can drift away from it.
 */
import type { DocumentPreview, Entity, KnowledgeDocument } from "./types";

/** Category vocabulary the existing UI filters and icons are keyed on. */
export type LegacyCategory =
  | "Certifications"
  | "Projects"
  | "Internships"
  | "Skills"
  | "Academics"
  | "Achievements"
  | "Resume"
  | "Other";

const KIND_TO_CATEGORY: Record<KnowledgeDocument["kind"], LegacyCategory> = {
  resume: "Resume",
  certificate: "Certifications",
  internship_letter: "Internships",
  offer_letter: "Internships",
  project_report: "Projects",
  repository: "Projects",
  transcript: "Academics",
  recommendation_letter: "Other",
  profile: "Resume",
  other: "Other",
};

/**
 * Picks the display category.
 *
 * The document's own kind wins when the extractor was confident about it. When
 * it fell back to "other", the entities the document produced are a better
 * signal than the filename — a document classified as "other" that yielded
 * three certifications belongs under Certifications.
 */
export function categoryOf(doc: KnowledgeDocument, entities: Entity[]): LegacyCategory {
  const mapped = KIND_TO_CATEGORY[doc.kind] ?? "Other";
  if (mapped !== "Other") return mapped;

  const counts: Record<LegacyCategory, number> = {
    Certifications: entities.filter((e) => e.type === "certification").length,
    Projects: entities.filter((e) => e.type === "project").length,
    Internships: entities.filter((e) => e.type === "experience" && e.subtype === "internship").length,
    Academics: entities.filter((e) => e.type === "education").length,
    Achievements: entities.filter((e) => e.type === "achievement").length,
    Skills: 0,
    Resume: 0,
    Other: 0,
  };

  const best = (Object.entries(counts) as [LegacyCategory, number][])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])[0];

  if (best) return best[0];
  // Nothing but skills came out of it — that is what the document contributed.
  return entities.some((e) => e.type === "skill" || e.type === "technology") ? "Skills" : "Other";
}

export interface ClientEntities {
  skills: string[];
  orgs: string[];
  tech: string[];
  dates: string[];
}

/** The entity names a single document contributed, grouped for display. */
export function entitiesForDocument(entities: Entity[]): ClientEntities {
  const dates = new Set<string>();
  for (const e of entities) {
    const d = e.attributes.dates;
    for (const value of [d?.start, d?.end]) {
      if (value) dates.add(value.slice(0, 4));
    }
  }

  return {
    skills: entities.filter((e) => e.type === "skill").map((e) => e.name),
    orgs: entities.filter((e) => e.type === "organization").map((e) => e.name),
    tech: entities.filter((e) => e.type === "technology").map((e) => e.name),
    dates: [...dates].sort(),
  };
}

export interface ClientDocument {
  id: string;
  title: string;
  kind: KnowledgeDocument["kind"];
  /** Derived display category — see the note at the top of this file. */
  cat: LegacyCategory;
  fileName: string;
  mime: string;
  summary: string;
  year: string;
  confidence: number;
  sourceType: string;
  sourceUrl?: string;
  fileUrl?: string;
  uploadedAt: string;
  processedAt?: string;
  stage: KnowledgeDocument["stage"];
  stageMessage?: string;
  error?: string;
  attempts: number;
  /** Whether a retry is possible without re-uploading the original file. */
  canReprocess: boolean;
  entityCount: number;
  chunkCount: number;
  entities: ClientEntities;
  /**
   * What the deterministic reader found before analysis ran.
   *
   * Sent while the document is still processing, which is the only time it is
   * interesting: once entities exist they are strictly better, and the views
   * prefer them. It is what lets the upload screen show real contents instead
   * of a spinner. See {@link KnowledgeDocument.preview}.
   */
  preview?: DocumentPreview;
  /** Extracted text, capped — the document detail view shows an excerpt. */
  rawText?: string;
}

/**
 * Converts a stored document for the browser.
 *
 * Embeddings never cross this boundary. They are pure retrieval machinery — up
 * to 24 chunks of 1024 floats per document — and no view renders them, so
 * including them would multiply the size of every list response for no benefit.
 * They live in their own collection and are read only by the search path.
 */
export function toClientDocument(
  doc: KnowledgeDocument,
  entities: Entity[] = [],
  opts: { includeText?: boolean } = {},
): ClientDocument {
  return {
    id: doc.id,
    title: doc.title,
    kind: doc.kind,
    cat: categoryOf(doc, entities),
    fileName: doc.fileName,
    mime: doc.mime,
    summary: doc.summary,
    year: doc.year,
    confidence: doc.confidence,
    sourceType: doc.sourceType,
    ...(doc.sourceUrl ? { sourceUrl: doc.sourceUrl } : {}),
    ...(doc.fileUrl ? { fileUrl: doc.fileUrl } : {}),
    uploadedAt: doc.uploadedAt,
    ...(doc.processedAt ? { processedAt: doc.processedAt } : {}),
    stage: doc.stage,
    ...(doc.stageMessage ? { stageMessage: doc.stageMessage } : {}),
    ...(doc.error ? { error: doc.error } : {}),
    attempts: doc.attempts ?? 0,
    canReprocess: Boolean(doc.flags?.textExtracted && doc.rawText),
    entityCount: doc.entityCount ?? 0,
    chunkCount: doc.chunkCount ?? 0,
    entities: entitiesForDocument(entities),
    // Dropped once the real thing exists, so a completed document never ships
    // both and no view has to decide which of the two to believe.
    ...(doc.preview && doc.stage !== "completed" ? { preview: doc.preview } : {}),
    ...(opts.includeText ? { rawText: doc.rawText?.slice(0, 12000) } : {}),
  };
}

/** Groups entities by the documents that evidenced them. */
export function indexEntitiesByDocument(entities: Entity[]): Map<string, Entity[]> {
  const index = new Map<string, Entity[]>();
  for (const entity of entities) {
    for (const docId of new Set(entity.sources.map((s) => s.docId))) {
      const list = index.get(docId);
      if (list) list.push(entity);
      else index.set(docId, [entity]);
    }
  }
  return index;
}

/** A single entity, shaped for the graph and detail views. */
export interface ClientEntity {
  id: string;
  type: string;
  subtype?: string;
  name: string;
  attributes: Entity["attributes"];
  evidence: { docId: string; docTitle: string; quote?: string; section?: string; confidence: number }[];
  conflicts?: Entity["conflicts"];
  confidence: number;
}

export function toClientEntity(entity: Entity): ClientEntity {
  return {
    id: entity.id,
    type: entity.type,
    ...(entity.subtype ? { subtype: entity.subtype } : {}),
    name: entity.name,
    attributes: entity.attributes,
    evidence: entity.sources.map((s) => ({
      docId: s.docId,
      docTitle: s.docTitle,
      ...(s.quote ? { quote: s.quote } : {}),
      ...(s.section ? { section: s.section } : {}),
      confidence: s.confidence,
    })),
    ...(entity.conflicts?.length ? { conflicts: entity.conflicts } : {}),
    confidence: entity.confidence,
  };
}
