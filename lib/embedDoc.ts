import { embed } from "./cohere";
import { chunkText } from "./chunk";
import { DocChunk } from "./types";

// maxChars=1600, overlap=200 => each chunk advances ~1400 chars, so 10 chunks
// cover roughly (10-1)*1400 + 1600 ≈ 14,200 characters — a real improvement
// over the old fixed 7000-char single-embedding ceiling, not just a
// theoretical one. (An earlier cap of 6 chunks only reached ~7,400 chars,
// which live-tested no better than the original limit it was meant to fix.)
const MAX_CHUNKS = 10;

export interface EmbedDocumentResult {
  embedding: number[];
  embeddingSource: "cohere" | "local";
  embeddingDim: number;
  chunks: DocChunk[];
}

/**
 * Chunks the full document text with overlap and embeds each chunk, so
 * retrieval can surface content from anywhere in a long document — not just
 * whatever fits in the first ~7000 characters. `doc.embedding` (kept for
 * backward compatibility with older code paths) is just the first chunk's
 * vector, so short documents (the common case: certificates, single-page
 * resumes) cost exactly one embed call, same as before chunking existed.
 */
export async function embedDocument(rawText: string): Promise<EmbedDocumentResult> {
  const pieces = chunkText(rawText, { maxChars: 1600, overlapChars: 200, maxChunks: MAX_CHUNKS });
  const texts = pieces.length ? pieces : [rawText.slice(0, 1600)];

  const chunks: DocChunk[] = [];
  for (const text of texts) {
    const e = await embed(text, false); // isQuery = false for documents
    chunks.push({ text, embedding: e.values, embeddingSource: e.source });
  }

  const first = chunks[0];
  return {
    embedding: first.embedding,
    embeddingSource: first.embeddingSource ?? "local",
    embeddingDim: first.embedding.length,
    chunks,
  };
}
