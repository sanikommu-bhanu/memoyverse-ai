/**
 * Where does upload time actually go?
 *
 * Runs the complete pipeline — extract, analyze, structure, embed, index — over
 * the fixtures and prints the per-stage breakdown, then repeats the run to show
 * what the content-hash and entity caches are worth on a second pass.
 *
 * Firebase is deliberately unconfigured here so the local JSON store is used:
 * the point is to measure the AI and processing stages, and writing to the
 * developer's real Firestore to time it would be both slow and rude.
 */
import { describe, it } from "vitest";

import { RESUME, CERTIFICATE, INTERNSHIP_LETTER, PROJECT_REPORT } from "../tests/fixtures";
import { ingestDocument, ingestMany, type IngestInput } from "../lib/knowledge/pipeline";
import { wipeKnowledge } from "../lib/knowledge/store";
import { isAdminConfigured } from "../lib/firebaseAdmin";

/**
 * Refuses to run against a real project.
 *
 * This harness seeds and wipes synthetic uids. Pointed at a live Firestore it
 * writes that test data into the real database — which is exactly what a
 * too-broad glob in vitest.harness.config.ts once caused. The config was fixed,
 * but a guard here cannot be undone by the next config edit.
 */
if (isAdminConfigured()) {
  throw new Error(
    "This harness must run with Firebase Admin unconfigured (use harness/vitest.profile.config.ts). " +
      "Refusing to seed test data into a live Firestore.",
  );
}

const UID = "profile-harness";

const DOCS: { fileName: string; text: string }[] = [
  { fileName: "Priya_Narayanan_Resume.pdf", text: RESUME },
  { fileName: "ML_Specialization_Certificate.pdf", text: CERTIFICATE },
  { fileName: "Nexora_Internship_Letter.pdf", text: INTERNSHIP_LETTER },
  { fileName: "Crop_Disease_Detector_Report.pdf", text: PROJECT_REPORT },
];

function input(d: { fileName: string; text: string }, i: number): IngestInput {
  return {
    docId: `prof_${i}`,
    fileName: d.fileName,
    mime: "text/plain",
    sourceType: "upload",
    getText: async () => d.text,
  };
}

/** "analyzing 17800ms (71%)" for each stage, worst first. */
function breakdown(timings: Record<string, number | undefined> & { totalMs?: number }): string {
  const total = timings.totalMs ?? 1;
  return Object.entries(timings)
    .filter(([k, v]) => k !== "totalMs" && typeof v === "number" && v > 0)
    .sort((a, b) => (b[1] as number) - (a[1] as number))
    .map(([k, v]) => `${k} ${v}ms (${Math.round(((v as number) / total) * 100)}%)`)
    .join("  ·  ");
}

describe("ingestion performance", () => {
  it("reports the per-stage cost of a full pipeline run", async () => {
    await wipeKnowledge(UID).catch(() => {});

    // ─── Sequential: the cost of one document, stage by stage ────────────────
    console.log("\n════════ ONE DOCUMENT AT A TIME ════════");
    const perDoc: number[] = [];
    for (let i = 0; i < DOCS.length; i++) {
      const started = Date.now();
      const { doc, stats } = await ingestDocument(UID, input(DOCS[i], i));
      const wall = Date.now() - started;
      perDoc.push(wall);

      console.log(`\n${DOCS[i].fileName}  →  ${doc.stage}  (${wall}ms wall)`);
      if (stats?.timings) console.log(`  ${breakdown(stats.timings as never)}`);
      console.log(
        `  entities=${stats?.entityCount ?? 0} relations=${stats?.relationCount ?? 0} ` +
          `chunks=${stats?.chunkCount ?? 0} method=${stats?.extractionMethod ?? "?"}` +
          (stats?.aiError ? `\n  aiError=${stats.aiError}` : ""),
      );
      if (doc.error) console.log(`  ERROR: ${doc.error}`);
    }
    const sequentialTotal = perDoc.reduce((a, b) => a + b, 0);
    console.log(`\nSequential total: ${sequentialTotal}ms for ${DOCS.length} documents`);

    // ─── Re-ingest: what does the second pass cost? ──────────────────────────
    console.log("\n════════ RE-INGESTING THE SAME DOCUMENTS ════════");
    const reStart = Date.now();
    const again = await ingestMany(UID, DOCS.map(input));
    const reWall = Date.now() - reStart;
    for (const r of again) {
      if (r.stats?.timings) {
        console.log(`${r.doc.fileName.padEnd(38)} ${(r.stats.timings as never as { totalMs: number }).totalMs}ms`);
      }
    }
    console.log(`Re-ingest total: ${reWall}ms (concurrency 2)`);
    console.log(
      `\nParallel vs sequential: ${sequentialTotal}ms → ${reWall}ms ` +
        `(${Math.round((1 - reWall / Math.max(sequentialTotal, 1)) * 100)}% faster)\n`,
    );

    await wipeKnowledge(UID).catch(() => {});
  });
});
