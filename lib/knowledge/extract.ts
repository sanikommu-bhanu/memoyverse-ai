/**
 * Structured knowledge extraction.
 *
 * Turns a document's raw text into a validated {@link Extraction}: the discrete
 * skills, projects, roles, certifications and organizations it actually
 * contains, each carrying the verbatim sentence that justifies it.
 *
 * The model's output is treated as untrusted throughout. It is parsed against a
 * strict schema, retried with the validation errors fed back when it fails, and
 * then every quote is re-checked against the real document text so that items
 * the model invented are dropped before anything reaches the database.
 *
 * When no AI key is configured — or the API is down — a deterministic extractor
 * takes over. It finds genuinely less, but everything it finds is real: it
 * matches against a known vocabulary and quotes the line it matched on, so the
 * provenance chain holds either way.
 */
import { generate, hasKey, parseJSON } from "../cohere";
import {
  ExtractionSchema,
  filterUngrounded,
  validateExtraction,
  type Extraction,
} from "./schema";
import { canonicalizeSkill, dateToYear, isSoftSkill, normalizeDate } from "./normalize";
import { extractSharded, filterUncited, type ShardOutcome } from "./shards";
import type { DocumentKind } from "./types";

// ─── Document classification ─────────────────────────────────────────────────

/**
 * Cheap, deterministic pre-classification. Its only job is to pick which
 * extraction guidance to include in the prompt — the model still returns its
 * own `documentKind`, which wins. Getting this wrong costs prompt relevance,
 * not correctness.
 */
export function guessDocumentKind(text: string, fileName: string): DocumentKind {
  // Underscores and hyphens are word characters to a regex, so `\bresume\b`
  // does not match "priya_resume.pdf" — and underscore-separated names are the
  // norm for downloaded documents. Splitting them into spaces first is what
  // lets the filename contribute at all.
  const name = fileName.replace(/[_\-.]+/g, " ");
  const t = `${name} ${text.slice(0, 3000)}`.toLowerCase();
  // Ordered most-specific first, because the categories genuinely overlap in
  // real documents. An internship completion letter almost always contains
  // "this is to certify that", so testing for a certificate first would
  // misclassify every one of them — and a certificate's guidance tells the
  // extractor not to look for a role, dates or responsibilities.
  if (/\bgithub repository\b|\brepository:\s/.test(t)) return "repository";
  if (/curriculum vitae|\bresume\b|\bcv\b/.test(t)) return "resume";
  if (/internship (letter|certificate|completion|program)|completion of .{0,30}internship|has completed .{0,40}internship/.test(t))
    return "internship_letter";
  if (/offer letter|we are pleased to offer|letter of appointment/.test(t)) return "offer_letter";
  if (/letter of recommendation|to whom it may concern|\bi recommend\b/.test(t))
    return "recommendation_letter";
  if (/transcript|grade sheet|marks statement|\bsemester\b.*\b(cgpa|sgpa|grade)\b/.test(t))
    return "transcript";
  if (/certificate of|has successfully completed|this is to certify|credential id/.test(t))
    return "certificate";
  if (/project report|literature review|methodology|conclusion and future/.test(t))
    return "project_report";
  if (/linkedin profile|profile summary/.test(t)) return "profile";
  return "other";
}

/** Extra instructions for what a given document type is expected to contain. */
const KIND_GUIDANCE: Record<DocumentKind, string> = {
  resume:
    "This is a resume. Expect contact details, a summary, several distinct skills, multiple projects, education entries, and work or internship experience. Extract EACH project and EACH role as its own item — never merge two jobs into one entry.",
  certificate:
    "This is a certificate. Extract the certificate title, the issuing organization, the credential id and url if printed, the completion date, and the specific skill or topic it certifies. Do NOT invent a project or a job from a certificate.",
  internship_letter:
    "This is an internship letter. Extract the company, the exact role title, the start and end dates, the responsibilities as separate highlights, and any technologies named. Classify the experience kind as \"internship\".",
  project_report:
    "This is a project report. Extract ONE project with its problem, solution, technologies, this person's own contribution, and the stated results. Do not turn the technologies into separate projects.",
  transcript:
    "This is an academic transcript. Extract the degree, field, institution, dates and grade. Course names are skills only when they name a real technical subject.",
  recommendation_letter:
    "This is a recommendation letter. Extract the organization, the person's role there, the dates, and skills the letter explicitly attests to.",
  offer_letter:
    "This is an offer letter. Extract the company, the role title, the start date and the location. Do not extract responsibilities that are not written down.",
  repository:
    "This is a source code repository summary. Extract it as ONE project. Its languages and topics are technologies. The README describes the problem and solution. Do not claim outcomes or metrics the README does not state.",
  profile:
    "This is a profile record from a connected account. Extract only the fields it literally contains.",
  other:
    "Extract whatever professional information this document genuinely contains. If it contains none, return empty arrays.",
};

