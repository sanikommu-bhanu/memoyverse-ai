/**
 * The canonical knowledge model for MemoryVerse AI.
 *
 * Everything a user uploads or connects is decomposed into three persisted
 * shapes, all scoped to a single authenticated user:
 *
 *   Document  — the source artifact (a PDF, a GitHub repo, a Drive file)
 *   Entity    — a real-world thing mentioned inside one or more documents
 *               (a skill, a project, a company, a certification…)
 *   Relation  — a typed, directed edge between two entities
 *
 * Entities are deduplicated across documents: "Python", "Python Programming"
 * and "Python development" collapse into one canonical Skill entity that
 * carries three Provenance records, one per source document. Nothing is ever
 * stored without provenance, which is what makes the RAG layer able to answer
 * "where did I demonstrate TensorFlow?" with actual document citations rather
 * than a guess.
 */

// ─── Provenance ──────────────────────────────────────────────────────────────

/**
 * Where a single piece of knowledge came from. Every entity and every relation
 * carries at least one of these. `quote` is the verbatim source text that
 * justified the extraction — it is what a user sees when they ask the system
 * to prove a claim, and what the resume generator checks facts against.
 */
export interface Provenance {
  /** Document this was extracted from. */
  docId: string;
  /** Denormalized for display so the graph can render without N document reads. */
  docTitle: string;
  /** Which ingestion adapter produced the source document. */
  sourceType: SourceType;
  /** Logical section of the document, when the extractor could identify one. */
  section?: string;
  /** Page number for paginated formats (PDF), 1-indexed. */
  page?: number;
  /** Verbatim supporting text from the document. Never AI-written. */
  quote?: string;
  /** ISO timestamp of the extraction run that produced this record. */
  extractedAt: string;
  /** Extractor confidence for this specific fact, 0–100. */
  confidence: number;
}

export type SourceType =
  | "upload"
  | "github"
  | "drive"
  | "onedrive"
  | "linkedin"
  | "url"
  | "profile";

// ─── Entities ────────────────────────────────────────────────────────────────

export type EntityType =
  | "skill"
  | "technology"
  | "organization"
  | "project"
  | "experience"
  | "education"
  | "certification"
  | "achievement"
  | "event"
  | "role"
  | "link"
  | "person";

/** Narrows an entity within its type. Kept as a union per type for clarity. */
export type EntitySubtype =
  // skill
  | "technical"
  | "soft"
  // organization
  | "company"
  | "university"
  | "issuer"
  | "nonprofit"
  // experience
  | "work"
  | "internship"
  | "freelance"
  | "volunteer"
  // link
  | "github"
  | "linkedin"
  | "portfolio"
  | "credential"
  | "other";

/**
 * A date range as extracted. Both ends are optional because real documents are
 * frequently one-sided ("since 2023", "completed May 2024"). `raw` preserves
 * exactly what the document said so nothing is lost to normalization.
 */
export interface DateRange {
  /** ISO-8601 date or partial date: "2024", "2024-05", "2024-05-01". */
  start?: string;
  end?: string;
  /** True when the document says the engagement is ongoing. */
  current?: boolean;
  /** Verbatim date text from the source. */
  raw?: string;
}

/**
 * Attributes carried by an entity. Which keys are meaningful depends on
 * `type` — a certification uses `issuer`/`credentialId`, a project uses
 * `problem`/`solution`/`outcome`. Every key is optional: the extractor only
 * fills what the document actually contains, and absent means "not stated",
 * never "zero" or "unknown but assumed".
 */
export interface EntityAttributes {
  /** Free-text description sourced from the document. */
  description?: string;
  /** Project: the problem addressed. */
  problem?: string;
  /** Project: the approach taken. */
  solution?: string;
  /** Project: the measurable or qualitative result, only if stated. */
  outcome?: string;
  /** Project/experience: what this person specifically did. */
  contribution?: string;
  /** Experience/education/certification: the associated organization name. */
  organization?: string;
  /** Experience: job title. Education: degree. */
  title?: string;
  /** Education: field of study. */
  field?: string;
  /** Education: grade/GPA, verbatim. */
  grade?: string;
  /** Certification: issuing body. */
  issuer?: string;
  /** Certification: credential identifier. */
  credentialId?: string;
  /** Certification/link: URL. */
  url?: string;
  /** Achievement: awarding body or competition. */
  awardedBy?: string;
  /** When this happened. */
  dates?: DateRange;
  /** Location, verbatim. */
  location?: string;
  /** Bullet-point responsibilities/highlights, verbatim-derived. */
  highlights?: string[];
  /** GitHub-specific: primary language, stars, topics. */
  primaryLanguage?: string;
  stars?: number;
  topics?: string[];
}

/**
 * A conflict recorded when two documents disagree about the same attribute of
 * the same entity. Conflicts are never resolved by overwriting — both values
 * are kept with their provenance, and the merge layer marks which one is
 * currently preferred (see `resolvedTo`).
 */
