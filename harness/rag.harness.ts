/**
 * Does RAG answer from the user's own documents, and only theirs?
 *
 * Source-code review cannot answer this. Retrieval either surfaces the right
 * evidence for a real question or it does not, and the only way to find out is
 * to ingest real documents and ask. So this seeds two users with *different*
 * careers, asks user A the questions a real user would ask, and prints the
 * answer, its sources and its grounding verdict.
 *
 * User B exists to make leakage visible: B's employer, technologies and
 * certifications are chosen to be things A has never touched, so any one of
 * them appearing in an answer to A is a failure that reads as a failure rather
 * than as a plausible sentence.
 */
import { describe, it, expect } from "vitest";

import { RESUME, CERTIFICATE, INTERNSHIP_LETTER, PROJECT_REPORT } from "../tests/fixtures";
import { ingestDocument, type IngestInput } from "../lib/knowledge/pipeline";
import { wipeKnowledge } from "../lib/knowledge/store";
import { ragChat } from "../lib/rag";
import { isAdminConfigured } from "../lib/firebaseAdmin";

if (isAdminConfigured()) {
  throw new Error("Run with harness/vitest.profile.config.ts — refusing to seed a live Firestore.");
}

const A = "rag-harness-a";
const B = "rag-harness-b";

/** User B's career shares nothing with user A's, so any overlap is leakage. */
const B_RESUME = `MARCUS OKONKWO
marcus.okonkwo@example.com | Lagos, Nigeria

TECHNICAL SKILLS
Ruby, Elixir, Phoenix, Cassandra, Kafka

EXPERIENCE
Backend Engineer, Zephyr Maritime Logistics
March 2022 - Present
- Designed an event pipeline in Elixir handling vessel telemetry
- Migrated the manifest store to Cassandra

CERTIFICATIONS
Certified Kafka Developer, Confluent, June 2023
`;

const A_DOCS = [
  { fileName: "Priya_Narayanan_Resume.pdf", text: RESUME },
  { fileName: "ML_Specialization_Certificate.pdf", text: CERTIFICATE },
  { fileName: "Nexora_Internship_Letter.pdf", text: INTERNSHIP_LETTER },
  { fileName: "Crop_Disease_Detector_Report.pdf", text: PROJECT_REPORT },
];

/** Terms that exist only in user B's documents. */
const B_ONLY = ["Elixir", "Phoenix", "Cassandra", "Kafka", "Zephyr", "Marcus", "Okonkwo", "Confluent"];

const QUESTIONS = [
  "What are my strongest technical skills?",
  "What projects have I built?",
  "Which projects use Python?",
  "What certifications do I have?",
  "What did I work on during my internship?",
  "What technologies appear across my projects?",
  "What evidence supports my machine learning skills?",
];

/** A question the documents genuinely cannot answer. */
const UNANSWERABLE = "What was my salary at Goldman Sachs?";

async function seed(uid: string, docs: { fileName: string; text: string }[]) {
  await wipeKnowledge(uid).catch(() => {});
  for (let i = 0; i < docs.length; i++) {
    const input: IngestInput = {
      docId: `${uid}_${i}`,
      fileName: docs[i].fileName,
      mime: "text/plain",
      sourceType: "upload",
      getText: async () => docs[i].text,
    };
    await ingestDocument(uid, input);
  }
}

describe("RAG over real ingested documents", () => {
  it("answers real questions from the user's own evidence, and only theirs", async () => {
    await seed(A, A_DOCS);
    await seed(B, [{ fileName: "Marcus_Okonkwo_Resume.pdf", text: B_RESUME }]);

    const leaks: string[] = [];
    const ungrounded: string[] = [];
    const sourceless: string[] = [];

    for (const question of QUESTIONS) {
      const answer = await ragChat(question, A);
      console.log(`\n──────────────────────────────────────────────────────────`);
      console.log(`Q: ${question}`);
      console.log(`A: ${answer.answer.replace(/\n/g, "\n   ")}`);
      console.log(
        `   grounded=${answer.grounded}  sources=[${answer.sources.map((s) => `${s.title} ${s.score}%`).join(", ")}]`,
      );

      const hit = B_ONLY.filter((t) => new RegExp(`\\b${t}\\b`, "i").test(answer.answer));
      if (hit.length) leaks.push(`${question} → leaked ${hit.join(", ")}`);
      if (!answer.grounded) ungrounded.push(`${question} → ${(answer.unverified ?? []).join(", ")}`);
      if (!answer.sources.length) sourceless.push(question);
    }

    console.log(`\n──────────────────────────────────────────────────────────`);
    console.log(`Q: ${UNANSWERABLE}`);
    const refusal = await ragChat(UNANSWERABLE, A);
    console.log(`A: ${refusal.answer.replace(/\n/g, "\n   ")}`);
    console.log(`   sources=${refusal.sources.length}`);

    console.log(`\n════════ SUMMARY ════════`);
    console.log(`  cross-user leaks: ${leaks.length ? leaks.join(" | ") : "none"}`);
    console.log(`  ungrounded answers: ${ungrounded.length ? ungrounded.join(" | ") : "none"}`);
    console.log(`  answers with no cited source: ${sourceless.length ? sourceless.join(" | ") : "none"}`);
    console.log("");

    // The properties that must hold regardless of how the model phrases things.
    expect(leaks, "user B's data reached user A's answers").toEqual([]);
    expect(ungrounded, "an answer asserted something the evidence does not support").toEqual([]);

    // A question with no supporting evidence must say so rather than guess.
    expect(refusal.answer).toMatch(/don't|do not|no |not have|couldn't find|isn't|not enough/i);
    // Echoing the question back is good UX, so the name may appear. What must
    // not appear is an *answer* to it: no salary figure, no claim of
    // employment, and nothing cited as though it were evidence.
    expect(refusal.sources).toEqual([]);
    expect(refusal.answer).not.toMatch(/(?:you worked|you were employed|salary was|you earned)/i);
    expect(refusal.answer).not.toMatch(/[$₹£€]\s?\d|\d{2,}[,.]?\d*\s*(?:lakh|per annum|LPA)/i);

    await wipeKnowledge(A).catch(() => {});
    await wipeKnowledge(B).catch(() => {});
  });
});
