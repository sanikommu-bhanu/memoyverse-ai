/**
 * The unified ingestion pipeline.
 *
 * Every source — an uploaded PDF, a GitHub repository, a Drive file, a OneDrive
 * file — enters here and goes through the same stages:
 *
 *   uploaded → extracting → analyzing → structuring → embedding → indexing → completed
 *
 * There is deliberately only one implementation. When the GitHub importer and
 * the upload route each had their own copy of "analyze and save", they drifted:
 * one produced chunks and the other did not, so repositories were invisible to
 * search. A single pipeline makes that class of bug impossible.
 *
 * Two properties matter most:
 *
 *   Honesty — the document's `stage` is written *before* each stage runs and
 *   only advances once the stage actually succeeded. Nothing is ever marked
 *   completed early, because the UI shows this field to the user.
 *
 *   Recoverability — a failure at any stage keeps everything earned so far. A
 *   document whose embedding failed keeps its text and its extracted entities,
 *   and {@link reprocessDocument} resumes from the first incomplete stage
 *   rather than starting over.
 */
import { embedBatch } from "../cohere";
import { chunkDocument } from "./chunking";
import { deriveYear, extractKnowledge, heuristicExtract } from "./extract";
import { applyExtraction } from "./apply";
import { GraphBuilder } from "./merge";
import { withLock } from "./lock";
import { dateSortValue, looseKey } from "./normalize";
import {
  deleteChunksForDocument,
  getDocument,
  getUserProfile,
  listEntities,
  listRelations,
  patchDocument,
  putChunks,
  putDocument,
  putEntities,
  putRelations,
  setUserProfile,
} from "./store";
import type {
  KnowledgeChunk,
  KnowledgeDocument,
  ProcessingFlags,
  ProcessingStage,
  SourceType,
  StageRecord,
  DocumentPreview,
} from "./types";

// ─── Events ──────────────────────────────────────────────────────────────────

/** User-facing description of each stage. Shown verbatim in the upload UI. */
export const STAGE_MESSAGES: Record<ProcessingStage, string> = {
  uploaded: "Uploaded",
  extracting: "Extracting text",
  analyzing: "Analyzing with AI",
  structuring: "Structuring entities",
  embedding: "Generating embeddings",
  indexing: "Indexing for search",
  completed: "Completed",
  failed: "Failed",
};

export type PipelineEvent =
  | { type: "stage"; docId: string; stage: ProcessingStage; message: string; progress: number }
  | { type: "preview"; docId: string; preview: DocumentPreview }
  | { type: "done"; docId: string; doc: KnowledgeDocument; stats: IngestStats }
  | { type: "error"; docId: string; stage: ProcessingStage; error: string };

export type EventSink = (event: PipelineEvent) => void | Promise<void>;

export interface IngestStats {
  entityCount: number;
  relationCount: number;
  chunkCount: number;
  /** "ai" when the model produced the extraction, "heuristic" when it did not. */
  extractionMethod: "ai" | "heuristic";
  /** Items dropped because their evidence quote was not found in the document. */
  droppedUngrounded: Record<string, number>;
  conflicts: { entityId: string; attribute: string; resolvedTo: string; reason: string }[];
  /** Present when AI analysis was unavailable and the fallback ran. */
  aiError?: string;
  /** Wall-clock ms per stage, and the total. Used to find real bottlenecks. */
  timings?: Partial<Record<ProcessingStage, number>> & { totalMs: number };
}

/**
 * Records how long each stage actually took.
 *
 * `StageRecord.ms` existed in the type but was never written, so there was no
 * way to answer "which stage is slow" except by guessing. Every stage
 * transition closes the previous stage's timing, and the totals travel back on
 * IngestStats — which is what makes a claim about the bottleneck checkable
 * rather than plausible.
 */
class StageTimer {
  private startedAt = Date.now();
  private current?: StageRecord;
  readonly totals: Partial<Record<ProcessingStage, number>> = {};

  constructor(private readonly history: StageRecord[]) {}

  /** Closes the open stage and opens a new one. */
  enter(stage: ProcessingStage): StageRecord {
    this.close();
    const record: StageRecord = { stage, at: new Date().toISOString() };
    this.history.push(record);
    this.current = record;
    this.startedAt = Date.now();
    return record;
  }

