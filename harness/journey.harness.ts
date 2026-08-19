/**
 * Does everything a document proves actually reach the Journey?
 *
 * The timeline only shows entities that carry a date, so anything the
 * extractor left undated silently disappears from it while still existing
 * everywhere else in the app. That is invisible from the UI — the entity is
 * there, the timeline just does not mention it. This harness ingests the real
 * fixtures through the real pipeline and reports, per entity, whether it
 * reached the timeline and why not.
 */
import { describe, it } from "vitest";

import { RESUME, CERTIFICATE, INTERNSHIP_LETTER, PROJECT_REPORT } from "../tests/fixtures";
import { ingestDocument, type IngestInput } from "../lib/knowledge/pipeline";
import { wipeKnowledge, listEntities } from "../lib/knowledge/store";
import { buildKnowledgeProfile, buildTimeline } from "../lib/knowledge/profile";
import { isAdminConfigured } from "../lib/firebaseAdmin";

if (isAdminConfigured()) {
  throw new Error("Run with harness/vitest.profile.config.ts — refusing to seed a live Firestore.");
}

const UID = "journey-harness";

const DOCS = [
  { fileName: "Priya_Narayanan_Resume.pdf", text: RESUME },
  { fileName: "ML_Specialization_Certificate.pdf", text: CERTIFICATE },
  { fileName: "Nexora_Internship_Letter.pdf", text: INTERNSHIP_LETTER },
  { fileName: "Crop_Disease_Detector_Report.pdf", text: PROJECT_REPORT },
];

const DATEABLE = new Set(["experience", "education", "certification", "project", "achievement"]);

describe("journey completeness", () => {
  it("reports which dateable entities reach the timeline", async () => {
    await wipeKnowledge(UID).catch(() => {});

    for (let i = 0; i < DOCS.length; i++) {
      const input: IngestInput = {
        docId: `jrn_${i}`,
        fileName: DOCS[i].fileName,
        mime: "text/plain",
        sourceType: "upload",
        getText: async () => DOCS[i].text,
      };
      await ingestDocument(UID, input);
    }

    const entities = await listEntities(UID);
    const kp = await buildKnowledgeProfile(UID);
    const timeline = buildTimeline(kp);
    const onTimeline = new Set(timeline.map((t) => t.entityId));

    const dateable = entities.filter((e) => DATEABLE.has(e.type));
    console.log(`\n════════ ${dateable.length} dateable entities, ${timeline.length} on the timeline ════════\n`);

    const missing: typeof dateable = [];
    for (const e of dateable.sort((a, b) => a.type.localeCompare(b.type))) {
      const d = e.attributes.dates;
      const on = onTimeline.has(e.id);
      if (!on) missing.push(e);
      console.log(
        `  ${on ? "ON " : "OFF"}  ${e.type.padEnd(14)} ${(e.attributes.title ?? e.name).slice(0, 44).padEnd(46)} ` +
          `dates=${d ? JSON.stringify({ s: d.start, e: d.end, cur: d.current }) : "NONE"}`,
      );
    }

    if (missing.length) {
      console.log(`\n  ✗ ${missing.length} entity(ies) exist but never appear on the Journey:`);
      for (const e of missing) {
        console.log(`      ${e.type}: ${e.attributes.title ?? e.name}`);
        for (const s of e.sources.slice(0, 2)) {
          console.log(`        from "${s.docTitle}" — evidence: ${String(s.quote ?? "").slice(0, 90)}`);
        }
      }
    } else {
      console.log("\n  ✓ every dateable entity reached the timeline");
    }
    console.log("");

    await wipeKnowledge(UID).catch(() => {});
  });
});
