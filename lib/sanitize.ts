import { MemDoc } from "./types";

/**
 * Strips the raw embedding vectors (whole-doc + per-chunk) before a document
 * is sent to the client. These are pure retrieval implementation detail —
 * up to 6 chunks x 1024-float vectors per doc — and no page renders them.
 * Shipping them on every /api/documents and /api/search response (called on
 * nearly every page load: home, journey, graph, search, document detail)
 * would multiply response payload size for zero client benefit.
 */
export function toClientDoc(doc: MemDoc): Omit<MemDoc, "embedding" | "chunks"> {
  const { embedding, chunks, ...rest } = doc;
  return rest;
}
