export interface ChunkOptions {
  maxChars?: number;
  overlapChars?: number;
  maxChunks?: number;
}

/**
 * Splits text into overlapping chunks, preferring to break on paragraph or
 * sentence boundaries near the target size. Overlap keeps context that spans
 * a chunk boundary (e.g. a sentence describing a project split across two
 * chunks) retrievable from either side.
 */
export function chunkText(text: string, opts: ChunkOptions = {}): string[] {
  const { maxChars = 1400, overlapChars = 200, maxChunks = 6 } = opts;
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length && chunks.length < maxChunks) {
    let end = Math.min(start + maxChars, clean.length);
    if (end < clean.length) {
      const slice = clean.slice(start, end);
      const lastBreak = Math.max(slice.lastIndexOf("\n\n"), slice.lastIndexOf(". "), slice.lastIndexOf("\n"));
      if (lastBreak > maxChars * 0.5) end = start + lastBreak + 1;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(end - overlapChars, start + 1); // always progress, even with a tiny chunk
  }
  return chunks;
}
