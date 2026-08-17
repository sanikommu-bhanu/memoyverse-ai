/**
 * Persistence for the knowledge model.
 *
 * Uses Firestore when Firebase Admin is configured, and a single JSON file
 * under the OS temp directory otherwise, so the app is runnable locally without
 * any cloud credentials. The two backends are behind one interface; nothing
 * above this file knows which is active.
 *
 * Isolation is structural in both backends. Firestore scopes every collection
 * under `users/{uid}/…`; the local file holds one bucket per uid. Neither can
 * return another user's record for a given uid, because neither has a path to
 * it.
 *
 * Two rules protect that:
 *   - When Firebase is configured but a Firestore call fails, we do NOT fall
 *     back to the local file. Errors propagate and the route reports a real
 *     failure.
 *   - When Firebase is configured but the Admin SDK failed to initialise,
 *     `firestoreActive()` throws rather than quietly selecting the local
 *     backend for authenticated users.
 */
import fs from "fs";
import path from "path";
import os from "os";
import { adminDB, isAdminConfigured } from "../firebaseAdmin";
import type {
  Entity,
  KnowledgeChunk,
  KnowledgeDocument,
  Relation,
  UserProfile,
} from "./types";

export const LOCAL_UID = "local";

/** Firestore writes reject `undefined`; optional fields must be absent instead. */
export function pruneUndefined<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((v) => pruneUndefined(v)).filter((v) => v !== undefined) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = pruneUndefined(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Whether the Firestore backend is serving this request.
 *
 * Fails closed. If Firebase is configured but the Admin SDK could not
 * initialise, this throws rather than returning false — returning false would
 * silently route real, authenticated users into the local JSON store, and every
 * one of them would land in the same bucket. A loud failure is the only safe
 * outcome, because the alternative is a cross-user data leak that looks like
 * the application working.
 */
function firestoreActive(): boolean {
  if (!isAdminConfigured()) return false;
  if (adminDB() === null) {
    throw new Error(
      "Firebase Admin is configured but failed to initialise, so user data cannot be isolated. " +
        "Check FIREBASE_ADMIN_* credentials.",
    );
  }
  return true;
}

// ─── Local JSON backend ──────────────────────────────────────────────────────

interface LocalKnowledge {
  documents: Record<string, KnowledgeDocument>;
  entities: Record<string, Entity>;
  relations: Record<string, Relation>;
  chunks: Record<string, KnowledgeChunk>;
  profile: UserProfile | null;
}

const LOCAL_DIR = path.join(os.tmpdir(), "memoryverse_data");
const LOCAL_FILE = path.join(LOCAL_DIR, "knowledge.json");

function emptyLocal(): LocalKnowledge {
  return { documents: {}, entities: {}, relations: {}, chunks: {}, profile: null };
}

/**
 * The local file holds one bucket per uid.
 *
 * It used to hold a single unkeyed bucket, so every `uid` argument in this
 * module was accepted and then ignored: two users in local mode saw each
 * other's documents, entities and chunks in full. That was survivable only
 * while local mode was strictly single-user, which is not a property anything
 * enforced. Keying by uid makes the isolation structural here too, so the two
 * backends behave the same way instead of only one of them being safe.
 */
type LocalFile = Record<string, LocalKnowledge>;

function readAllLocal(): LocalFile {
  try {
    if (!fs.existsSync(LOCAL_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(LOCAL_FILE, "utf-8")) as LocalFile;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function readLocal(uid: string): LocalKnowledge {
  const bucket = readAllLocal()[uid];
  return bucket ? { ...emptyLocal(), ...bucket } : emptyLocal();
}

function writeLocal(uid: string, data: LocalKnowledge): void {
  if (!fs.existsSync(LOCAL_DIR)) fs.mkdirSync(LOCAL_DIR, { recursive: true });
  const all = readAllLocal();
  all[uid] = data;
  fs.writeFileSync(LOCAL_FILE, JSON.stringify(all, null, 2));
}

// ─── Collection helpers ──────────────────────────────────────────────────────

function col(uid: string, name: string) {
  const db = adminDB();
  if (!db) throw new Error("Firestore is not available");
  return db.collection("users").doc(uid).collection(name);
}

/**
 * Firestore caps a batched write at 500 operations. Larger sets are committed
 * in successive batches — a single document producing 600 entity and relation
 * writes is unusual but entirely possible for a long CV.
 */
const BATCH_LIMIT = 500;

async function commitInBatches(
  ops: { ref: FirebaseFirestore.DocumentReference; data: unknown }[],
): Promise<void> {
  const db = adminDB();
  if (!db) throw new Error("Firestore is not available");
  for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
    const batch = db.batch();
    for (const op of ops.slice(i, i + BATCH_LIMIT)) {
      batch.set(op.ref, op.data as FirebaseFirestore.DocumentData);
    }
    await batch.commit();
  }
}

async function deleteInBatches(
  refs: FirebaseFirestore.DocumentReference[],
): Promise<void> {
  const db = adminDB();
  if (!db) throw new Error("Firestore is not available");
  for (let i = 0; i < refs.length; i += BATCH_LIMIT) {
    const batch = db.batch();
    for (const ref of refs.slice(i, i + BATCH_LIMIT)) batch.delete(ref);
    await batch.commit();
  }
}

// ─── Documents ───────────────────────────────────────────────────────────────

export async function putDocument(uid: string, doc: KnowledgeDocument): Promise<void> {
  const clean = pruneUndefined(doc);
  if (firestoreActive()) {
    await col(uid, "documents").doc(doc.id).set(clean);
    return;
  }
  const data = readLocal(uid);
  data.documents[doc.id] = clean;
  writeLocal(uid, data);
}

export async function getDocument(
  uid: string,
  id: string,
): Promise<KnowledgeDocument | null> {
  if (firestoreActive()) {
    const snap = await col(uid, "documents").doc(id).get();
    return snap.exists ? (snap.data() as KnowledgeDocument) : null;
  }
  return readLocal(uid).documents[id] ?? null;
}

export async function listDocuments(
  uid: string,
  limit = 500,
): Promise<KnowledgeDocument[]> {
  if (firestoreActive()) {
    const snap = await col(uid, "documents")
      .orderBy("uploadedAt", "desc")
      .limit(limit)
      .get();
    return snap.docs.map((d) => d.data() as KnowledgeDocument);
  }
  return Object.values(readLocal(uid).documents)
    .sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1))
    .slice(0, limit);
}

/**
 * Patches processing state without rewriting the whole document. Used by the
 * pipeline on every stage transition, so it must stay cheap.
 */
export async function patchDocument(
  uid: string,
  id: string,
  patch: Partial<KnowledgeDocument>,
): Promise<void> {
  const clean = pruneUndefined(patch);
  if (firestoreActive()) {
    await col(uid, "documents").doc(id).set(clean, { merge: true });
    return;
  }
  const data = readLocal(uid);
  const existing = data.documents[id];
  if (!existing) return;
  data.documents[id] = { ...existing, ...clean };
  writeLocal(uid, data);
}

/**
 * Removes a document together with everything derived from it: its chunks, and
 * its provenance records inside every entity and relation. Entities and
 * relations left with no remaining sources are deleted too — otherwise deleting
 * the only document mentioning a skill would leave that skill in the graph as
 * an unsourced, unverifiable claim.
 */
export async function deleteDocumentCascade(uid: string, docId: string): Promise<void> {
  const [entities, relations] = await Promise.all([
    listEntities(uid),
    listRelations(uid),
  ]);

  const entityUpdates: Entity[] = [];
  const entityDeletes: string[] = [];
  for (const e of entities) {
    if (!e.sources.some((s) => s.docId === docId)) continue;
    const sources = e.sources.filter((s) => s.docId !== docId);
    if (sources.length === 0) entityDeletes.push(e.id);
    else
      entityUpdates.push({
        ...e,
        sources,
        confidence: Math.max(...sources.map((s) => s.confidence)),
        updatedAt: new Date().toISOString(),
      });
  }

  const relationUpdates: Relation[] = [];
  const relationDeletes: string[] = [];
  const goneEntities = new Set(entityDeletes);
  for (const r of relations) {
    const touchesDeleted = goneEntities.has(r.fromId) || goneEntities.has(r.toId);
    const sources = r.sources.filter((s) => s.docId !== docId);
    if (touchesDeleted || sources.length === 0) {
      relationDeletes.push(r.id);
    } else if (sources.length !== r.sources.length) {
      relationUpdates.push({
        ...r,
        sources,
        weight: new Set(sources.map((s) => s.docId)).size,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  if (firestoreActive()) {
    const chunkSnap = await col(uid, "chunks").where("docId", "==", docId).get();
    await deleteInBatches([
      col(uid, "documents").doc(docId),
      ...chunkSnap.docs.map((d) => d.ref),
      ...entityDeletes.map((id) => col(uid, "entities").doc(id)),
      ...relationDeletes.map((id) => col(uid, "relations").doc(id)),
    ]);
    await commitInBatches([
      ...entityUpdates.map((e) => ({ ref: col(uid, "entities").doc(e.id), data: pruneUndefined(e) })),
      ...relationUpdates.map((r) => ({ ref: col(uid, "relations").doc(r.id), data: pruneUndefined(r) })),
    ]);
    return;
  }

  const data = readLocal(uid);
  delete data.documents[docId];
  for (const [id, c] of Object.entries(data.chunks)) {
    if (c.docId === docId) delete data.chunks[id];
  }
  for (const id of entityDeletes) delete data.entities[id];
  for (const id of relationDeletes) delete data.relations[id];
  for (const e of entityUpdates) data.entities[e.id] = e;
  for (const r of relationUpdates) data.relations[r.id] = r;
  writeLocal(uid, data);
}

// ─── Entities ────────────────────────────────────────────────────────────────

export async function listEntities(uid: string): Promise<Entity[]> {
  if (firestoreActive()) {
    const snap = await col(uid, "entities").get();
    return snap.docs.map((d) => d.data() as Entity);
  }
  return Object.values(readLocal(uid).entities);
}

export async function putEntities(uid: string, entities: Entity[]): Promise<void> {
  if (!entities.length) return;
  if (firestoreActive()) {
    await commitInBatches(
      entities.map((e) => ({ ref: col(uid, "entities").doc(e.id), data: pruneUndefined(e) })),
    );
    return;
  }
  const data = readLocal(uid);
  for (const e of entities) data.entities[e.id] = pruneUndefined(e);
  writeLocal(uid, data);
}

// ─── Relations ───────────────────────────────────────────────────────────────

export async function listRelations(uid: string): Promise<Relation[]> {
  if (firestoreActive()) {
    const snap = await col(uid, "relations").get();
    return snap.docs.map((d) => d.data() as Relation);
  }
  return Object.values(readLocal(uid).relations);
}

export async function putRelations(uid: string, relations: Relation[]): Promise<void> {
  if (!relations.length) return;
  if (firestoreActive()) {
    await commitInBatches(
      relations.map((r) => ({ ref: col(uid, "relations").doc(r.id), data: pruneUndefined(r) })),
    );
    return;
  }
  const data = readLocal(uid);
  for (const r of relations) data.relations[r.id] = pruneUndefined(r);
  writeLocal(uid, data);
}

// ─── Chunks ──────────────────────────────────────────────────────────────────

export async function putChunks(uid: string, chunks: KnowledgeChunk[]): Promise<void> {
  if (!chunks.length) return;
  if (firestoreActive()) {
    await commitInBatches(
      chunks.map((c) => ({ ref: col(uid, "chunks").doc(c.id), data: pruneUndefined(c) })),
    );
    return;
  }
  const data = readLocal(uid);
  for (const c of chunks) data.chunks[c.id] = pruneUndefined(c);
  writeLocal(uid, data);
}

export async function deleteChunksForDocument(uid: string, docId: string): Promise<void> {
  if (firestoreActive()) {
    const snap = await col(uid, "chunks").where("docId", "==", docId).get();
    await deleteInBatches(snap.docs.map((d) => d.ref));
    return;
  }
  const data = readLocal(uid);
  for (const [id, c] of Object.entries(data.chunks)) {
    if (c.docId === docId) delete data.chunks[id];
  }
  writeLocal(uid, data);
}

/**
 * Loads every chunk for a user. Semantic search compares the query vector
 * against all of them; there is no server-side vector index in Firestore, so
 * the scan happens in process. `limit` bounds worst-case memory and read cost
 * for an unusually large corpus.
 */
export async function listChunks(uid: string, limit = 5000): Promise<KnowledgeChunk[]> {
  if (firestoreActive()) {
    const snap = await col(uid, "chunks").limit(limit).get();
    return snap.docs.map((d) => d.data() as KnowledgeChunk);
  }
  return Object.values(readLocal(uid).chunks).slice(0, limit);
}

// ─── Profile ─────────────────────────────────────────────────────────────────

export async function getUserProfile(uid: string): Promise<UserProfile | null> {
  if (firestoreActive()) {
    const db = adminDB();
    if (!db) throw new Error("Firestore is not available");
    const snap = await db.collection("users").doc(uid).get();
    return (snap.data()?.profile as UserProfile) ?? null;
  }
  return readLocal(uid).profile;
}

export async function setUserProfile(uid: string, profile: UserProfile): Promise<void> {
  const clean = pruneUndefined(profile);
  if (firestoreActive()) {
    const db = adminDB();
    if (!db) throw new Error("Firestore is not available");
    await db.collection("users").doc(uid).set({ profile: clean }, { merge: true });
    return;
  }
  const data = readLocal(uid);
  data.profile = clean;
  writeLocal(uid, data);
}

// ─── Wipe ────────────────────────────────────────────────────────────────────

/** Deletes every knowledge record for a user. Used by the "delete all" action. */
export async function wipeKnowledge(uid: string): Promise<void> {
  if (firestoreActive()) {
    for (const name of ["documents", "entities", "relations", "chunks"]) {
      const snap = await col(uid, name).get();
      await deleteInBatches(snap.docs.map((d) => d.ref));
    }
    return;
  }
  // Only this user's bucket — the previous call emptied the whole file, so one
  // user deleting their data wiped everyone's.
  writeLocal(uid, emptyLocal());
}
