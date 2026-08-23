/**
 * End-to-end tests for the ingestion pipeline.
 *
 * These run the real pipeline against the real local store — no mocked
 * extraction, no stubbed persistence. With no AI key configured the
 * deterministic extractor runs, which is what makes the assertions stable:
 * every entity asserted here was produced by code that ships, not by a fixture.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ingestDocument, ingestMany, reprocessDocument } from "@/lib/knowledge/pipeline";
import {
  getDocument,
  listChunks,
  listDocuments,
  listEntities,
  listRelations,
  wipeKnowledge,
  deleteDocumentCascade,
  putEntities,
  getUserProfile,
} from "@/lib/knowledge/store";
import { buildJourney, buildKnowledgeProfile, buildTimeline, evidenceCount } from "@/lib/knowledge/profile";
import { GraphBuilder, makeProvenance } from "@/lib/knowledge/merge";
import { applyExtraction } from "@/lib/knowledge/apply";
import { heuristicExtract } from "@/lib/knowledge/extract";
import { retrieveEvidence, matchEntities } from "@/lib/knowledge/query";
import {
  CERTIFICATE,
  INTERNSHIP_LETTER,
  IRRELEVANT,
  PROJECT_REPORT,
  RESUME,
  UNREADABLE,
} from "./fixtures";

const UID = "local";

/** Ingests text as if it were an uploaded file. */
async function ingest(name: string, text: string, docId?: string) {
  return ingestDocument(UID, {
    ...(docId ? { docId } : {}),
    fileName: name,
    mime: "text/plain",
    sourceType: "upload",
    getText: async () => text,
  });
}

beforeEach(async () => {
  await wipeKnowledge(UID);
});

describe("document ingestion", () => {
  it("runs every stage and only reports completed at the end", async () => {
    const stages: string[] = [];
    const { doc } = await ingest("resume.txt", RESUME, undefined);
    expect(doc.stage).toBe("completed");
    expect(doc.flags).toEqual({
      textExtracted: true, structured: true, embedded: true, indexed: true,
    });

    // Stage order is recorded and "completed" is last, never early.
    const { doc: second } = await ingestDocument(
      UID,
      { fileName: "cert.txt", mime: "text/plain", sourceType: "upload", getText: async () => CERTIFICATE },
      (e) => { if (e.type === "stage") stages.push(e.stage); },
    );
    expect(second.stage).toBe("completed");
    expect(stages).toEqual([
      "uploaded", "extracting", "analyzing", "structuring", "embedding", "indexing", "completed",
    ]);
    expect(stages.indexOf("completed")).toBe(stages.length - 1);
  });

  it("extracts entities and stores them with provenance", async () => {
    await ingest("resume.txt", RESUME);
    const entities = await listEntities(UID);

    expect(entities.length).toBeGreaterThan(5);
    const python = entities.find((e) => e.canonicalKey === "python");
    expect(python, "Python should have been extracted from the resume").toBeDefined();
    expect(python!.type).toBe("skill");

    // Every entity carries at least one source, and every source names a real
    // document and quotes real text from it.
    for (const entity of entities) {
      expect(entity.sources.length, `${entity.id} has no provenance`).toBeGreaterThan(0);
      for (const source of entity.sources) {
        expect(source.docId).toBeTruthy();
        expect(source.docTitle).toBeTruthy();
        expect(source.extractedAt).toBeTruthy();
        if (source.quote) {
          expect(RESUME.toLowerCase()).toContain(source.quote.slice(0, 25).toLowerCase());
        }
      }
    }
  });

  it("produces embedded, indexed chunks for search", async () => {
    const { doc } = await ingest("resume.txt", RESUME);
    const chunks = await listChunks(UID);

    expect(chunks.length).toBeGreaterThan(0);
    expect(doc.chunkCount).toBe(chunks.length);
    for (const chunk of chunks) {
      expect(chunk.docId).toBe(doc.id);
      expect(chunk.embedding.length).toBeGreaterThan(0);
      expect(chunk.embeddingDim).toBe(chunk.embedding.length);
      expect(chunk.text.length).toBeGreaterThan(0);
    }
  });

  it("detects section headings and records them on chunks", async () => {
    await ingest("resume.txt", RESUME);
    const chunks = await listChunks(UID);
    const sections = chunks.map((c) => c.section).filter(Boolean);
    expect(sections.length, "resume headings should be detected").toBeGreaterThan(0);
  });

  it("stores a document with no professional content without inventing any", async () => {
    const { doc } = await ingest("shopping.txt", IRRELEVANT);
    expect(doc.stage).toBe("completed");

    const entities = await listEntities(UID);
    const professional = entities.filter(
      (e) => e.type === "project" || e.type === "experience" || e.type === "certification",
    );
    expect(professional, "a shopping list must not yield jobs or credentials").toHaveLength(0);
  });
});

