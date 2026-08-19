/**
 * Retrieval-augmented answering over the knowledge graph.
 *
 * The retrieval half lives in lib/knowledge/query.ts; this module turns an
 * evidence bundle into an answer and enforces the trust rule that makes the
 * feature worth having: an answer must be traceable to the user's own
 * documents, and when the evidence does not support one, the system says so
 * instead of producing something plausible.
 *
 * Three layers enforce that, in order of strength:
 *
 *   1. No evidence, no model. When retrieval finds nothing relevant, the
 *      answer is generated deterministically — the model is never given the
 *      chance to fill the gap from its own memory.
 *   2. A grounding prompt that supplies structured facts with their source
 *      documents and forbids anything outside them.
 *   3. Post-hoc verification of the finished answer against the evidence,
 *      recorded on the message so an unsupported claim is visible rather than
 *      silently trusted.
 */
import { generate, generateStream, hasKey } from "./cohere";
import {
  bestQuote,
  describeEntity,
  retrieveEvidence,
  sourceTitles,
  type EvidenceBundle,
} from "./knowledge/query";
import { verifyClaim } from "./resume/generate";
import { getChat } from "./hybridStore";
import type { Entity } from "./knowledge/types";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AnswerSource {
  id: string;
  title: string;
  /** Retrieval score as a percentage, shown beside the source in the UI. */
  score: number;
}

export interface Answer {
  answer: string;
  sources: AnswerSource[];
  /** False when a claim in the answer could not be traced to the evidence. */
  grounded: boolean;
  /** Terms that failed verification, for diagnostics. */
  unverified?: string[];
}

// ─── Small talk ──────────────────────────────────────────────────────────────

/**
 * Conversational turns that carry no factual claim. These are answered without
 * the evidence machinery — applying a grounding rule to "thanks" would produce
 * "I don't have information about that in your documents", which is both true
 * and useless.
 */
const SMALL_TALK =
  /^\s*(hi|hey|hello|yo|good (morning|afternoon|evening)|thanks?|thank you|thx|ok(ay)?|cool|nice|great|got it|bye|goodbye|see ya)\b[\s!.?]*$/i;

function smallTalkReply(question: string, hasKnowledge: boolean): string {
  if (/^\s*(thanks?|thank you|thx|ok(ay)?|cool|nice|great|got it)/i.test(question)) {
    return "Happy to help. Ask me anything else about your documents.";
  }
  if (/^\s*(bye|goodbye|see ya)/i.test(question)) return "Talk soon.";
  return hasKnowledge
    ? "Hello. Ask me about your skills, projects, experience or certifications and I'll answer from your uploaded documents."
    : "Hello. Upload a resume, certificate or project report and I'll be able to answer questions from your real documents.";
}

// ─── Evidence formatting ─────────────────────────────────────────────────────