  /** Stamps the open stage's duration. Safe to call more than once. */
  close(): void {
    if (!this.current) return;
    const ms = Date.now() - this.startedAt;
    this.current.ms = ms;
    this.totals[this.current.stage] = (this.totals[this.current.stage] ?? 0) + ms;
    this.current = undefined;
  }

  /** "extracting 1240ms · analyzing 17800ms · …", for the server log. */
  summary(): string {
    return Object.entries(this.totals)
      .map(([stage, ms]) => `${stage} ${ms}ms`)
      .join(" · ");
  }

  totalMs(): number {
    return Object.values(this.totals).reduce((a, b) => a + (b ?? 0), 0);
  }
}

/** Fraction complete for each stage, so the UI's progress ring reflects reality. */
const STAGE_PROGRESS: Record<ProcessingStage, number> = {
  uploaded: 5,
  extracting: 20,
  analyzing: 45,
  structuring: 65,
  embedding: 85,
  indexing: 95,
  completed: 100,
  failed: 100,
};

// ─── Input ───────────────────────────────────────────────────────────────────

export interface IngestInput {
  /** Stable id. Supply one for connected sources so re-imports update in place. */
  docId?: string;
  fileName: string;
  mime: string;
  sourceType: SourceType;
  sourceUrl?: string;
  fileUrl?: string;
  contentHash?: string;
  /**
   * Produces the document's plain text. Deferred rather than passed directly so
   * a failure inside text extraction is attributed to the `extracting` stage
   * and leaves a retryable document record behind.
   */
  getText: () => Promise<string>;
}

/** Text beyond this is not stored on the document record; chunks carry the rest. */
const RAW_TEXT_STORE_LIMIT = 40_000;

/**
 * The instant reading of a document, produced the moment its text is available.
 *
 * Built from {@link heuristicExtract} rather than a second vocabulary of its
 * own, so what the user is shown while waiting is exactly what the system would
 * fall back to if the model never answered. A preview that found things the
 * fallback could not would be a promise the pipeline cannot keep.
 *
 * Everything here is capped. This is a glance at a document, not its contents,
 * and a resume listing sixty matched terms tells the reader less than one
 * listing the first dozen.
 */
function buildPreview(rawText: string): DocumentPreview {
  const rough = heuristicExtract(rawText, "preview", "other");
  const years = [...rawText.matchAll(/\b(?:19|20)\d{2}\b/g)].map((m) => m[0]).sort();

  return {
    skills: rough.skills.slice(0, 12).map((s) => s.name),
    organizations: rough.organizations.slice(0, 5).map((o) => o.name),
    links: rough.links.slice(0, 5).map((l) => l.url),
    ...(years.length ? { year: years[years.length - 1] } : {}),
    textLength: rawText.length,
    at: new Date().toISOString(),
  };
}