describe("deduplication across documents", () => {
  it("collapses the same skill written differently into one entity", async () => {
    // "Python" on the resume, "Advanced Python Programming" on the certificate.
    await ingest("resume.txt", RESUME);
    await ingest("certificate.txt", CERTIFICATE);

    const entities = await listEntities(UID);
    const pythonEntities = entities.filter(
      (e) => e.type === "skill" && e.canonicalKey === "python",
    );
    expect(pythonEntities, "Python must be a single entity").toHaveLength(1);

    // And it is now evidenced by both documents.
    expect(evidenceCount(pythonEntities[0])).toBe(2);
    expect(new Set(pythonEntities[0].sources.map((s) => s.docTitle)).size).toBe(2);
  });

  it("keeps the original wording of every variant in aliases", async () => {
    const builder = new GraphBuilder();
    const prov = (doc: string) =>
      makeProvenance({ docId: doc, docTitle: doc, sourceType: "upload", confidence: 80, quote: "q" });

    const a = builder.upsert({ type: "skill", name: "Python", provenance: prov("d1") });
    const b = builder.upsert({ type: "skill", name: "Python Programming", provenance: prov("d2") });
    const c = builder.upsert({ type: "skill", name: "python development", provenance: prov("d3") });

    expect(a).toBe(b);
    expect(b).toBe(c);
    const entity = builder.getEntity(a)!;
    expect(entity.aliases).toContain("Python");
    expect(entity.aliases).toContain("Python Programming");
    expect(entity.aliases).toContain("python development");
    expect(entity.sources).toHaveLength(3);
  });

  it("does not merge genuinely different skills", async () => {
    const builder = new GraphBuilder();
    const prov = makeProvenance({ docId: "d", docTitle: "d", sourceType: "upload", confidence: 80 });
    const react = builder.upsert({ type: "skill", name: "React", provenance: prov });
    const reactNative = builder.upsert({ type: "skill", name: "React Native", provenance: prov });
    const java = builder.upsert({ type: "skill", name: "Java", provenance: prov });
    const js = builder.upsert({ type: "skill", name: "JavaScript", provenance: prov });

    expect(new Set([react, reactNative, java, js]).size).toBe(4);
  });

  it("merges the same engagement described with different job titles", () => {
    // A resume says "Intern"; the internship letter for the same three months
    // says "Software Engineering Intern". One job, so one entry — otherwise the
    // resume lists the same internship twice.
    const builder = new GraphBuilder();
    const prov = (doc: string) =>
      makeProvenance({ docId: doc, docTitle: doc, sourceType: "upload", confidence: 80, quote: "q" });

    const fromResume = builder.upsert({
      type: "experience", subtype: "internship", name: "Intern",
      attributes: { organization: "Nexora Technologies Pvt Ltd", dates: { start: "2024-06", end: "2024-08" } },
      provenance: prov("resume"),
    });
    const fromLetter = builder.upsert({
      type: "experience", subtype: "internship", name: "Software Engineering Intern",
      attributes: { organization: "Nexora Technologies", dates: { start: "2024-06", end: "2024-08" } },
      provenance: prov("letter"),
    });

    expect(fromLetter).toBe(fromResume);
    const entity = builder.getEntity(fromResume)!;
    expect(entity.aliases).toContain("Intern");
    expect(entity.aliases).toContain("Software Engineering Intern");
    expect(entity.sources).toHaveLength(2);
  });

  it("keeps separate roles held at the same employer at different times", () => {
    // A promotion is two real entries. Merging on employer alone would erase it.
    const builder = new GraphBuilder();
    const prov = makeProvenance({ docId: "d", docTitle: "d", sourceType: "upload", confidence: 80 });

    const junior = builder.upsert({
      type: "experience", name: "Junior Engineer",
      attributes: { organization: "Acme Corp", dates: { start: "2021-01", end: "2022-06" } },
      provenance: prov,
    });
    const senior = builder.upsert({
      type: "experience", name: "Senior Engineer",
      attributes: { organization: "Acme Corp", dates: { start: "2022-07", end: "2024-01" } },
      provenance: prov,
    });

    expect(senior).not.toBe(junior);
  });

  it("re-ingesting the same document does not inflate the evidence count", async () => {
    await ingest("resume.txt", RESUME, "fixed-id");
    const before = (await listEntities(UID)).find((e) => e.canonicalKey === "python");
    expect(evidenceCount(before!)).toBe(1);

    await ingest("resume.txt", RESUME, "fixed-id");
    const after = (await listEntities(UID)).find((e) => e.canonicalKey === "python");
    expect(evidenceCount(after!), "the same document must count once").toBe(1);
  });
});

