/**
 * Retrieval over the knowledge base.
 *
 * Retrieval here is not "find similar text". A question like "where did I
 * demonstrate TensorFlow?" is answered by locating the TensorFlow *entity*,
 * walking the graph to the projects, certifications and roles that point at
 * it, and pulling the document passages that evidence each of those edges.
 * Vector search over chunks is one of three signals, not the whole mechanism:
 *
 *   1. Entity matching — query terms resolved against canonical entity names.
 *   2. Graph expansion — one hop out from the matched entities.
 *   3. Chunk vectors  — semantic match against the document text itself.
 *
 * The result is an evidence bundle in which every claim can be traced to a
 * document, which is what the answer layer needs to avoid fabricating.
 */
import { embed } from "../cohere";
import { canonicalizeSkill, looseKey, nameSimilarity } from "./normalize";
import { evidenceCount } from "./profile";
import { listChunks, listDocuments, listEntities, listRelations } from "./store";
import type {
  Entity,
  KnowledgeChunk,
  KnowledgeDocument,
  Provenance,
  Relation,
} from "./types";

// ─── Vector maths ────────────────────────────────────────────────────────────

/**
 * Cosine similarity, returning null when the vectors are not comparable.
 *
 * Comparability matters: embeddings produced by Cohere and by the local
 * fallback embedder live in different spaces with different dimensions, and
 * scoring one against the other yields a confident-looking number that means
 * nothing. Mismatches are reported so the app can offer to re-embed rather
 * than silently returning noise.
 */
