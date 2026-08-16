/**
 * Migration from the pre-knowledge-graph document store.
 *
 * The previous model stored each document as a single record carrying a
 * category string and four flat string arrays (skills, orgs, dates, tech). That
 * shape cannot be converted into the entity graph faithfully: it records that
 * the word "Python" appeared somewhere in a document, but not which sentence
 * said so, which project used it, or whether a certificate validated it. Every
 * one of those is required for provenance.
 *
 * So the migration deliberately does *not* invent entities from the old data.
 * It carries across what is genuinely known — the document, its extracted text,
 * its upload time and its content hash — and hands each one to the real
 * pipeline for re-analysis. The old text is real; the structure derived from it
 * is then real too, rather than being upgraded by assertion.
 *
 * The old records are left in place. Nothing is deleted until the user asks.
 */
import { adminDB, isAdminConfigured } from "../firebaseAdmin";
import { db as legacyLocalDB } from "../store";
import { getDocument, listDocuments, putDocument } from "./store";
import type { KnowledgeDocument, SourceType } from "./types";

/** The fields this migration reads from the legacy record. */
interface LegacyDoc {
  id: string;
  title?: string;
  cat?: string;
  fileName?: string;
  mime?: string;
  rawText?: string;
  summary?: string;
  year?: string;
  uploadedAt?: string;
  source?: string;
  contentHash?: string;
  fileUrl?: string;
}

const LEGACY_SOURCES: SourceType[] = ["upload", "github", "drive", "onedrive", "linkedin", "profile"];

function toSourceType(value: string | undefined): SourceType {
  return LEGACY_SOURCES.includes(value as SourceType) ? (value as SourceType) : "upload";
}

async function readLegacyDocs(uid: string): Promise<LegacyDoc[]> {
  if (isAdminConfigured() && adminDB()) {
    const db = adminDB()!;
    const snap = await db.collection("users").doc(uid).collection("docs").limit(500).get();
    return snap.docs.map((d) => d.data() as LegacyDoc);
  }
  return legacyLocalDB.getDocs() as unknown as LegacyDoc[];
}

export interface MigrationResult {
  /** Legacy records found. */
  found: number;
  /** Records carried into the new store, awaiting re-analysis. */
  migrated: number;
  /** Records skipped because the new store already has them. */
  skipped: number;
  /** Records with no recoverable text — these need the original file again. */
  unrecoverable: number;
  documentIds: string[];
}

/**
 * Copies legacy documents into the knowledge store, marked as needing
 * processing.
 *
 * A migrated document is not marked `completed`: it has no entities, no chunks
 * and no embeddings until the pipeline has run on it. Marking it complete would
 * be exactly the lie this system is built to avoid — the document would appear
 * in the corpus while contributing nothing to search or the resume.
 */
export async function migrateLegacyDocuments(uid: string): Promise<MigrationResult> {
  const legacy = await readLegacyDocs(uid);
  const existing = await listDocuments(uid);
  const existingHashes = new Set(existing.map((d) => d.contentHash).filter(Boolean));
  const existingIds = new Set(existing.map((d) => d.id));

  const result: MigrationResult = {
    found: legacy.length,
    migrated: 0,
    skipped: 0,
    unrecoverable: 0,
    documentIds: [],
  };

  for (const old of legacy) {
    if (!old?.id) continue;

    if (existingIds.has(old.id) || (old.contentHash && existingHashes.has(old.contentHash))) {
      result.skipped++;
      continue;
    }
    if (await getDocument(uid, old.id)) {
      result.skipped++;
      continue;
    }

    const rawText = (old.rawText ?? "").trim();
    if (rawText.length < 10) {
      // Without text there is nothing to re-analyze and no file to re-read.
      result.unrecoverable++;
      continue;
    }

    const now = new Date().toISOString();
    const doc: KnowledgeDocument = {
      id: old.id,
      title: old.title || old.fileName || "Untitled document",
      kind: "other",
      fileName: old.fileName || old.title || "document",
      mime: old.mime || "text/plain",
      rawText,
      rawTextLength: rawText.length,
      // The old summary was AI-written against the old prompt. It is kept so
      // the document is not blank in the UI before re-analysis replaces it.
      summary: old.summary || "",
      sourceType: toSourceType(old.source),
      ...(old.fileUrl ? { fileUrl: old.fileUrl } : {}),
      ...(old.contentHash ? { contentHash: old.contentHash } : {}),
      stage: "uploaded",
      stageMessage: "Imported from the previous version — awaiting analysis",
      stageHistory: [{ stage: "uploaded", at: now }],
      flags: { textExtracted: true, structured: false, embedded: false, indexed: false },
      attempts: 0,
      entityCount: 0,
      chunkCount: 0,
      entityIds: [],
      year: old.year || String(new Date().getFullYear()),
      confidence: 0,
      uploadedAt: old.uploadedAt || now,
    };

    await putDocument(uid, doc);
    result.migrated++;
    result.documentIds.push(doc.id);
  }

  return result;
}

/**
 * Documents that have text but no structured knowledge — migrated records and
 * anything that failed after extraction. These are what a "reprocess all"
 * action should run against.
 */
export async function pendingReprocess(uid: string): Promise<KnowledgeDocument[]> {
  const docs = await listDocuments(uid);
  return docs.filter(
    (d) =>
      Boolean(d.flags?.textExtracted && d.rawText) &&
      (d.stage === "failed" || d.stage === "uploaded" || !d.flags?.indexed),
  );
}