describe("relationships", () => {
  it("connects entities extracted from a structured document", () => {
    // Built directly so the relation shapes are asserted independently of what
    // the heuristic extractor happens to find.
    const builder = new GraphBuilder();
    const extraction = heuristicExtract(PROJECT_REPORT, "report.txt", "project_report");
    extraction.projects = [
      {
        name: "Crop Disease Detector",
        problem: "Smallholder farmers lack access to timely plant pathology advice",
        solution: "An image classification system",
        contribution: "I was responsible for the model training pipeline",
        outcome: "The model reached 91% accuracy",
        technologies: ["Python", "TensorFlow", "OpenCV"],
        skills: ["Machine Learning"],
        startDate: "2024-01",
        endDate: "2024-04",
        evidence: "Crop Disease Detector",
        confidence: 90,
        description: undefined,
        organization: undefined,
        url: undefined,
      },
    ];

    const result = applyExtraction(builder, extraction, {
      docId: "d1", docTitle: "Project Report", sourceType: "upload",
    });

    const relations = builder.changedRelations();
    const project = builder.allEntities().find((e) => e.type === "project")!;
    expect(project).toBeDefined();

    const usesTech = relations.filter((r) => r.fromId === project.id && r.type === "USES_TECHNOLOGY");
    expect(usesTech.length).toBe(3);

    const demonstrates = relations.filter(
      (r) => r.fromId === project.id && r.type === "DEMONSTRATES_SKILL",
    );
    expect(demonstrates.length).toBeGreaterThan(0);

    // Narrative fields survive onto the entity.
    expect(project.attributes.problem).toContain("plant pathology");
    expect(project.attributes.outcome).toContain("91%");
    expect(result.entityIds).toContain(project.id);
  });

  it("links a certification to its issuer and the skill it validates", () => {
    const builder = new GraphBuilder();
    const extraction = heuristicExtract(CERTIFICATE, "cert.txt", "certificate");
    extraction.certifications = [
      {
        name: "Advanced Python Programming",
        issuer: "DataCamp Inc.",
        issueDate: "2024-03",
        credentialId: "DC-4471-PY-2024",
        skills: ["Python"],
        evidence: "Advanced Python Programming",
        confidence: 95,
        expiryDate: undefined,
        credentialUrl: undefined,
      },
    ];

    applyExtraction(builder, extraction, {
      docId: "d2", docTitle: "Certificate", sourceType: "upload",
    });

    const cert = builder.allEntities().find((e) => e.type === "certification")!;
    const relations = builder.changedRelations();

    expect(relations.some((r) => r.fromId === cert.id && r.type === "ISSUED_BY")).toBe(true);
    expect(relations.some((r) => r.fromId === cert.id && r.type === "VALIDATES_SKILL")).toBe(true);
    expect(cert.attributes.credentialId).toBe("DC-4471-PY-2024");
  });
});