// ─── Prompt ──────────────────────────────────────────────────────────────────

/** The exact JSON shape the model must return, mirroring {@link ExtractionSchema}. */
const OUTPUT_SHAPE = `{
  "documentKind": "resume|certificate|internship_letter|project_report|transcript|recommendation_letter|offer_letter|repository|profile|other",
  "title": "concise document title, max 8 words",
  "summary": "two sentences describing what this document represents for this person's career",
  "primaryYear": "YYYY",
  "person": { "name": "", "email": "", "phone": "", "location": "", "headline": "" },
  "skills": [{ "name": "Python", "kind": "technical|soft", "evidence": "verbatim quote", "confidence": 90 }],
  "technologies": [{ "name": "TensorFlow", "evidence": "verbatim quote", "confidence": 90 }],
  "projects": [{ "name": "", "description": "", "problem": "", "solution": "", "outcome": "", "contribution": "", "technologies": [], "skills": [], "organization": "", "startDate": "YYYY-MM", "endDate": "YYYY-MM", "url": "", "evidence": "verbatim quote", "confidence": 85 }],
  "experience": [{ "role": "", "organization": "", "kind": "work|internship|freelance|volunteer", "startDate": "YYYY-MM", "endDate": "YYYY-MM", "current": false, "location": "", "highlights": [], "technologies": [], "skills": [], "evidence": "verbatim quote", "confidence": 85 }],
  "education": [{ "degree": "", "field": "", "organization": "", "startDate": "YYYY", "endDate": "YYYY", "grade": "", "evidence": "verbatim quote", "confidence": 85 }],
  "certifications": [{ "name": "", "issuer": "", "issueDate": "YYYY-MM", "expiryDate": "", "credentialId": "", "credentialUrl": "", "skills": [], "evidence": "verbatim quote", "confidence": 90 }],
  "achievements": [{ "name": "", "awardedBy": "", "date": "YYYY", "description": "", "evidence": "verbatim quote", "confidence": 85 }],
  "organizations": [{ "name": "", "kind": "company|university|issuer|nonprofit", "evidence": "verbatim quote", "confidence": 90 }],
  "links": [{ "url": "", "kind": "github|linkedin|portfolio|credential|other", "label": "" }],
  "confidence": 85
}`;

const RULES = `HARD RULES — these decide whether the output is accepted:
1. "evidence" must be copied WORD FOR WORD from the document text. If you cannot copy a supporting quote, do not include the item at all.
2. Never invent companies, job titles, dates, metrics, credential ids, grades, or outcomes. Anything not written in the document must be omitted, not guessed.
3. Omit a field entirely rather than filling it with "", "N/A", "unknown", or a placeholder.
4. Dates must be "YYYY", "YYYY-MM", "YYYY-MM-DD", or "Present". Never approximate a date that is not stated.
5. Separate the entities. A certificate is a certification, not a project. An internship is experience, not education. A technology is not a project.
6. Extract each distinct item separately. Do not merge two jobs, two projects, or two certificates into one entry.
7. "skills" are capabilities (Python, Machine Learning, Communication). "technologies" are concrete tools, languages, frameworks and platforms. A name may legitimately appear in both.
8. Return ONLY the JSON object. No prose, no markdown fences.`;

export function buildExtractionPrompt(
  text: string,
  fileName: string,
  kind: DocumentKind,
  priorErrors?: string,
): string {
  const retryBlock = priorErrors
    ? `\nYour previous response was REJECTED by schema validation with these errors:\n${priorErrors}\nFix exactly these problems and return valid JSON.\n`
    : "";

  return `You are the extraction engine of a personal professional knowledge system. You convert one document into structured, verifiable data.

${KIND_GUIDANCE[kind]}

${RULES}
${retryBlock}
Return JSON matching this exact shape:
${OUTPUT_SHAPE}

File name: ${fileName}

Document text:
"""
${text}
"""`;
}

