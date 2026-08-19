/**
 * Every retrieved chunk must be able to name the document it came from.
 *
 * A chat answer cites its sources by document title. When a chunk's document
 * cannot be resolved the citation degrades to the literal word "Document",
 * which tells the reader nothing and looks like a bug because it is one — the
 * answer is still correct, but its provenance has gone missing at exactly the
 * point the product promises provenance.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ingestDocument, type IngestInput } from "@/lib/knowledge/pipeline";
import { listChunks, listDocuments, wipeKnowledge } from "@/lib/knowledge/store";
import { searchChunks } from "@/lib/knowledge/query";
import { RESUME, CERTIFICATE, INTERNSHIP_LETTER, PROJECT_REPORT } from "./fixtures";

const UID = "citation-test";

const DOCS = [
  { fileName: "Priya_Narayanan_Resume.pdf", text: RESUME },
  { fileName: "ML_Specialization_Certificate.pdf", text: CERTIFICATE },
  { fileName: "Nexora_Internship_Letter.pdf", text: INTERNSHIP_LETTER },
  { fileName: "Crop_Disease_Detector_Report.pdf", text: PROJECT_REPORT },
];

beforeEach(async () => {
  await wipeKnowledge(UID).catch(() => {});
});

describe("chunk provenance", () => {
  it("gives every stored chunk a document that exists and has a title", async () => {
    for (let i = 0; i < DOCS.length; i++) {
      const input: IngestInput = {
        docId: `cite_${i}`,
        fileName: DOCS[i].fileName,
        mime: "text/plain",
        sourceType: "upload",
        getText: async () => DOCS[i].text,
      };
      await ingestDocument(UID, input);
    }

    const [chunks, documents] = await Promise.all([listChunks(UID), listDocuments(UID)]);
    expect(chunks.length).toBeGreaterThan(0);
    expect(documents).toHaveLength(DOCS.length);

    const byId = new Map(documents.map((d) => [d.id, d]));
    const orphans = chunks.filter((c) => !byId.has(c.docId));
    const untitled = chunks.filter((c) => {
      const doc = byId.get(c.docId);
      return doc && !doc.title;
    });

    expect(orphans.map((c) => c.docId), "chunks whose document is missing").toEqual([]);
    expect(untitled.map((c) => c.docId), "chunks whose document has no title").toEqual([]);
  });

  it("resolves a document for every hit a real search returns", async () => {
    for (let i = 0; i < DOCS.length; i++) {
      await ingestDocument(UID, {
        docId: `cite_${i}`,
        fileName: DOCS[i].fileName,
        mime: "text/plain",
        sourceType: "upload",
        getText: async () => DOCS[i].text,
      });
    }

    for (const query of ["Python", "internship", "certificate", "leaf disease"]) {
      const { hits } = await searchChunks(UID, query);
      expect(hits.length, query).toBeGreaterThan(0);
      for (const hit of hits) {
        expect(hit.doc, `${query} → chunk ${hit.chunk.docId} had no document`).toBeTruthy();
        expect(hit.doc?.title, `${query} → chunk ${hit.chunk.docId} had an untitled document`).toBeTruthy();
      }
    }
  });
});