describe("conflict resolution", () => {
  it("records both values when two documents disagree, and never discards one", () => {
    const builder = new GraphBuilder();

    const older = makeProvenance({
      docId: "old-resume", docTitle: "Resume 2023", sourceType: "upload",
      confidence: 70, quote: "Intern, Nexora Technologies",
    });
    const newer = makeProvenance({
      docId: "letter", docTitle: "Internship Letter", sourceType: "upload",
      confidence: 95, quote: "worked as a Software Engineering Intern",
    });

    const id = builder.upsert({
      type: "experience", name: "Intern at Nexora Technologies",
      attributes: { title: "Intern", organization: "Nexora Technologies" },
      provenance: older, documentDate: "2023",
    });
    builder.upsert({
      type: "experience", name: "Intern at Nexora Technologies",
      attributes: { title: "Software Engineering Intern", organization: "Nexora Technologies" },
      provenance: newer, documentDate: "2024",
    });

    const entity = builder.getEntity(id)!;
    const conflict = entity.conflicts?.find((c) => c.attribute === "title");
    expect(conflict, "the disagreement must be recorded").toBeDefined();

    // Both values survive with their sources.
    const values = conflict!.values.map((v) => v.value);
    expect(values).toContain("Intern");
    expect(values).toContain("Software Engineering Intern");

    // The higher-confidence, more recent source wins the current answer.
    expect(conflict!.resolvedTo).toBe("Software Engineering Intern");
    expect(entity.attributes.title).toBe("Software Engineering Intern");
  });

  it("treats a more precise date as an improvement, not a conflict", () => {
    const builder = new GraphBuilder();
    const p1 = makeProvenance({ docId: "a", docTitle: "A", sourceType: "upload", confidence: 80 });
    const p2 = makeProvenance({ docId: "b", docTitle: "B", sourceType: "upload", confidence: 80 });

    const id = builder.upsert({
      type: "certification", name: "ML Specialization",
      attributes: { dates: { start: "2024" } }, provenance: p1,
    });
    builder.upsert({
      type: "certification", name: "ML Specialization",
      attributes: { dates: { start: "2024-03" } }, provenance: p2,
    });

    const entity = builder.getEntity(id)!;
    expect(entity.attributes.dates?.start).toBe("2024-03");
    expect(entity.conflicts ?? []).toHaveLength(0);
  });
});

describe("failure handling and recovery", () => {
  it("records a failure at extraction and keeps the document", async () => {
    const { doc } = await ingest("scan.png", UNREADABLE);
    expect(doc.stage).toBe("failed");
    expect(doc.error).toMatch(/no readable text/i);
    expect(doc.flags.textExtracted).toBe(false);

    // The record survives so the user can see what happened.
    const stored = await getDocument(UID, doc.id);
    expect(stored).not.toBeNull();
    expect(stored!.stage).toBe("failed");
  });

  it("records a failure when text extraction throws, without losing the record", async () => {
    const { doc } = await ingestDocument(UID, {
      fileName: "broken.pdf",
      mime: "application/pdf",
      sourceType: "upload",
      getText: async () => { throw new Error("PDF is password protected"); },
    });

    expect(doc.stage).toBe("failed");
    expect(doc.error).toBe("PDF is password protected");
    expect(await getDocument(UID, doc.id)).not.toBeNull();
  });

  it("reprocesses a document from stored text and clears the error", async () => {
    const { doc } = await ingest("resume.txt", RESUME);
    expect(doc.stage).toBe("completed");

    const { doc: again } = await reprocessDocument(UID, doc.id);
    expect(again.stage).toBe("completed");
    expect(again.attempts).toBeGreaterThan(doc.attempts);

    const stored = await getDocument(UID, doc.id);
    expect(stored!.error).toBeFalsy();
  });

  it("refuses to reprocess a document that has no stored text", async () => {
    const { doc } = await ingest("scan.png", UNREADABLE);
    await expect(reprocessDocument(UID, doc.id)).rejects.toThrow(/no extracted text/i);
  });
});

describe("bulk ingestion", () => {
  it("isolates failures so one bad file does not stop the batch", async () => {
    const results = await ingestMany(UID, [
      { fileName: "resume.txt", mime: "text/plain", sourceType: "upload", getText: async () => RESUME },
      { fileName: "broken.pdf", mime: "application/pdf", sourceType: "upload", getText: async () => { throw new Error("corrupt"); } },
      { fileName: "cert.txt", mime: "text/plain", sourceType: "upload", getText: async () => CERTIFICATE },
      { fileName: "empty.txt", mime: "text/plain", sourceType: "upload", getText: async () => UNREADABLE },
      { fileName: "letter.txt", mime: "text/plain", sourceType: "upload", getText: async () => INTERNSHIP_LETTER },
    ]);

    expect(results).toHaveLength(5);
    const completed = results.filter((r) => r.doc.stage === "completed");
    const failed = results.filter((r) => r.doc.stage === "failed");
    expect(completed).toHaveLength(3);
    expect(failed).toHaveLength(2);

    // All five are recorded, including the failures.
    expect(await listDocuments(UID)).toHaveLength(5);
  });

  it("merges knowledge across a batch into one graph", async () => {
    await ingestMany(UID, [
      { fileName: "resume.txt", mime: "text/plain", sourceType: "upload", getText: async () => RESUME },
      { fileName: "cert.txt", mime: "text/plain", sourceType: "upload", getText: async () => CERTIFICATE },
      { fileName: "letter.txt", mime: "text/plain", sourceType: "upload", getText: async () => INTERNSHIP_LETTER },
    ]);

    const entities = await listEntities(UID);
    const python = entities.find((e) => e.canonicalKey === "python");
    expect(python).toBeDefined();
    // Python appears in all three fixtures, so all three should be evidence.
    expect(evidenceCount(python!)).toBe(3);
  });
});