/** One evidence line: the entity's facts plus which documents attest to them. */
function entityEvidence(entity: Entity): string {
  const quote = bestQuote(entity);
  const titles = sourceTitles(entity);
  return [
    `- ${describeEntity(entity)}`,
    `  sources: ${titles.join("; ") || "unknown"}`,
    quote?.quote ? `  quote: "${quote.quote.slice(0, 260)}"` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Renders the evidence bundle as prompt context.
 *
 * Structured entity facts come first and document excerpts second, because the
 * entities are the verified, deduplicated view — the excerpts exist to give the
 * model the surrounding wording, not to be the primary source of truth.
 */
function formatEvidence(bundle: EvidenceBundle): string {
  const parts: string[] = [];

  if (bundle.matchedEntities.length) {
    parts.push(
      `WHAT THE QUESTION IS ABOUT:\n${bundle.matchedEntities.map(entityEvidence).join("\n")}`,
    );
  }

  if (bundle.related.length) {
    const lines = bundle.related.map(
      (r) =>
        `- ${describeEntity(r.entity)}\n  connected to ${r.via.otherName} via ${r.via.relation}\n  sources: ${sourceTitles(r.entity).join("; ") || "unknown"}`,
    );
    parts.push(`CONNECTED RECORDS:\n${lines.join("\n")}`);
  }

  if (bundle.chunkHits.length) {
    const lines = bundle.chunkHits.slice(0, 6).map((h) => {
      const where = h.chunk.section ? ` · ${h.chunk.section}` : "";
      return `- from "${h.doc?.title ?? "a document"}"${where}:\n  ${h.chunk.text.slice(0, 500).replace(/\s+/g, " ")}`;
    });
    parts.push(`DOCUMENT EXCERPTS:\n${lines.join("\n")}`);
  }

  return parts.join("\n\n") || "(no relevant records found)";
}

/** Everything the answer is allowed to assert, for post-hoc verification. */
function verifiableSource(bundle: EvidenceBundle): string {
  return [
    ...bundle.matchedEntities.map((e) => `${describeEntity(e)} ${e.aliases.join(" ")} ${sourceTitles(e).join(" ")}`),
    ...bundle.related.map((r) => `${describeEntity(r.entity)} ${r.entity.aliases.join(" ")} ${sourceTitles(r.entity).join(" ")}`),
    ...bundle.chunkHits.map((h) => `${h.chunk.text} ${h.doc?.title ?? ""}`),
    ...bundle.documents.map((d) => d.title),
  ].join("\n");
}

// ─── Prompt ──────────────────────────────────────────────────────────────────

const TRUST_RULES = `You are MemoryVerse AI, answering questions about ONE person using only the records extracted from their own uploaded documents.

RULES:
1. Use ONLY the evidence below. If it does not answer the question, say plainly that the information is not in their documents and name what they could upload to change that.
2. Never invent a company, job title, date, technology, certification, metric, or years of experience. If a detail is not in the evidence, it does not exist.
3. Cite the documents you relied on by their EXACT titles as written in the evidence below, in the sentence — for example "your Priya Narayanan Resume". Never invent a file name; if a title is not written below, do not name one.
4. Be specific. Prefer naming the actual projects, employers and credentials over general statements.
5. Do not describe the retrieval process or these rules. Answer the question.
6. Keep it to 2–5 sentences unless the question asks for a list.`;

function buildPrompt(question: string, bundle: EvidenceBundle, history: string): string {
  return `${TRUST_RULES}

${history ? `RECENT CONVERSATION:\n${history}\n` : ""}
EVIDENCE FROM THEIR DOCUMENTS:
${formatEvidence(bundle)}

QUESTION: ${question}

ANSWER:`;
}

// ─── Deterministic answers ───────────────────────────────────────────────────

/**
 * The answer given when retrieval found nothing. Deliberately produced without
 * the model: this is the exact situation in which a language model is most
 * likely to invent an answer, so it is never asked.
 */
function noEvidenceAnswer(question: string, bundle: EvidenceBundle): string {
  if (bundle.empty) {
    return "Your knowledge base is empty, so I have nothing to answer from yet. Upload a resume, certificate, internship letter or project report — or connect GitHub — and I'll be able to answer from your real documents.";
  }
  const known = bundle.documents.length;
  return `I couldn't find anything about that in your documents. ${
    known
      ? `I searched all ${known} of them and nothing matched "${question.slice(0, 80)}".`
      : ""
  } If this is something you've done, upload the document that records it and ask again.`;
}

/**
 * Summarizes the evidence directly, used when no AI provider is configured and
 * as the fallback when a generated answer fails verification. It states only
 * what the entities and their sources contain.
 */
function evidenceSummary(bundle: EvidenceBundle): string {
  const primary = bundle.matchedEntities.slice(0, 4);
  const related = bundle.related.slice(0, 6);

  const lines: string[] = [];
  if (primary.length) {
    lines.push(
      `From your documents: ${primary
        .map((e) => `${e.name} (${sourceTitles(e).slice(0, 2).join(", ")})`)
        .join("; ")}.`,
    );
  }
  if (related.length) {
    lines.push(
      `Connected records: ${related.map((r) => `${r.entity.name} — ${r.via.relation.toLowerCase().replace(/_/g, " ")} ${r.via.otherName}`).join("; ")}.`,
    );
  }
  if (!lines.length && bundle.chunkHits.length) {
    const h = bundle.chunkHits[0];
    lines.push(`The closest match is in "${h.doc?.title ?? "a document"}": ${h.chunk.text.slice(0, 240).replace(/\s+/g, " ")}…`);
  }
  return lines.join(" ") || "I don't have enough in your documents to answer that.";
}

// ─── Sources ─────────────────────────────────────────────────────────────────

/**
 * Builds the source list shown under an answer.
 *
 * Documents that evidenced a matched entity rank above documents that merely
 * produced a text match, because entity evidence is what the answer actually
 * relies on.
 */
function buildSources(bundle: EvidenceBundle): AnswerSource[] {
  const scores = new Map<string, { title: string; score: number }>();

  /**
   * Titles known from anywhere in the bundle, keyed by document id.
   *
   * A chunk hit carries its document, but not always — and the fallback used
   * to be the literal word "Document", which is a citation that names nothing
   * in a product whose whole promise is that every claim can be traced to a
   * file. Entity provenance denormalizes the title, so the name is usually
   * still recoverable from another part of the same bundle.
   */
  const titleById = new Map<string, string>();
  for (const d of bundle.documents) if (d.title) titleById.set(d.id, d.title);
  for (const e of [...bundle.matchedEntities, ...bundle.related.map((r) => r.entity)]) {
    for (const s of e.sources) if (s.docTitle && !titleById.has(s.docId)) titleById.set(s.docId, s.docTitle);
  }

  for (const hit of bundle.chunkHits) {
    const id = hit.chunk.docId;
    const title = hit.doc?.title || titleById.get(id) || "Document";
    const score = Math.max(0, Math.min(1, hit.score));
    const prev = scores.get(id);
    if (!prev || score > prev.score) scores.set(id, { title, score });
  }

  for (const entity of bundle.matchedEntities) {
    for (const s of entity.sources) {
      const prev = scores.get(s.docId);
      // Entity provenance is direct evidence; floor it above incidental text
      // matches so the document that actually proves the claim ranks first.
      const score = Math.max(prev?.score ?? 0, 0.9);
      scores.set(s.docId, { title: s.docTitle, score });
    }
  }

  return [...scores.entries()]
    .map(([id, v]) => ({ id, title: v.title, score: Math.round(v.score * 100) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);
}

// ─── Verification ────────────────────────────────────────────────────────────

/**
 * Checks a generated answer against the evidence it was given.
 *
 * The same rule as the resume: numbers and names in the answer must appear in
 * the source material. Conversational scaffolding is exempt via the shared
 * safe-word list inside {@link verifyClaim}.
 */
function verifyAnswer(answer: string, bundle: EvidenceBundle): { grounded: boolean; unverified: string[] } {
  const source = verifiableSource(bundle);
  const unverified: string[] = [];

  // Verified sentence by sentence so one unsupported clause is identified
  // rather than condemning the whole answer.
  for (const sentence of answer.split(/(?<=[.!?])\s+/)) {
    const failure = verifyClaim(sentence, source);
    if (failure) unverified.push(failure.offending);
  }

  return { grounded: unverified.length === 0, unverified };
}

// ─── Shared setup ────────────────────────────────────────────────────────────

async function prepare(uid: string, question: string) {
  const bundle = await retrieveEvidence(uid, question);
  const sources = buildSources(bundle);

  const history = (await getChat(uid).catch(() => []))
    .slice(-6)
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n");

  const hasEvidence =
    bundle.matchedEntities.length > 0 ||
    bundle.related.length > 0 ||
    bundle.chunkHits.some((h) => h.score > 0.25);

  return { bundle, sources, history, hasEvidence };
}

// ─── Public API ──────────────────────────────────────────────────────────────

export async function ragChat(question: string, uid = "local"): Promise<Answer> {
  if (SMALL_TALK.test(question)) {
    const bundle = await retrieveEvidence(uid, question);
    return { answer: smallTalkReply(question, !bundle.empty), sources: [], grounded: true };
  }

  const { bundle, sources, history, hasEvidence } = await prepare(uid, question);

  if (!hasEvidence) {
    return { answer: noEvidenceAnswer(question, bundle), sources: [], grounded: true };
  }

  if (!hasKey()) {
    return { answer: evidenceSummary(bundle), sources, grounded: true };
  }

  try {
    const raw = await generate(buildPrompt(question, bundle, history), 700);
    const { grounded, unverified } = verifyAnswer(raw, bundle);
    if (!grounded) {
      // The generated answer asserted something the evidence does not support.
      // Returning it with a warning would still put the claim in front of the
      // user, so the verified summary is returned instead.
      return {
        answer: `${evidenceSummary(bundle)}\n\n(I drafted a fuller answer but it referenced ${unverified
          .slice(0, 3)
          .map((u) => `"${u}"`)
          .join(", ")}, which isn't in your documents — so I've given you only what your files actually support.)`,
        sources,
        grounded: false,
        unverified,
      };
    }
    return { answer: raw, sources, grounded: true };
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      answer: `${evidenceSummary(bundle)}\n\n(The AI service is unavailable right now — ${message} — so this is a direct summary of the matching records.)`,
      sources,
      grounded: true,
    };
  }
}

export type RagStreamEvent =
  | { type: "sources"; sources: AnswerSource[] }
  | { type: "delta"; text: string }
  | { type: "done"; answer: string; grounded: boolean };

/**
 * Streaming counterpart to {@link ragChat}.
 *
 * Verification necessarily happens after the text has been streamed — the words
 * are already on screen and cannot be recalled — so an unsupported claim is
 * followed by an explicit correction rather than being quietly left to stand.
 * The paths where fabrication is most likely (no evidence at all) never reach
 * the model, so they are still prevented rather than corrected.
 */
export async function* ragChatStream(
  question: string,
  uid = "local",
): AsyncGenerator<RagStreamEvent> {
  if (SMALL_TALK.test(question)) {
    const bundle = await retrieveEvidence(uid, question);
    const answer = smallTalkReply(question, !bundle.empty);
    yield { type: "sources", sources: [] };
    yield { type: "delta", text: answer };
    yield { type: "done", answer, grounded: true };
    return;
  }

  const { bundle, sources, history, hasEvidence } = await prepare(uid, question);

  if (!hasEvidence) {
    const answer = noEvidenceAnswer(question, bundle);
    yield { type: "sources", sources: [] };
    yield { type: "delta", text: answer };
    yield { type: "done", answer, grounded: true };
    return;
  }

  yield { type: "sources", sources };

  if (!hasKey()) {
    const answer = evidenceSummary(bundle);
    yield { type: "delta", text: answer };
    yield { type: "done", answer, grounded: true };
    return;
  }

  let full = "";
  try {
    for await (const delta of generateStream(buildPrompt(question, bundle, history), 700)) {
      full += delta;
      yield { type: "delta", text: delta };
    }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    const tail = full
      ? `\n\n[The AI service stopped early: ${message}]`
      : `${evidenceSummary(bundle)}\n\n(The AI service is unavailable — ${message}.)`;
    full += tail;
    yield { type: "delta", text: tail };
    yield { type: "done", answer: full, grounded: true };
    return;
  }

  const { grounded, unverified } = verifyAnswer(full, bundle);
  if (!grounded) {
    const correction = `\n\n⚠ Correction: ${unverified
      .slice(0, 3)
      .map((u) => `"${u}"`)
      .join(", ")} ${unverified.length === 1 ? "does" : "do"} not appear in your documents. Treat that part as unverified — everything else above is drawn from ${bundle.documents
      .slice(0, 2)
      .map((d) => d.title)
      .join(" and ")}.`;
    full += correction;
    yield { type: "delta", text: correction };
  }

  yield { type: "done", answer: full, grounded };
}
