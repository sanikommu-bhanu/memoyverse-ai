import fs from "fs";
import path from "path";
import os from "os";

/** Preprocess an image buffer with sharp for higher OCR accuracy:
 *  - Convert to greyscale
 *  - Boost contrast with normalise()
 *  - Upscale if the long edge is < 1600 px
 *  Returns the path to the preprocessed temp file. */
async function preprocessImage(srcPath: string): Promise<string> {
  const sharp = (await import("sharp")).default;
  const meta = await sharp(srcPath).metadata();
  const longEdge = Math.max(meta.width ?? 0, meta.height ?? 0);
  const scale = longEdge < 1600 ? Math.ceil(1600 / longEdge) : 1;

  const outPath = srcPath + "_proc.png";
  await sharp(srcPath)
    .resize(
      scale > 1 ? { width: (meta.width ?? 800) * scale, kernel: "lanczos3" } : undefined
    )
    .greyscale()
    .normalise()
    .png()
    .toFile(outPath);
  return outPath;
}

/** Run Tesseract with document-appropriate settings on a (possibly preprocessed) path. */
async function runOCR(imgPath: string): Promise<string> {
  const mod = await import("tesseract.js");
  const Tesseract = (mod as any).default || mod;
  const r = await Tesseract.recognize(imgPath, "eng", {
    tessedit_pageseg_mode: "1", // PSM.AUTO_OSD — best for mixed document photos
  });
  return r.data.text || "";
}

/**
 * How many pages are OCR'd at once.
 *
 * OCR is CPU-bound, so the ceiling is cores, not I/O. Four is a deliberate
 * compromise: it is the point past which extra workers on a typical deployment
 * container stop adding throughput and start competing for the same cores,
 * and it leaves headroom for the request that is being served alongside.
 */
const OCR_CONCURRENCY = Number(process.env.OCR_CONCURRENCY) || 4;

/**
 * OCRs many page images, keeping several in flight and preserving page order.
 *
 * The previous loop did one page at a time, and each call to
 * `Tesseract.recognize` starts a worker, loads the language data, and tears the
 * worker down again — so a ten-page scan paid that setup ten times over,
 * serially. A scanned PDF was routinely the slowest thing in the pipeline
 * after analysis for reasons that had nothing to do with recognition itself.
 *
 * Results are written back by index rather than pushed, because the pages
 * finish out of order and a document whose paragraphs are shuffled is worse
 * than one that took longer to read.
 */
async function runOCRBatch(paths: string[]): Promise<string[]> {
  const out: string[] = new Array(paths.length).fill("");
  let next = 0;

  const worker = async () => {
    while (true) {
      const index = next++;
      if (index >= paths.length) return;
      try {
        out[index] = await runOCR(paths[index]);
      } catch (e: any) {
        // One unreadable page must not lose the other nine.
        console.warn(`[Extract] OCR failed on page ${index + 1}:`, e?.message);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(OCR_CONCURRENCY, paths.length) }, worker),
  );
  return out;
}

export async function extractText(filePath: string, mime: string, name: string): Promise<string> {
  const ext = path.extname(name).toLowerCase();
  try {
    // ── PDF ────────────────────────────────────────────────────────────────────
    if (ext === ".pdf" || mime === "application/pdf") {
      const pp = (await import("pdf-parse")).default;
      const r = await pp(fs.readFileSync(filePath));
      const text = r.text?.trim() ?? "";

      // Fix 3: if pdf-parse returned nearly nothing, it's a scanned/image PDF —
      // fall back to pdfjs-dist page rendering + OCR
      if (text.length >= 50) return text;

      console.log("[Extract] Scanned PDF detected — falling back to OCR");
      try {
        // Dynamic import of the ESM pdfjs-dist legacy build
        const pdfjsLib = await import(/* webpackIgnore: true */ "pdfjs-dist/legacy/build/pdf.mjs");
        const { createCanvas } = await import(/* webpackIgnore: true */ "canvas");
        const data = new Uint8Array(fs.readFileSync(filePath));
        const pdfDoc = await (pdfjsLib as any).getDocument({ data }).promise;
        const pageCount = Math.min(pdfDoc.numPages, 10);

        // Rendering and preprocessing are separated from recognition so the
        // recognition — the expensive half — can be batched. Rendering stays
        // sequential because the pages share one pdfjs document.
        const rendered: { raw: string; proc: string }[] = [];
        for (let i = 1; i <= pageCount; i++) {
          const page = await pdfDoc.getPage(i);
          const viewport = page.getViewport({ scale: 2.0 });
          const canvas = createCanvas(viewport.width, viewport.height);
          const ctx = canvas.getContext("2d");
          await page.render({ canvasContext: ctx as any, viewport }).promise;

          const tmpPage = path.join(os.tmpdir(), `mv_pdf_p${i}_${Date.now()}.png`);
          await fs.promises.writeFile(tmpPage, canvas.toBuffer("image/png"));
          let procPath = tmpPage;
          try { procPath = await preprocessImage(tmpPage); } catch { /* use raw */ }
          rendered.push({ raw: tmpPage, proc: procPath });
        }

        const pageTexts = await runOCRBatch(rendered.map((r) => r.proc));

        for (const { raw, proc } of rendered) {
          try { fs.unlinkSync(raw); } catch {}
          if (proc !== raw) try { fs.unlinkSync(proc); } catch {}
        }
        return pageTexts.join("\n\n").trim() || `File: ${name}`;
      } catch (ocrErr: any) {
        console.warn("[Extract] PDF OCR fallback failed:", ocrErr?.message);
        return text || `File: ${name}`;
      }
    }

    // ── DOCX ───────────────────────────────────────────────────────────────────
    if (ext === ".docx" || mime.includes("wordprocessingml")) {
      const m = await import("mammoth");
      const r = await m.extractRawText({ path: filePath });
      return r.value || "";
    }

    // ── Plain text variants ────────────────────────────────────────────────────
    if ([".txt",".md",".csv",".json",".log",".html"].includes(ext) || mime.startsWith("text/")) {
      return fs.readFileSync(filePath, "utf-8");
    }

    // ── Images — preprocess with sharp before Tesseract ───────────────────────
    if ([".png", ".jpg", ".jpeg", ".webp", ".tiff", ".bmp"].includes(ext) || mime.startsWith("image/")) {
      let procPath = filePath;
      try { procPath = await preprocessImage(filePath); } catch { /* use raw */ }
      const text = await runOCR(procPath);
      if (procPath !== filePath) try { fs.unlinkSync(procPath); } catch {}
      return text;
    }

    // ── Best-effort binary read ────────────────────────────────────────────────
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const clean = raw.replace(/[^\x20-\x7E\n\r\t]/g, " ").replace(/\s{4,}/g, " ").trim();
      if (clean.length > 60) return clean.slice(0, 10000);
    } catch { /* binary */ }
    return `File: ${name}`;
  } catch (e: any) {
    return `File: ${name} — ${e?.message ?? "extraction error"}`;
  }
}