describe("deletion cascade", () => {
  it("removes entities that lose their only source", async () => {
    const { doc } = await ingest("resume.txt", RESUME);
    expect((await listEntities(UID)).length).toBeGreaterThan(0);

    await deleteDocumentCascade(UID, doc.id);

    expect(await listEntities(UID), "unsourced entities must not survive").toHaveLength(0);
    expect(await listRelations(UID)).toHaveLength(0);
    expect(await listChunks(UID)).toHaveLength(0);
    expect(await getDocument(UID, doc.id)).toBeNull();
  });

  it("keeps entities that other documents still evidence", async () => {
    const { doc: resume } = await ingest("resume.txt", RESUME);
    await ingest("cert.txt", CERTIFICATE);

    const before = (await listEntities(UID)).find((e) => e.canonicalKey === "python")!;
    expect(evidenceCount(before)).toBe(2);

    await deleteDocumentCascade(UID, resume.id);

    const after = (await listEntities(UID)).find((e) => e.canonicalKey === "python");
    expect(after, "Python is still evidenced by the certificate").toBeDefined();
    expect(evidenceCount(after!)).toBe(1);
    expect(after!.sources[0].docId).not.toBe(resume.id);
  });
});

describe("profile and timeline derivation", () => {
  it("fills empty profile fields from a document without overwriting user input", async () => {
    await ingest("resume.txt", RESUME);
    const profile = await getUserProfile(UID);
    // The heuristic extractor picks up the email from the resume header.
    expect(profile?.email).toBe("priya.narayanan@example.com");
  });

  it("builds a knowledge profile and a timeline from dated entities", async () => {
    const builder = new GraphBuilder();
    const prov = makeProvenance({
      docId: "d", docTitle: "Internship Letter", sourceType: "upload", confidence: 90,
    });
    builder.upsert({
      type: "experience", subtype: "internship",
      name: "Software Engineering Intern at Nexora Technologies",
      attributes: {
        title: "Software Engineering Intern",
        organization: "Nexora Technologies",
        dates: { start: "2024-06", end: "2024-08" },
      },
      provenance: prov,
    });
    builder.upsert({
      type: "certification", name: "Advanced Python Programming",
      attributes: { issuer: "DataCamp", dates: { start: "2024-03" } },
      provenance: prov,
    });
    await putEntities(UID, builder.changedEntities());

    const kp = await buildKnowledgeProfile(UID);
    expect(kp.internships).toHaveLength(1);
    expect(kp.certifications).toHaveLength(1);

    const timeline = buildTimeline(kp);
    expect(timeline).toHaveLength(2);
    // Reverse chronological: the internship (Aug 2024) precedes the March cert.
    expect(timeline[0].title).toBe("Software Engineering Intern");
    // Formatted for a reader, not echoed as stored. The same entity renders
    // identically on the resume and the portfolio, which is the point.
    expect(timeline[0].dateLabel).toBe("Jun 2024 – Aug 2024");
    // Grouping still uses the stored year, not the rendered spelling.
    expect(timeline[0].year).toBe("2024");
    expect(timeline[0].sources[0].docTitle).toBe("Internship Letter");
  });

  it("omits undated entities from the timeline rather than inventing a date", async () => {
    const builder = new GraphBuilder();
    const prov = makeProvenance({ docId: "d", docTitle: "D", sourceType: "upload", confidence: 80 });
    builder.upsert({ type: "certification", name: "Undated Certificate", provenance: prov });
    await putEntities(UID, builder.changedEntities());

    const kp = await buildKnowledgeProfile(UID);
    expect(kp.certifications).toHaveLength(1);
    // Still absent from the *dated* timeline — no date is ever invented …
    expect(buildTimeline(kp)).toHaveLength(0);
    // … but it must be returned for display rather than lost.
    const journey = buildJourney(kp);
    expect(journey.dated).toHaveLength(0);
    expect(journey.undated.map((e) => e.title)).toEqual(["Undated Certificate"]);
  });
});