export function cosine(a: number[], b: number[]): number | null {
  if (!a?.length || !b?.length || a.length !== b.length) return null;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

// ─── Chunk search ────────────────────────────────────────────────────────────

export interface ChunkHit {
  chunk: KnowledgeChunk;
  doc?: KnowledgeDocument;
  score: number;
}

export interface ChunkSearchResult {
  hits: ChunkHit[];
  /** Chunks skipped because their embedding space differs from the query's. */
  skippedMismatch: number;
}

export async function searchChunks(
  uid: string,
  query: string,
  topK = 12,
): Promise<ChunkSearchResult> {
  const [chunks, documents] = await Promise.all([listChunks(uid), listDocuments(uid)]);
  if (!chunks.length) return { hits: [], skippedMismatch: 0 };

  const { values: qv, source: qSource } = await embed(query, true);
  const docById = new Map(documents.map((d) => [d.id, d]));

  let skippedMismatch = 0;
  const scored: ChunkHit[] = [];
  for (const chunk of chunks) {
    if (chunk.embeddingSource !== qSource) {
      skippedMismatch++;
      continue;
    }
    const score = cosine(qv, chunk.embedding);
    if (score === null) {
      skippedMismatch++;
      continue;
    }
    scored.push({ chunk, doc: docById.get(chunk.docId), score });
  }

  scored.sort((a, b) => b.score - a.score);

  // A top score at floor level means the query shares no vocabulary with the
  // corpus; keyword matching is a better answer than the arbitrary ordering of
  // near-zero cosines.
  if ((scored[0]?.score ?? 0) < 0.05) {
    const keyword = keywordSearchChunks(query, chunks, docById, topK);
    if (keyword.length) return { hits: keyword, skippedMismatch };
  }

  return { hits: scored.slice(0, topK), skippedMismatch };
}

function keywordSearchChunks(
  query: string,
  chunks: KnowledgeChunk[],
  docById: Map<string, KnowledgeDocument>,
  topK: number,
): ChunkHit[] {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9+#]/g, ""))
    .filter((t) => t.length >= 2);
  if (!tokens.length) return [];

  return chunks
    .map((chunk) => {
      const hay = chunk.text.toLowerCase();
      const matched = tokens.filter((t) => hay.includes(t)).length;
      return { chunk, doc: docById.get(chunk.docId), score: matched / tokens.length };
    })
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

// ─── Entity matching ─────────────────────────────────────────────────────────

/** Words too common to identify an entity on their own. */
const STOPWORDS = new Set([
  "what", "which", "where", "when", "who", "how", "why", "are", "is", "was", "were",
  "my", "me", "i", "do", "did", "does", "have", "has", "had", "the", "a", "an", "of",
  "in", "on", "at", "to", "for", "with", "and", "or", "show", "tell", "list", "about",
  "all", "any", "some", "most", "best", "strongest", "top", "used", "use", "using",
  "worked", "work", "experience", "skills", "skill", "projects", "project", "please",
  "can", "you", "your", "it", "that", "this", "there", "from", "by", "be", "been",
]);

/**
 * Finds entities the question is asking about.
 *
 * Matches on canonicalized names, so "tensorflow", "TensorFlow" and "Tensor
 * Flow" all resolve to the same entity, and on multi-word spans so "machine
 * learning" is not split into two useless single-word probes.
 */
export function matchEntities(entities: Entity[], query: string, limit = 12): Entity[] {
  const cleaned = query.toLowerCase().replace(/[^a-z0-9+#\s.]/g, " ");
  const words = cleaned.split(/\s+/).filter(Boolean);
  const meaningful = words.filter((w) => !STOPWORDS.has(w));
  if (!meaningful.length) return [];

  // Candidate spans, longest first, so "machine learning" beats "learning".
  const spans: string[] = [];
  for (let size = Math.min(4, words.length); size >= 1; size--) {
    for (let i = 0; i + size <= words.length; i++) {
      const span = words.slice(i, i + size).join(" ");
      if (size === 1 && STOPWORDS.has(span)) continue;
      spans.push(span);
    }
  }

  const scores = new Map<string, { entity: Entity; score: number }>();
  for (const span of spans) {
    const spanKey = looseKey(span);
    if (spanKey.length < 2) continue;
    const canonical = looseKey(canonicalizeSkill(span).key);

    for (const entity of entities) {
      const names = [entity.name, ...entity.aliases];
      let best = 0;
      for (const name of names) {
        const nk = looseKey(name);
        if (!nk) continue;
        if (nk === spanKey || nk === canonical || entity.canonicalKey === canonical) {
          best = Math.max(best, 1);
        } else if (nk.length >= 4 && spanKey.length >= 4 && (nk.includes(spanKey) || spanKey.includes(nk))) {
          best = Math.max(best, 0.85);
        } else {
          const sim = nameSimilarity(span, name);
          if (sim >= 0.92) best = Math.max(best, sim);
        }
      }
      if (best === 0) continue;
      // Longer spans are more specific evidence of intent.
      const score = best * (1 + span.split(" ").length * 0.15);
      const prev = scores.get(entity.id);
      if (!prev || score > prev.score) scores.set(entity.id, { entity, score });
    }
  }

  return [...scores.values()]
    .sort((a, b) => b.score - a.score || evidenceCount(b.entity) - evidenceCount(a.entity))
    .slice(0, limit)
    .map((s) => s.entity);
}

// ─── Graph expansion ─────────────────────────────────────────────────────────

export interface RelatedEntity {
  entity: Entity;
  /** How it connects to the matched entity. */
  via: { relation: string; otherId: string; otherName: string };
  weight: number;
}

/**
 * One hop out from a set of entities.
 *
 * A single hop is deliberate. "Where did I use TensorFlow?" is answered by the
 * projects and certificates directly attached to TensorFlow; two hops would
 * drag in every other technology those projects touch and bury the answer in
 * loosely-related material.
 */
export function expandRelated(
  seeds: Entity[],
  entities: Entity[],
  relations: Relation[],
  limit = 24,
): RelatedEntity[] {
  const byId = new Map(entities.map((e) => [e.id, e]));
  const seedIds = new Set(seeds.map((s) => s.id));
  const out = new Map<string, RelatedEntity>();

  for (const rel of relations) {
    const fromSeed = seedIds.has(rel.fromId);
    const toSeed = seedIds.has(rel.toId);
    if (fromSeed === toSeed) continue; // both or neither — not an expansion

    const otherId = fromSeed ? rel.toId : rel.fromId;
    const seedId = fromSeed ? rel.fromId : rel.toId;
    if (seedIds.has(otherId)) continue;

    const entity = byId.get(otherId);
    const seed = byId.get(seedId);
    if (!entity || !seed) continue;

    const existing = out.get(otherId);
    if (existing && existing.weight >= rel.weight) continue;
    out.set(otherId, {
      entity,
      via: { relation: rel.type, otherId: seed.id, otherName: seed.name },
      weight: rel.weight,
    });
  }

  return [...out.values()]
    .sort((a, b) => b.weight - a.weight || evidenceCount(b.entity) - evidenceCount(a.entity))
    .slice(0, limit);
}

// ─── Evidence bundle ─────────────────────────────────────────────────────────

export interface EvidenceBundle {
  query: string;
  matchedEntities: Entity[];
  related: RelatedEntity[];
  chunkHits: ChunkHit[];
  /** Every document referenced anywhere in this bundle. */
  documents: { id: string; title: string; kind: string; sourceType: string }[];
  skippedMismatch: number;
  /** True when the knowledge base contains nothing at all. */
  empty: boolean;
}

/**
 * Gathers everything relevant to a question: matched entities, their immediate
 * graph neighbourhood, and the best-matching document passages.
 */
export async function retrieveEvidence(
  uid: string,
  query: string,
  opts: { topChunks?: number } = {},
): Promise<EvidenceBundle> {
  const [entities, relations, documents, chunkResult] = await Promise.all([
    listEntities(uid),
    listRelations(uid),
    listDocuments(uid),
    searchChunks(uid, query, opts.topChunks ?? 10),
  ]);

  const matchedEntities = matchEntities(entities, query);
  const related = expandRelated(matchedEntities, entities, relations);

  const docById = new Map(documents.map((d) => [d.id, d]));
  const referenced = new Set<string>();
  for (const e of [...matchedEntities, ...related.map((r) => r.entity)]) {
    for (const s of e.sources) referenced.add(s.docId);
  }
  for (const h of chunkResult.hits) referenced.add(h.chunk.docId);

  return {
    query,
    matchedEntities,
    related,
    chunkHits: chunkResult.hits,
    documents: [...referenced]
      .map((id) => docById.get(id))
      .filter((d): d is KnowledgeDocument => Boolean(d))
      .map((d) => ({ id: d.id, title: d.title, kind: d.kind, sourceType: d.sourceType })),
    skippedMismatch: chunkResult.skippedMismatch,
    empty: entities.length === 0 && documents.length === 0,
  };
}

// ─── Evidence formatting ─────────────────────────────────────────────────────

/** Compact one-line description of an entity's facts, for prompt context. */
export function describeEntity(entity: Entity): string {
  const a = entity.attributes;
  const parts: string[] = [];
  if (a.title && a.title !== entity.name) parts.push(a.title);
  if (a.organization) parts.push(`at ${a.organization}`);
  if (a.issuer) parts.push(`issued by ${a.issuer}`);
  if (a.awardedBy) parts.push(`awarded by ${a.awardedBy}`);
  if (a.field) parts.push(`field: ${a.field}`);
  if (a.grade) parts.push(`grade: ${a.grade}`);
  if (a.dates) {
    const range = [a.dates.start, a.dates.current ? "Present" : a.dates.end].filter(Boolean).join(" – ");
    if (range) parts.push(`(${range})`);
  }
  if (a.credentialId) parts.push(`credential ${a.credentialId}`);
  if (a.problem) parts.push(`problem: ${a.problem}`);
  if (a.solution) parts.push(`solution: ${a.solution}`);
  if (a.contribution) parts.push(`contribution: ${a.contribution}`);
  if (a.outcome) parts.push(`outcome: ${a.outcome}`);
  if (a.description && !a.problem) parts.push(a.description);
  if (a.highlights?.length) parts.push(`highlights: ${a.highlights.join("; ")}`);
  if (a.url) parts.push(a.url);

  const detail = parts.join(" · ");
  return detail ? `${entity.name} — ${detail}` : entity.name;
}

/** The document titles backing an entity, deduplicated. */
export function sourceTitles(entity: Entity): string[] {
  return [...new Set(entity.sources.map((s) => s.docTitle))];
}

/** The strongest verbatim quote supporting an entity. */
export function bestQuote(entity: Entity): Provenance | undefined {
  return [...entity.sources]
    .filter((s) => s.quote)
    .sort((a, b) => b.confidence - a.confidence)[0];
}