function newDocId(): string {
  return `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/** The initial record, before any stage has run. */
function blankDocument(
  docId: string,
  input: Omit<IngestInput, "getText">,
  existing: KnowledgeDocument | null,
): KnowledgeDocument {
  return {
    id: docId,
    title: input.fileName.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").trim() || "Untitled",
    kind: "other",
    fileName: input.fileName,
    mime: input.mime,
    rawText: "",
    rawTextLength: 0,
    summary: "",
    sourceType: input.sourceType,
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    ...(input.fileUrl ? { fileUrl: input.fileUrl } : {}),
    ...(input.contentHash ? { contentHash: input.contentHash } : {}),
    stage: "uploaded",
    stageMessage: STAGE_MESSAGES.uploaded,
    stageHistory: [],
    flags: { textExtracted: false, structured: false, embedded: false, indexed: false },
    attempts: (existing?.attempts ?? 0) + 1,
    entityCount: 0,
    chunkCount: 0,
    entityIds: [],
    year: String(new Date().getFullYear()),
    confidence: 0,
    uploadedAt: existing?.uploadedAt ?? new Date().toISOString(),
  };
}

/**
 * Persists a document without processing it, so the upload request can answer
 * as soon as the bytes are safe.
 *
 * `attempts` is left at zero: the record exists but nothing has been tried yet,
 * and counting the enqueue as an attempt would spend a third of the retry
 * budget before any work happened.
 */
export async function createQueuedDocument(
  uid: string,
  input: Omit<IngestInput, "getText">,
): Promise<KnowledgeDocument> {
  const docId = input.docId ?? newDocId();
  const existing = await getDocument(uid, docId);
  const doc: KnowledgeDocument = {
    ...blankDocument(docId, input, existing),
    attempts: 0,
    stageMessage: "Queued for analysis",
    queuedAt: new Date().toISOString(),
  };
  await putDocument(uid, doc);
  return doc;
}

// ─── Ingestion ───────────────────────────────────────────────────────────────

/**
 * Runs a source document through the full pipeline, persisting state at every
 * transition. Resolves with the final document record whether it completed or
 * failed — a failure is a recorded outcome, not an exception, because the
 * caller (a bulk upload, for instance) must carry on with the next file.
 */
export async function ingestDocument(
  uid: string,
  input: IngestInput,
  onEvent?: EventSink,
): Promise<{ doc: KnowledgeDocument; stats?: IngestStats }> {
  const docId = input.docId ?? newDocId();
  const now = new Date().toISOString();
  const stageHistory: StageRecord[] = [];
  const flags: ProcessingFlags = {
    textExtracted: false,
    structured: false,
    embedded: false,
    indexed: false,
  };

  const existing = await getDocument(uid, docId);

  let doc: KnowledgeDocument = {
    id: docId,
    title: input.fileName.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").trim() || "Untitled",
    kind: "other",
    fileName: input.fileName,
    mime: input.mime,
    rawText: "",
    rawTextLength: 0,
    summary: "",
    sourceType: input.sourceType,
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    ...(input.fileUrl ? { fileUrl: input.fileUrl } : {}),
    ...(input.contentHash ? { contentHash: input.contentHash } : {}),
    stage: "uploaded",
    stageMessage: STAGE_MESSAGES.uploaded,
    stageHistory,
    flags,
    attempts: (existing?.attempts ?? 0) + 1,
    entityCount: 0,
    chunkCount: 0,
    entityIds: [],
    year: String(new Date().getFullYear()),
    confidence: 0,
    uploadedAt: existing?.uploadedAt ?? now,
  };

  const emit = async (event: PipelineEvent) => {
    if (onEvent) await onEvent(event);
  };

  const timer = new StageTimer(stageHistory);

  /** Persists the stage transition before the stage runs, then announces it. */
  const enterStage = async (stage: ProcessingStage) => {
    doc.stage = stage;
    doc.stageMessage = STAGE_MESSAGES[stage];
    timer.enter(stage);
    await patchDocument(uid, docId, {
      stage,
      stageMessage: doc.stageMessage,
      stageHistory,
      flags,
    });
    await emit({ type: "stage", docId, stage, message: STAGE_MESSAGES[stage], progress: STAGE_PROGRESS[stage] });
  };

  const fail = async (stage: ProcessingStage, error: string): Promise<{ doc: KnowledgeDocument }> => {
    timer.close();
    doc.stage = "failed";
    doc.stageMessage = `Failed while ${STAGE_MESSAGES[stage].toLowerCase()}`;
    doc.error = error;
    doc.flags = flags;
    stageHistory.push({ stage, at: new Date().toISOString(), error });
    await patchDocument(uid, docId, {
      stage: "failed",
      stageMessage: doc.stageMessage,
      error,
      flags,
      stageHistory,
    });
    await emit({ type: "error", docId, stage, error });
    return { doc };
  };

  // ─── uploaded ──────────────────────────────────────────────────────────────
  // The record is written before any processing so an interrupted run leaves a
  // retryable document rather than losing the upload entirely.
  await putDocument(uid, doc);
  await emit({
    type: "stage", docId, stage: "uploaded",
    message: STAGE_MESSAGES.uploaded, progress: STAGE_PROGRESS.uploaded,
  });

  // ─── extracting ────────────────────────────────────────────────────────────
  await enterStage("extracting");
  let rawText: string;
  try {
    rawText = (await input.getText()).trim();
    if (rawText.length < 10) {
      return fail(
        "extracting",
        "No readable text could be extracted from this file. If it is a scanned image, ensure the text is legible.",
      );
    }
  } catch (e: unknown) {
    return fail("extracting", e instanceof Error ? e.message : String(e));
  }
  flags.textExtracted = true;
  doc.rawText = rawText.slice(0, RAW_TEXT_STORE_LIMIT);
  doc.rawTextLength = rawText.length;

  // ─── instant preview ───────────────────────────────────────────────────────
  // Costs a few milliseconds of regex over text already in memory, and turns
  // the several seconds of analysis that follow from a blank wait into a wait
  // with the document's actual contents on screen. Persisted with the text in
  // one write rather than two, so it is free in round trips as well.
  doc.preview = buildPreview(rawText);
  await patchDocument(uid, docId, {
    rawText: doc.rawText,
    rawTextLength: doc.rawTextLength,
    preview: doc.preview,
    flags,
  });
  await emit({ type: "preview", docId, preview: doc.preview });

  return runFromAnalysis(uid, doc, rawText, flags, stageHistory, enterStage, fail, emit, timer);
}

/**
 * The stages after text is available. Split out so {@link reprocessDocument}
 * can re-enter here using the already-stored text instead of re-downloading or
 * re-OCR'ing a file the system already read successfully.
 */
async function runFromAnalysis(
  uid: string,
  doc: KnowledgeDocument,
  rawText: string,
  flags: ProcessingFlags,
  stageHistory: StageRecord[],
  enterStage: (s: ProcessingStage) => Promise<void>,
  fail: (s: ProcessingStage, e: string) => Promise<{ doc: KnowledgeDocument }>,
  emit: (e: PipelineEvent) => Promise<void>,
  timer: StageTimer,
): Promise<{ doc: KnowledgeDocument; stats?: IngestStats }> {
  const docId = doc.id;

  // ─── analyzing ─────────────────────────────────────────────────────────────
  await enterStage("analyzing");
  const result = await extractKnowledge(rawText, doc.fileName);
  const extraction = result.extraction;

  doc.title = extraction.title || doc.title;
  doc.kind = extraction.documentKind;
  doc.summary = extraction.summary;
  doc.year = deriveYear(extraction);
  doc.confidence = extraction.confidence;
  await patchDocument(uid, docId, {
    title: doc.title,
    kind: doc.kind,
    summary: doc.summary,
    year: doc.year,
    confidence: doc.confidence,
  });

  // ─── structuring ───────────────────────────────────────────────────────────
  await enterStage("structuring");
  let entityIds: string[] = [];
  let conflicts: IngestStats["conflicts"] = [];
  let relationCount = 0;
  try {
    // Read-modify-write over the whole entity set, serialized per user: two
    // documents merging concurrently would each start from the pre-existing
    // state and the second write would drop the first's provenance. See
    // lib/knowledge/lock.ts.
    await withLock(`knowledge:${uid}`, async () => {
      const [entities, relations] = await Promise.all([listEntities(uid), listRelations(uid)]);
      const builder = new GraphBuilder(entities, relations);
      const applied = applyExtraction(builder, extraction, {
        docId,
        docTitle: doc.title,
        sourceType: doc.sourceType,
        documentDate: doc.year,
      });
      entityIds = applied.entityIds;
      conflicts = applied.conflicts;

      const changedEntities = builder.changedEntities();
      const changedRelations = builder.changedRelations();
      relationCount = changedRelations.length;
      await putEntities(uid, changedEntities);
      await putRelations(uid, changedRelations);

      // Contact details found in a document fill gaps in the stated profile,
      // but never overwrite something the user typed themselves.
      await mergeProfileFromExtraction(uid, extraction);
    });

    flags.structured = true;
    doc.entityIds = entityIds;
    doc.entityCount = entityIds.length;
    await patchDocument(uid, docId, {
      entityIds,
      entityCount: entityIds.length,
      flags,
    });
  } catch (e: unknown) {
    return fail("structuring", e instanceof Error ? e.message : String(e));
  }

  // ─── embedding ─────────────────────────────────────────────────────────────
  await enterStage("embedding");
  let chunks: KnowledgeChunk[];
  try {
    chunks = await buildChunks(uid, docId, rawText, entityIds);
    flags.embedded = true;
  } catch (e: unknown) {
    // Structured knowledge is already saved and stays saved. Only retrieval is
    // degraded, and reprocessing will resume from exactly this stage.
    return fail("embedding", e instanceof Error ? e.message : String(e));
  }

  // ─── indexing ──────────────────────────────────────────────────────────────
  await enterStage("indexing");
  try {
    await deleteChunksForDocument(uid, docId);
    await putChunks(uid, chunks);
    flags.indexed = true;
  } catch (e: unknown) {
    return fail("indexing", e instanceof Error ? e.message : String(e));
  }

  // ─── completed ─────────────────────────────────────────────────────────────
  timer.close();
  doc.chunkCount = chunks.length;
  doc.stage = "completed";
  doc.stageMessage = STAGE_MESSAGES.completed;
  doc.flags = flags;
  doc.processedAt = new Date().toISOString();
  doc.error = undefined;
  stageHistory.push({ stage: "completed", at: doc.processedAt });

  await patchDocument(uid, docId, {
    stage: "completed",
    stageMessage: STAGE_MESSAGES.completed,
    chunkCount: chunks.length,
    flags,
    stageHistory,
    processedAt: doc.processedAt,
    // Firestore's merge ignores undefined, so an earlier failure's message is
    // cleared explicitly rather than left behind on a now-successful document.
    error: "",
  });

  const stats: IngestStats = {
    entityCount: entityIds.length,
    relationCount,
    chunkCount: chunks.length,
    extractionMethod: result.method,
    droppedUngrounded: result.dropped,
    conflicts,
    ...(result.aiError ? { aiError: result.aiError } : {}),
    timings: { ...timer.totals, totalMs: timer.totalMs() },
  };

  // One line per document, so a slow upload can be attributed to a stage
  // instead of guessed at. Stage names and durations only — no user content.
  console.log(`[Pipeline] ${docId} ${timer.summary()} · total ${timer.totalMs()}ms`);

  await emit({ type: "stage", docId, stage: "completed", message: STAGE_MESSAGES.completed, progress: 100 });
  await emit({ type: "done", docId, doc, stats });
  return { doc, stats };
}

// ─── Chunking + embedding ────────────────────────────────────────────────────

/**
 * Splits the document, embeds every piece in one batched call, and tags each
 * chunk with the entities whose names appear in it — which is what lets a
 * vector hit be expanded into the surrounding graph during retrieval.
 */
async function buildChunks(
  uid: string,
  docId: string,
  rawText: string,
  entityIds: string[],
): Promise<KnowledgeChunk[]> {
  const pieces = chunkDocument(rawText);
  if (!pieces.length) return [];

  const { values, source, dim } = await embedBatch(pieces.map((p) => p.text));
  if (values.length !== pieces.length) {
    throw new Error(`Embedding returned ${values.length} vectors for ${pieces.length} chunks`);
  }

  // Only entities this document produced are candidates, so a chunk cannot be
  // linked to a skill that came from an unrelated file.
  const allEntities = await listEntities(uid);
  const candidates = allEntities
    .filter((e) => entityIds.includes(e.id))
    .map((e) => ({ id: e.id, needles: [e.name, ...e.aliases].map(looseKey).filter((n) => n.length >= 3) }));

  const createdAt = new Date().toISOString();
  return pieces.map((piece, i) => {
    const haystack = looseKey(piece.text);
    const linked = candidates.filter((c) => c.needles.some((n) => haystack.includes(n))).map((c) => c.id);
    return {
      id: `${docId}_c${piece.index}`,
      docId,
      index: piece.index,
      text: piece.text,
      embedding: values[i],
      embeddingSource: source,
      embeddingDim: dim,
      ...(piece.section ? { section: piece.section } : {}),
      ...(linked.length ? { entityIds: linked.slice(0, 40) } : {}),
      createdAt,
    };
  });
}

// ─── Profile enrichment ──────────────────────────────────────────────────────

/**
 * Fills empty profile fields from what a document stated about the person.
 * Only empty fields are touched: a name the user typed is authoritative over a
 * name parsed out of a PDF header.
 */
async function mergeProfileFromExtraction(
  uid: string,
  extraction: { person?: { name?: string; email?: string; phone?: string; location?: string; headline?: string } },
): Promise<void> {
  const person = extraction.person;
  if (!person) return;
  const existing = (await getUserProfile(uid)) ?? {
    name: "", email: "", title: "", location: "", bio: "",
  };

  const merged = {
    ...existing,
    name: existing.name || person.name || "",
    email: existing.email || person.email || "",
    title: existing.title || person.headline || "",
    location: existing.location || person.location || "",
    ...(existing.phone || person.phone ? { phone: existing.phone || person.phone } : {}),
  };

  const before = existing as unknown as Record<string, unknown>;
  const changed = Object.entries(merged).some(([k, v]) => v !== before[k]);
  if (changed) await setUserProfile(uid, merged);
}

// ─── Reprocessing ────────────────────────────────────────────────────────────

/**
 * Retries a document that failed, or re-runs one that succeeded.
 *
 * Text extraction is the expensive, non-deterministic step (OCR on a scanned
 * certificate can take tens of seconds), so a document that already extracted
 * successfully is resumed from analysis using its stored text. A document that
 * failed *at* extraction has no text to reuse and cannot be retried without the
 * original file — the caller is told so explicitly rather than being handed a
 * silent no-op.
 */
export async function reprocessDocument(
  uid: string,
  docId: string,
  onEvent?: EventSink,
): Promise<{ doc: KnowledgeDocument; stats?: IngestStats }> {
  const existing = await getDocument(uid, docId);
  if (!existing) throw new Error("Document not found");
  if (!existing.flags?.textExtracted || !existing.rawText) {
    throw new Error(
      "This document has no extracted text to reprocess. Re-upload the original file.",
    );
  }

  const stageHistory = [...(existing.stageHistory ?? [])];
  const flags: ProcessingFlags = {
    textExtracted: true,
    structured: false,
    embedded: false,
    indexed: false,
  };
  const doc: KnowledgeDocument = {
    ...existing,
    stage: "analyzing",
    error: undefined,
    flags,
    attempts: (existing.attempts ?? 0) + 1,
    stageHistory,
  };
  await patchDocument(uid, docId, { attempts: doc.attempts, error: "" });

  const emit = async (event: PipelineEvent) => {
    if (onEvent) await onEvent(event);
  };
  const timer = new StageTimer(stageHistory);
  const enterStage = async (stage: ProcessingStage) => {
    doc.stage = stage;
    doc.stageMessage = STAGE_MESSAGES[stage];
    timer.enter(stage);
    await patchDocument(uid, docId, { stage, stageMessage: doc.stageMessage, stageHistory, flags });
    await emit({ type: "stage", docId, stage, message: STAGE_MESSAGES[stage], progress: STAGE_PROGRESS[stage] });
  };
  const fail = async (stage: ProcessingStage, error: string) => {
    timer.close();
    doc.stage = "failed";
    doc.stageMessage = `Failed while ${STAGE_MESSAGES[stage].toLowerCase()}`;
    doc.error = error;
    stageHistory.push({ stage, at: new Date().toISOString(), error });
    await patchDocument(uid, docId, {
      stage: "failed", stageMessage: doc.stageMessage, error, flags, stageHistory,
    });
    await emit({ type: "error", docId, stage, error });
    return { doc };
  };

  return runFromAnalysis(uid, doc, existing.rawText, flags, stageHistory, enterStage, fail, emit, timer);
}

// ─── Bulk ingestion ──────────────────────────────────────────────────────────

/**
 * Ingests several documents with bounded concurrency and per-document failure
 * isolation.
 *
 * Concurrency defaults to 2 rather than the file count: the AI and embedding
 * providers are the bottleneck and both are rate limited, so firing ten
 * documents at once produces ten 429s instead of ten results. A document that
 * throws is recorded as failed and the queue continues — one corrupt PDF in a
 * batch of twenty must not take the other nineteen down with it.
 */
export async function ingestMany(
  uid: string,
  inputs: IngestInput[],
  onEvent?: EventSink,
  concurrency = 2,
): Promise<{ doc: KnowledgeDocument; stats?: IngestStats }[]> {
  const results: { doc: KnowledgeDocument; stats?: IngestStats }[] = new Array(inputs.length);
  let cursor = 0;

  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= inputs.length) return;
      try {
        results[i] = await ingestDocument(uid, inputs[i], onEvent);
      } catch (e: unknown) {
        const error = e instanceof Error ? e.message : String(e);
        const failed: KnowledgeDocument = {
          id: inputs[i].docId ?? newDocId(),
          title: inputs[i].fileName,
          kind: "other",
          fileName: inputs[i].fileName,
          mime: inputs[i].mime,
          rawText: "",
          rawTextLength: 0,
          summary: "",
          sourceType: inputs[i].sourceType,
          stage: "failed",
          stageMessage: "Failed",
          stageHistory: [{ stage: "uploaded", at: new Date().toISOString(), error }],
          flags: { textExtracted: false, structured: false, embedded: false, indexed: false },
          error,
          attempts: 1,
          entityCount: 0,
          chunkCount: 0,
          entityIds: [],
          year: String(new Date().getFullYear()),
          confidence: 0,
          uploadedAt: new Date().toISOString(),
        };
        await putDocument(uid, failed).catch(() => {});
        if (onEvent) await onEvent({ type: "error", docId: failed.id, stage: "uploaded", error });
        results[i] = { doc: failed };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, inputs.length) }, worker));
  return results;
}

/** Sort helper shared by timeline and resume ordering. */
export { dateSortValue };