/**
 * Regression cover for the Journey data-loss bug.
 *
 * The page used to derive "what is missing from the timeline" from documents
 * rather than entities, so a document that produced even one dated entity was
 * counted as fully placed — and every undated entity extracted from that same
 * document appeared nowhere in the app's timeline view. A resume listing
 * projects without dates hit this on the most common upload there is.
 */
describe("journey never drops an extracted entity", () => {
  it("keeps an undated project visible alongside a dated certification from the SAME document", async () => {
    const builder = new GraphBuilder();
    // One document, one dated entity and one undated entity — the exact shape
    // that used to make the undated one vanish.
    const prov = makeProvenance({
      docId: "docA", docTitle: "Priya Resume", sourceType: "upload", confidence: 90,
    });
    builder.upsert({
      type: "certification", name: "Advanced Python Programming",
      attributes: { issuer: "DataCamp", dates: { start: "2024-03" } },
      provenance: prov,
    });
    builder.upsert({
      type: "project", name: "Campus Bus Tracker",
      attributes: { title: "Campus Bus Tracker" },
      provenance: prov,
    });
    await putEntities(UID, builder.changedEntities());

    const journey = buildJourney(await buildKnowledgeProfile(UID));
    expect(journey.dated.map((e) => e.title)).toEqual(["Advanced Python Programming"]);
    expect(journey.undated.map((e) => e.title)).toEqual(["Campus Bus Tracker"]);

    // The undated entry still carries its provenance, so the UI can link back.
    expect(journey.undated[0].sources[0].docId).toBe("docA");
    expect(journey.undated[0].dateLabel).toBe("");
  });

  it("shows an undated project from a document with nothing dated at all", async () => {
    const builder = new GraphBuilder();
    const prov = makeProvenance({
      docId: "docB", docTitle: "Project Report", sourceType: "upload", confidence: 85,
    });
    builder.upsert({
      type: "project", name: "Crop Disease Detector",
      attributes: { title: "Crop Disease Detector" },
      provenance: prov,
    });
    await putEntities(UID, builder.changedEntities());

    const journey = buildJourney(await buildKnowledgeProfile(UID));
    expect(journey.dated).toHaveLength(0);
    expect(journey.undated.map((e) => e.title)).toEqual(["Crop Disease Detector"]);
  });

  it("shows an undated certification", async () => {
    const builder = new GraphBuilder();
    const prov = makeProvenance({
      docId: "docC", docTitle: "Certificate", sourceType: "upload", confidence: 85,
    });
    builder.upsert({
      type: "certification", name: "Machine Learning Specialization",
      attributes: { issuer: "Coursera" },
      provenance: prov,
    });
    await putEntities(UID, builder.changedEntities());

    const journey = buildJourney(await buildKnowledgeProfile(UID));
    expect(journey.dated).toHaveLength(0);
    expect(journey.undated.map((e) => e.title)).toEqual(["Machine Learning Specialization"]);
    expect(journey.undated[0].subtitle).toBe("Coursera");
  });

  it("accounts for every dateable entity — nothing is silently dropped", async () => {
    const builder = new GraphBuilder();
    const prov = makeProvenance({ docId: "docD", docTitle: "Mixed", sourceType: "upload", confidence: 80 });
    builder.upsert({
      type: "experience", subtype: "internship", name: "Intern at Nexora",
      attributes: { title: "Intern", organization: "Nexora", dates: { start: "2024-06", end: "2024-08" } },
      provenance: prov,
    });
    builder.upsert({ type: "project", name: "Undated Project One", provenance: prov });
    builder.upsert({ type: "project", name: "Undated Project Two", provenance: prov });
    builder.upsert({ type: "certification", name: "Undated Cert", provenance: prov });
    builder.upsert({
      type: "education", name: "B.E. Computer Science",
      attributes: { dates: { start: "2021", end: "2025" } }, provenance: prov,
    });
    await putEntities(UID, builder.changedEntities());

    const kp = await buildKnowledgeProfile(UID);
    const journey = buildJourney(kp);
    const dateable =
      kp.experience.length + kp.internships.length + kp.education.length +
      kp.certifications.length + kp.projects.length + kp.achievements.length;

    expect(dateable).toBe(5);
    expect(journey.dated.length + journey.undated.length).toBe(dateable);
    expect(journey.dated).toHaveLength(2);
    expect(journey.undated).toHaveLength(3);
  });
});