// ─── AI extraction ───────────────────────────────────────────────────────────

/** How much of a document is sent to the extractor. */
const EXTRACT_CHAR_LIMIT = 14000;
const EXTRACT_MAX_TOKENS = 3000;
const EXTRACT_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 3;

export interface ExtractionResult {
  extraction: Extraction;
  /** Which engine produced it — surfaced in the document record for honesty. */
  method: "ai" | "heuristic";
  /** How many model calls were needed. */
  attempts: number;
  /** Items removed because their evidence quote was not in the document. */
  dropped: Record<string, number>;
  /** Populated when the AI path failed entirely and the fallback was used. */
  aiError?: string;
  /**
   * Per-shard timings, present when the sharded extractor ran. This is what
   * makes "which part of analysis is slow" answerable without guessing — the
   * whole design is a bet that the slowest shard is much cheaper than the
   * single call it replaced, and this is the receipt.
   */
  shards?: ShardOutcome[];
}

/**
 * Runs the model, validating and retrying. Returns null when every attempt
 * fails so the caller can fall back rather than persisting garbage.
 */
async function aiExtract(
  text: string,
  fileName: string,
  kind: DocumentKind,
): Promise<{ extraction: Extraction; attempts: number } | { error: string; attempts: number }> {
  let priorErrors: string | undefined;
  let lastError = "extraction failed";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const raw = await generate(
        buildExtractionPrompt(text, fileName, kind, priorErrors),
        EXTRACT_MAX_TOKENS,
        { json: true, timeoutMs: EXTRACT_TIMEOUT_MS },
      );
      const parsed = parseJSON<unknown>(raw, null);
      if (!parsed) {
        priorErrors = "Response was not parseable JSON.";
        lastError = priorErrors;
        continue;
      }
      const outcome = validateExtraction(parsed);
      if (outcome.ok && outcome.data) return { extraction: outcome.data, attempts: attempt };
      priorErrors = outcome.errors;
      lastError = `schema validation failed: ${outcome.errors}`;
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e);
      // A transport failure is not something the model can fix by retrying the
      // same prompt with error feedback — but the API may simply be rate
      // limited, so we still allow the remaining attempts.
      priorErrors = undefined;
    }
  }
  return { error: lastError, attempts: MAX_ATTEMPTS };
}

// ─── Deterministic fallback extraction ───────────────────────────────────────

/**
 * Vocabulary for the no-AI path. Every term here is matched as a whole word
 * against the document, and the matching line becomes the evidence quote — so
 * fallback extractions are grounded in the same way AI ones are.
 */
export const SKILL_VOCAB = [
  "Python", "JavaScript", "TypeScript", "Java", "C++", "C#", "Go", "Rust", "Ruby", "PHP",
  "Swift", "Kotlin", "Scala", "R", "MATLAB", "SQL", "HTML", "CSS",
  "React", "React Native", "Next.js", "Vue.js", "Angular", "Svelte", "Node.js", "Express",
  "Django", "Flask", "FastAPI", "Spring Boot", "Laravel", ".NET", "Tailwind CSS", "Bootstrap",
  "TensorFlow", "PyTorch", "Keras", "Scikit-learn", "OpenCV", "Pandas", "NumPy", "Matplotlib",
  "Hugging Face", "LangChain", "Machine Learning", "Deep Learning", "Computer Vision",
  "Natural Language Processing", "Data Science", "Data Analysis", "Artificial Intelligence",
  "PostgreSQL", "MySQL", "MongoDB", "Redis", "SQLite", "Firebase", "Supabase", "Elasticsearch",
  "AWS", "Microsoft Azure", "Google Cloud Platform", "Docker", "Kubernetes", "Terraform",
  "Jenkins", "CI/CD", "Git", "GitHub", "GitLab", "Linux", "Bash",
  "REST APIs", "GraphQL", "gRPC", "Microservices", "Kafka", "RabbitMQ", "Spark", "Hadoop",
  "Figma", "Adobe Photoshop", "Adobe Illustrator", "UI/UX Design", "Blender", "Unity",
  "Tableau", "Power BI", "Excel", "Jupyter", "Selenium", "Jest", "Pytest", "Cypress",
  "Data Structures and Algorithms", "Object-Oriented Programming", "Agile", "Scrum",
  "Communication", "Teamwork", "Leadership", "Problem Solving", "Time Management",
  "Critical Thinking", "Collaboration", "Adaptability", "Public Speaking", "Mentoring",
];

