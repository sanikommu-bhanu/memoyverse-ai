/**
 * Shared plumbing for cloud-drive connectors.
 *
 * Both Google Drive and OneDrive imports must actually read the *contents* of
 * the files they import. The previous implementations imported filenames and
 * timestamps and ran those through the analyzer, which produced documents whose
 * entire text was "Google Drive File: resume.pdf / Type: application/pdf". That
 * looks like an integration and is worth nothing: the resume inside was never
 * read, so it contributed no skills, no projects and nothing to search.
 *
 * Downloading the bytes and passing them through the same extractor the upload
 * path uses is what makes a connected drive equivalent to uploading the file
 * by hand.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { extractText } from "../extract";

/** File types the extractor can genuinely read. */
export const SUPPORTED_EXTENSIONS = [
  ".pdf", ".docx", ".txt", ".md", ".csv", ".json", ".html",
  ".png", ".jpg", ".jpeg", ".webp", ".tiff", ".bmp",
];

/** Skip anything larger than this — the extractor's cost grows with size. */
export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

/**
 * Filenames that are almost never professional documents. Filtering these keeps
 * a personal drive's holiday photos out of a professional knowledge base.
 */
const IGNORED_NAME = /^(~\$|\.)|(screenshot|img_|dsc_|photo_|whatsapp image)/i;

export function isSupportedFile(name: string, size?: number): { ok: boolean; reason?: string } {
  if (IGNORED_NAME.test(name)) return { ok: false, reason: "not a professional document" };
  const ext = path.extname(name).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    return { ok: false, reason: `unsupported file type "${ext || "unknown"}"` };
  }
  if (size !== undefined && size > MAX_IMPORT_BYTES) {
    return { ok: false, reason: `too large (${(size / 1024 / 1024).toFixed(1)}MB)` };
  }
  if (size === 0) return { ok: false, reason: "empty file" };
  return { ok: true };
}

/**
 * Downloads a URL to a temp file and extracts its text, always removing the
 * temp file afterwards.
 *
 * Returned as a factory rather than a value so the download happens inside the
 * pipeline's `extracting` stage — a network failure is then attributed to
 * extraction and leaves a retryable document, instead of aborting the whole
 * import before any record exists.
 */
export function downloadAndExtract(
  url: string,
  fileName: string,
  mime: string,
  headers: Record<string, string> = {},
): () => Promise<string> {
  return async () => {
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`Download failed with HTTP ${res.status} ${res.statusText}`);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error("The downloaded file was empty.");
    if (buf.length > MAX_IMPORT_BYTES) {
      throw new Error(`File is too large to process (${(buf.length / 1024 / 1024).toFixed(1)}MB).`);
    }

    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const tmp = path.join(
      os.tmpdir(),
      `mv_import_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${safeName}`,
    );
    fs.writeFileSync(tmp, buf);
    try {
      return await extractText(tmp, mime, fileName);
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* already gone */
      }
    }
  };
}

/** Text already in hand (an export endpoint returned plain text directly). */
export function fromText(text: string): () => Promise<string> {
  return async () => text;
}