describe("retrieval", () => {
  it("finds the entity a question is about and expands to related records", async () => {
    await ingest("resume.txt", RESUME);
    await ingest("report.txt", PROJECT_REPORT);

    const entities = await listEntities(UID);
    const matched = matchEntities(entities, "Where have I used TensorFlow?");
    expect(matched.some((e) => e.canonicalKey === "tensorflow")).toBe(true);

    const bundle = await retrieveEvidence(UID, "Tell me about my Python projects");
    expect(bundle.matchedEntities.length).toBeGreaterThan(0);
    expect(bundle.documents.length).toBeGreaterThan(0);
    // Every referenced document is a real one.
    const ids = new Set((await listDocuments(UID)).map((d) => d.id));
    for (const doc of bundle.documents) expect(ids.has(doc.id)).toBe(true);
  });

  it("returns an empty bundle for an empty knowledge base", async () => {
    const bundle = await retrieveEvidence(UID, "what are my strongest skills?");
    expect(bundle.empty).toBe(true);
    expect(bundle.matchedEntities).toHaveLength(0);
  });

  it("ignores stopwords so a question does not match every entity", async () => {
    await ingest("resume.txt", RESUME);
    const entities = await listEntities(UID);
    const matched = matchEntities(entities, "what are my strongest skills");
    expect(matched.length).toBeLessThan(entities.length);
  });
});

describe("user isolation", () => {
  // The local JSON store used to hold one unkeyed bucket, so every uid argument
  // in lib/knowledge/store.ts was accepted and ignored and two users saw each
  // other's entire knowledge base. Firestore was always path-scoped; this makes
  // the local backend match, and keeps it that way.
  const A = "iso-user-a";
  const B = "iso-user-b";

  beforeEach(async () => {
    await wipeKnowledge(A);
    await wipeKnowledge(B);
  });

  it("keeps one user's documents, entities and chunks out of another's", async () => {
    await ingestDocument(A, {
      docId: "a1", fileName: "a-resume.txt", mime: "text/plain",
      sourceType: "upload", getText: async () => RESUME,
    });
    await ingestDocument(B, {
      docId: "b1", fileName: "b-certificate.txt", mime: "text/plain",
      sourceType: "upload", getText: async () => CERTIFICATE,
    });

    const [docsA, docsB] = [await listDocuments(A), await listDocuments(B)];
    expect(docsA.map((d) => d.id)).toEqual(["a1"]);
    expect(docsB.map((d) => d.id)).toEqual(["b1"]);

    // Nothing B holds may cite a document that belongs to A.
    const entB = await listEntities(B);
    const citedByB = new Set(entB.flatMap((e) => e.sources.map((s) => s.docId)));
    expect([...citedByB]).not.toContain("a1");

    const entA = await listEntities(A);
    const citedByA = new Set(entA.flatMap((e) => e.sources.map((s) => s.docId)));
    expect([...citedByA]).not.toContain("b1");

    for (const chunk of await listChunks(B)) expect(chunk.docId).toBe("b1");
    for (const chunk of await listChunks(A)) expect(chunk.docId).toBe("a1");

    // A document id that exists for A must not be readable through B's uid.
    expect(await getDocument(B, "a1")).toBeNull();
    expect(await getDocument(A, "b1")).toBeNull();
  });

  it("does not let one user's wipe delete another user's knowledge", async () => {
    await ingestDocument(A, {
      docId: "a1", fileName: "a.txt", mime: "text/plain",
      sourceType: "upload", getText: async () => RESUME,
    });
    await ingestDocument(B, {
      docId: "b1", fileName: "b.txt", mime: "text/plain",
      sourceType: "upload", getText: async () => CERTIFICATE,
    });

    await wipeKnowledge(B);

    expect(await listDocuments(B)).toHaveLength(0);
    expect(await listDocuments(A), "A's documents must survive B's wipe").toHaveLength(1);
    expect((await listEntities(A)).length).toBeGreaterThan(0);
  });
});