export interface AttributeConflict {
  /** Which key of EntityAttributes disagrees. */
  attribute: string;
  values: {
    value: string;
    provenance: Provenance;
    /** Priority score used to pick the preferred value. Higher wins. */
    priority: number;
  }[];
  /** The value currently surfaced to the rest of the app. */
  resolvedTo: string;
  /** Why that value won ("more recent source", "higher-priority source type"). */
  reason: string;
  detectedAt: string;
}

export interface Entity {
  /** Deterministic id: `${type}_${canonicalKey}` — stable across ingestions. */
  id: string;
  type: EntityType;
  subtype?: EntitySubtype;
  /** Best display name chosen from the observed surface forms. */
  name: string;
  /**
   * Normalized dedup key. "Python", "python programming" and "Python (3.11)"
   * all reduce to "python", which is what makes them the same entity.
   */
  canonicalKey: string;
  /** Every distinct surface form seen, so original wording is never lost. */
  aliases: string[];
  attributes: EntityAttributes;
  /** One record per document that evidenced this entity. */
  sources: Provenance[];
  /** Unresolved disagreements between sources. Empty in the common case. */
  conflicts?: AttributeConflict[];
  /** Highest confidence across sources, 0–100. */
  confidence: number;
  firstSeenAt: string;
  updatedAt: string;
}

// ─── Relations ───────────────────────────────────────────────────────────────

export type RelationType =
  /** project → technology */
  | "USES_TECHNOLOGY"
  /** project|experience|certification → skill */
  | "DEMONSTRATES_SKILL"
  /** certification → organization */
  | "ISSUED_BY"
  /** certification → skill */
  | "VALIDATES_SKILL"
  /** experience → organization */
  | "WORKED_AT"
  /** education → organization */
  | "STUDIED_AT"
  /** experience → role */
  | "HAS_ROLE"
  /** project → organization|experience */
  | "PART_OF"
  /** achievement → organization|event */
  | "AWARDED_BY"
  /** any entity → link */
  | "HAS_LINK";

export interface Relation {
  /** Deterministic id: `${fromId}|${type}|${toId}`. */
  id: string;
  fromId: string;
  fromType: EntityType;
  toId: string;
  toType: EntityType;
  type: RelationType;
  /** One record per document that evidenced this edge. */
  sources: Provenance[];
  /** Number of distinct documents supporting the edge — used for ranking. */
  weight: number;
  createdAt: string;
  updatedAt: string;
}

// ─── Chunks ──────────────────────────────────────────────────────────────────

/**
 * A retrievable slice of a document, embedded independently so long documents
 * stay searchable past their first page. Stored in its own collection rather
 * than inline on the document: a 40-page PDF's vectors alone would otherwise
 * approach Firestore's 1 MB per-document ceiling.
 */
export interface KnowledgeChunk {
  id: string;
  docId: string;
  /** Position within the document, 0-indexed. */
  index: number;
  text: string;
  embedding: number[];
  embeddingSource: EmbeddingSource;
  embeddingDim: number;
  /** Section heading this chunk fell under, when detectable. */
  section?: string;
  /** Entity ids mentioned in this chunk — lets retrieval jump chunk → graph. */
  entityIds?: string[];
  createdAt: string;
}

export type EmbeddingSource = "cohere" | "local";

// ─── Document processing status ──────────────────────────────────────────────

/**
 * The real pipeline stages. A document is only ever marked `completed` after
 * every prior stage has actually succeeded — the UI reads this, so reporting
 * completion early would be lying to the user about their own data.
 */
export type ProcessingStage =
  | "uploaded"
  | "extracting"
  | "analyzing"
  | "structuring"
  | "embedding"
  | "indexing"
  | "completed"
  | "failed";

export const PROCESSING_STAGES: ProcessingStage[] = [
  "uploaded",
  "extracting",
  "analyzing",
  "structuring",
  "embedding",
  "indexing",
  "completed",
];

export interface StageRecord {
  stage: ProcessingStage;
  at: string;
  /** Wall-clock duration of the stage in ms, recorded on completion. */
  ms?: number;
  /** Failure reason when this stage is where processing stopped. */
  error?: string;
}

/**
 * Which parts of processing succeeded. Recorded separately from `stage` so a
 * partial failure is recoverable: a document whose AI analysis failed but whose
 * text extracted fine keeps its text and can be retried without re-uploading.
 */
export interface ProcessingFlags {
  textExtracted: boolean;
  structured: boolean;
  embedded: boolean;
  indexed: boolean;
}

// ─── Documents ───────────────────────────────────────────────────────────────

/**
 * Coarse document class. This is deliberately *not* the unit of knowledge —
 * a resume classified as "resume" still yields skill, project, education and
 * experience entities. The class only guides which extraction schema is used.
 */
export type DocumentKind =
  | "resume"
  | "certificate"
  | "internship_letter"
  | "project_report"
  | "transcript"
  | "recommendation_letter"
  | "offer_letter"
  | "repository"
  | "profile"
  | "other";