/** Finds the line containing a term — the verbatim evidence for a match. */
function findEvidenceLine(text: string, term: string): string | undefined {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escaped}\\b`, "i");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length >= 3 && re.test(trimmed)) return trimmed.slice(0, 400);
  }
  // The term may straddle a line break; fall back to a window around the match.
  const idx = text.search(re);
  if (idx === -1) return undefined;
  return text.slice(Math.max(0, idx - 80), idx + 160).replace(/\s+/g, " ").trim();
}

const ORG_PATTERN =
  /\b([A-Z][\w&.'-]*(?:\s+[A-Z][\w&.'-]*){0,4})\s+(University|Institute|College|School|Academy|Technologies|Technology|Solutions|Systems|Labs|Laboratories|Software|Consulting|Corporation|Corp|Inc|Ltd|LLC|LLP|Pvt|Foundation)\b/g;

const EMAIL_PATTERN = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const PHONE_PATTERN = /(?:\+\d{1,3}[\s-]?)?(?:\(\d{2,4}\)[\s-]?)?\d{3,5}[\s-]?\d{3,5}(?:[\s-]?\d{2,4})?/;
const URL_PATTERN = /https?:\/\/[^\s<>"')\]]+/g;

/**
 * Rule-based extraction used when the AI path is unavailable. Finds less than
 * the model does and says so via `method: "heuristic"` — but every item it
 * returns is backed by a real line from the document.
 */
export function heuristicExtract(
  text: string,
  fileName: string,
  kind: DocumentKind,
): Extraction {
  const skills: Extraction["skills"] = [];
  const technologies: Extraction["technologies"] = [];

  for (const term of SKILL_VOCAB) {
    const evidence = findEvidenceLine(text, term);
    if (!evidence) continue;
    const soft = isSoftSkill(term);
    skills.push({
      name: canonicalizeSkill(term).display,
      kind: soft ? "soft" : "technical",
      evidence,
      confidence: 60,
    });
    if (!soft) technologies.push({ name: term, evidence, confidence: 60 });
  }

  const organizations: Extraction["organizations"] = [];
  const seenOrgs = new Set<string>();
  for (const match of text.matchAll(ORG_PATTERN)) {
    const name = match[0].trim();
    const key = name.toLowerCase();
    if (seenOrgs.has(key) || organizations.length >= 20) continue;
    seenOrgs.add(key);
    const evidence = findEvidenceLine(text, name.split(/\s+/).slice(0, 3).join(" ")) ?? name;
    const isUni = /University|Institute|College|School|Academy/i.test(match[2]);
    organizations.push({
      name,
      kind: isUni ? "university" : "company",
      evidence,
      confidence: 55,
    });
  }

  const links: Extraction["links"] = [];
  const seenLinks = new Set<string>();
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = match[0].replace(/[.,;)]+$/, "");
    if (seenLinks.has(url) || links.length >= 15) continue;
    seenLinks.add(url);
    links.push({
      url,
      kind: /github\.com/i.test(url)
        ? "github"
        : /linkedin\.com/i.test(url)
          ? "linkedin"
          : "other",
      label: undefined,
    });
  }

  const email = text.match(EMAIL_PATTERN)?.[0];
  // Only trust a phone match on a line that also says so — a bare digit run in
  // a document body is far more often an id, a score or a date than a number.
  const phoneLine = text
    .split(/\r?\n/)
    .find((l) => /(phone|mobile|contact|tel)\b/i.test(l) && PHONE_PATTERN.test(l));
  const phone = phoneLine?.match(PHONE_PATTERN)?.[0]?.trim();

  const years = [...text.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => m[0]);
  const primaryYear = years.sort().at(-1);

  const topSkills = skills.slice(0, 5).map((s) => s.name);
  const summary = topSkills.length
    ? `Document "${fileName}" contributing evidence for ${topSkills.join(", ")}. Processed without AI analysis, so only directly matched terms were extracted.`
    : `Document "${fileName}" stored without AI analysis. No known skills or organizations matched its text.`;

  return ExtractionSchema.parse({
    documentKind: kind,
    title: fileName.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").trim() || "Untitled document",
    summary,
    primaryYear,
    person: {
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
    },
    skills: skills.slice(0, 60),
    technologies: technologies.slice(0, 40),
    projects: [],
    experience: [],
    education: [],
    certifications: [],
    achievements: [],
    organizations,
    links,
    confidence: 55,
  });
}

// ─── Public entry point ──────────────────────────────────────────────────────

/**
 * Extracts structured knowledge from document text.
 *
 * Always returns something usable: a validated, evidence-checked AI extraction
 * when the model is available and cooperative, and a grounded heuristic
 * extraction otherwise. `method` records which one, so the UI and the docs
 * never imply AI analysis happened when it did not.
 */
export async function extractKnowledge(
  rawText: string,
  fileName: string,
): Promise<ExtractionResult> {
  const text = rawText.slice(0, EXTRACT_CHAR_LIMIT);
  const kind = guessDocumentKind(rawText, fileName);

  if (!hasKey()) {
    return {
      extraction: heuristicExtract(rawText, fileName, kind),
      method: "heuristic",
      attempts: 0,
      dropped: {},
      aiError: "No AI provider configured (COHERE_API_KEY is unset).",
    };
  }

  // The sharded extractor is the default path. `EXTRACT_MODE=single` restores
  // the original one-call behaviour, which is kept because it is the reference
  // implementation the sharded one is measured against — and because a
  // deployment on a model that handles long JSON better than it handles five
  // concurrent requests should be able to choose it without a code change.
  if (process.env.EXTRACT_MODE !== "single") {
    const sharded = await extractSharded(
      text,
      fileName,
      kind,
      KIND_GUIDANCE[kind],
      EXTRACT_CHAR_LIMIT,
    );
    const failures = sharded.outcomes.filter((o) => !o.ok);

    if (sharded.anySucceeded) {
      // Grounded on each item's own identifying text rather than on a quote —
      // see filterUncited. The haystack is the text actually sent to the model,
      // so nothing outside that window can be claimed.
      const { data, dropped } = filterUncited(sharded.extraction, text);
      return {
        extraction: data,
        method: "ai",
        attempts: sharded.outcomes.length,
        dropped,
        shards: sharded.outcomes,
        // Partial success is reported rather than hidden: the document really
        // is missing whatever the failed shard was responsible for, and the
        // record should say so.
        ...(failures.length
          ? { aiError: `${failures.length} of ${sharded.outcomes.length} analysis shards failed: ${failures.map((f) => `${f.id} (${f.error})`).join("; ")}` }
          : {}),
      };
    }

    return {
      extraction: heuristicExtract(rawText, fileName, kind),
      method: "heuristic",
      attempts: sharded.outcomes.length,
      dropped: {},
      shards: sharded.outcomes,
      aiError: failures.length
        ? `Every analysis shard failed: ${failures.map((f) => `${f.id} (${f.error})`).join("; ")}`
        : "Analysis returned nothing usable.",
    };
  }

  const result = await aiExtract(text, fileName, kind);
  if ("error" in result) {
    return {
      extraction: heuristicExtract(rawText, fileName, kind),
      method: "heuristic",
      attempts: result.attempts,
      dropped: {},
      aiError: result.error,
    };
  }

  // Evidence is verified against the text that was actually sent to the model:
  // it cannot have quoted anything beyond that window.
  const { data, dropped } = filterUngrounded(result.extraction, text);
  return { extraction: data, method: "ai", attempts: result.attempts, dropped };
}

/** Best available year for a document, used for timeline placement. */
export function deriveYear(extraction: Extraction): string {
  if (extraction.primaryYear) return extraction.primaryYear;

  const candidates: (string | undefined)[] = [
    ...extraction.certifications.map((c) => c.issueDate),
    ...extraction.experience.map((e) => e.endDate ?? e.startDate),
    ...extraction.projects.map((p) => p.endDate ?? p.startDate),
    ...extraction.education.map((e) => e.endDate ?? e.startDate),
    ...extraction.achievements.map((a) => a.date),
  ];
  const years = candidates
    .map((c) => dateToYear(c))
    .filter((y): y is string => Boolean(y))
    .sort();
  return years.at(-1) ?? String(new Date().getFullYear());
}

/** Re-exported so callers can normalize dates without a second import. */
export { normalizeDate };