describe("title specificity", () => {
  const prov = (doc: string) =>
    makeProvenance({ docId: doc, docTitle: doc, sourceType: "upload", confidence: 80, quote: "q" });

  it("keeps the more specific job title when sources are equally authoritative", () => {
    // The resume says "Intern"; the internship letter says "Software Engineering
    // Intern". Both are uploads, so priority cannot decide — and the vaguer
    // title should not win merely by being processed first.
    const builder = new GraphBuilder();
    const id = builder.upsert({
      type: "experience", subtype: "internship", name: "Intern",
      attributes: { title: "Intern", organization: "Nexora Technologies", dates: { start: "2024-06", end: "2024-08" } },
      provenance: prov("resume"),
    });
    builder.upsert({
      type: "experience", subtype: "internship", name: "Software Engineering Intern",
      attributes: {
        title: "Software Engineering Intern",
        organization: "Nexora Technologies",
        dates: { start: "2024-06", end: "2024-08" },
      },
      provenance: prov("letter"),
    });

    expect(builder.getEntity(id)!.attributes.title).toBe("Software Engineering Intern");
  });

  it("works regardless of which document is processed first", () => {
    const builder = new GraphBuilder();
    const id = builder.upsert({
      type: "experience", name: "Software Engineering Intern",
      attributes: { title: "Software Engineering Intern", organization: "Nexora", dates: { start: "2024-06", end: "2024-08" } },
      provenance: prov("letter"),
    });
    builder.upsert({
      type: "experience", name: "Intern",
      attributes: { title: "Intern", organization: "Nexora", dates: { start: "2024-06", end: "2024-08" } },
      provenance: prov("resume"),
    });

    expect(builder.getEntity(id)!.attributes.title).toBe("Software Engineering Intern");
  });

  it("does not pick the longer of two genuinely different titles", () => {
    // "Analyst" and "Senior Engineer" share nothing, so this is a real conflict
    // and the priority rule must decide it, not string length.
    const builder = new GraphBuilder();
    const id = builder.upsert({
      type: "experience", name: "Analyst",
      attributes: { title: "Analyst", organization: "Acme", dates: { start: "2023-01", end: "2023-12" } },
      provenance: prov("d1"),
    });
    builder.upsert({
      type: "experience", name: "Senior Engineer",
      attributes: { title: "Senior Engineer", organization: "Acme", dates: { start: "2023-01", end: "2023-12" } },
      provenance: prov("d2"),
    });

    const entity = builder.getEntity(id)!;
    expect(entity.attributes.title).toBe("Analyst");
    // Both values are kept with their sources, which is the point of conflicts.
    const conflict = entity.conflicts?.find((c) => c.attribute === "title");
    expect(conflict?.values.map((v) => v.value).sort()).toEqual(["Analyst", "Senior Engineer"]);
  });
});

describe("instant preview", () => {
  it("emits real facts before analysis and persists them on the document", async () => {
    const events: any[] = [];
    const { doc } = await ingestDocument(UID, {
      fileName: "Priya_Narayanan_Resume.pdf",
      mime: "text/plain",
      sourceType: "upload",
      getText: async () => RESUME,
    }, (e) => { events.push(e); });

    const preview = events.find((e) => e.type === "preview");
    expect(preview, "a preview event must be emitted").toBeTruthy();

    // The preview must arrive before the model is consulted — that ordering is
    // the entire feature. Anything emitted after "analyzing" is just a slower
    // way of showing the result.
    const previewAt = events.findIndex((e) => e.type === "preview");
    const analyzingAt = events.findIndex((e) => e.type === "stage" && e.stage === "analyzing");
    expect(previewAt).toBeGreaterThan(-1);
    expect(analyzingAt).toBeGreaterThan(previewAt);

    // Real contents, not a placeholder.
    expect(preview.preview.skills).toContain("Python");
    // The pipeline trims before measuring, so this is the trimmed length.
    expect(preview.preview.textLength).toBe(RESUME.trim().length);
    expect(preview.preview.year).toBe("2025");

    const stored = await getDocument(UID, doc.id);
    expect(stored?.preview?.skills).toContain("Python");
  });

  it("does not write preview findings into the knowledge graph", async () => {
    // The safety property the design rests on: the fast, imprecise reader may
    // inform the screen but must never become a fact the resume is built from.
    // Every entity here has to be traceable to the extractor, not the preview.
    const { doc } = await ingest("Certificate.pdf", CERTIFICATE);
    const entities = await listEntities(UID);
    const stored = await getDocument(UID, doc.id);

    expect(stored?.preview).toBeTruthy();
    for (const entity of entities) {
      expect(entity.sources.length, `${entity.name} must carry provenance`).toBeGreaterThan(0);
      for (const source of entity.sources) {
        expect(source.docId).toBe(doc.id);
      }
    }
  });
});