export interface KnowledgeDocument {
  id: string;
  /** Human-readable title, AI-derived or from the filename. */
  title: string;
  kind: DocumentKind;
  fileName: string;
  mime: string;
  /** Full extracted text, capped. The chunks carry the retrievable copy. */
  rawText: string;
  /** Character count of the text before capping — real size, for diagnostics. */
  rawTextLength: number;
  /** Two-sentence AI summary of what this document represents. */
  summary: string;
  sourceType: SourceType;
  /** Original URL for connected sources (repo URL, Drive web link). */
  sourceUrl?: string;
  /** Signed download URL when the file itself was stored. */
  fileUrl?: string;
  /** SHA-256 of the source bytes — duplicate detection. */
  contentHash?: string;

  // Processing state
  stage: ProcessingStage;
  /** Human-readable description of the current stage, shown in the UI. */
  stageMessage?: string;
  stageHistory: StageRecord[];
  flags: ProcessingFlags;
  /** Terminal error message when `stage === "failed"`. */
  error?: string;
  /** How many times processing has been attempted. */
  attempts: number;

  // ─── Background processing ────────────────────────────────────────────────
  // A document that is not yet completed or failed *is* the job record. There
  // is no separate queue collection, so the queue can never disagree with the
  // document about what still needs doing.

  /** Set when the document is waiting for a worker rather than being processed. */
  queuedAt?: string;
  /**
   * Exclusive claim on this document, as an ISO timestamp. A worker may only
   * process a document whose lease is absent or expired, which is what stops
   * two concurrent invocations analyzing the same file twice. An expired lease
   * means the worker died mid-flight, so the document becomes claimable again.
   */
  leaseUntil?: string;
  /** Identifies the holder of the current lease, for diagnostics. */
  leaseOwner?: string;
  /** Earliest time a retry may be claimed, for exponential backoff. */
  nextAttemptAt?: string;

  // Derived counts, so list views don't need to read entities
  entityCount: number;
  chunkCount: number;
  /** Ids of entities extracted from this document. */
  entityIds: string[];

  /** Primary year for timeline placement, derived from extracted dates. */
  year: string;
  /** Overall extraction confidence, 0–100. */
  confidence: number;

  /**
   * What the deterministic reader found, available the moment text extraction
   * finishes and before the model has been called.
   *
   * This exists so the upload stops being a wait. Text extraction takes well
   * under a second on a normal document, and everything here is a regex or a
   * vocabulary match over the text already in hand — so a user can see the real
   * skills and organizations in their file almost immediately, instead of a
   * progress ring standing in for them.
   *
   * It is deliberately *not* written to the knowledge graph. The graph is the
   * verified record that the resume and portfolio are built from, and the
   * heuristic reader trades precision for speed — it matches a vocabulary and a
   * capitalisation pattern, so it finds things the model would correctly reject.
   * Writing those in and retracting them later would mean the graph is briefly
   * wrong, and anything generated in that window would be wrong with it.
   * Keeping the preview on the document instead means the fast path can never
   * degrade the slow one.
   */
  preview?: DocumentPreview;

  uploadedAt: string;
  processedAt?: string;
}

/** The instant, pre-AI reading of a document. See {@link KnowledgeDocument.preview}. */
export interface DocumentPreview {
  /** Vocabulary terms matched in the text. */
  skills: string[];
  /** Organization-shaped names found by pattern. */
  organizations: string[];
  /** URLs present in the document. */
  links: string[];
  /** Latest four-digit year in the text, when there is one. */
  year?: string;
  /** Characters of text read. Lets the UI say how much was actually found. */
  textLength: number;
  /** When this preview was produced. */
  at: string;
}

// ─── Derived profile ─────────────────────────────────────────────────────────

/**
 * The user-stated profile. Distinct from extracted knowledge: these are fields
 * the user typed or that an OAuth provider returned, not things inferred from
 * documents. The resume generator prefers these for contact details.
 */
export interface UserProfile {
  name: string;
  email: string;
  title: string;
  location: string;
  bio: string;
  phone?: string;
  avatar?: string;
  fcmToken?: string;
}

/**
 * The assembled view of everything known about a user, built by reading the
 * entity and relation collections. This is what the resume, portfolio, chat
 * and insights features all consume — there is exactly one builder for it, so
 * no feature can drift onto its own private copy of the user's data.
 */
export interface KnowledgeProfile {
  profile: UserProfile;
  technicalSkills: Entity[];
  softSkills: Entity[];
  technologies: Entity[];
  projects: Entity[];
  experience: Entity[];
  internships: Entity[];
  education: Entity[];
  certifications: Entity[];
  achievements: Entity[];
  organizations: Entity[];
  links: Entity[];
  documents: KnowledgeDocument[];
  relations: Relation[];
  /** Total distinct documents that contributed any knowledge. */
  sourceDocumentCount: number;
  generatedAt: string;
}
