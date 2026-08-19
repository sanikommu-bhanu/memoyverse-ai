/**
 * Canonicalization and deduplication.
 *
 * The same real-world thing shows up written differently in every document: a
 * resume says "Python", a certificate says "Python Programming", a project
 * report says "Python 3.11" and an internship letter says "Python development".
 * Storing those as four entities would make every downstream feature wrong —
 * the skill ranking, the knowledge graph, the resume's skills section.
 *
 * So each surface form is reduced to a `canonicalKey`, and entities are keyed
 * by it. The original wording is never discarded: every distinct surface form
 * is retained in the entity's `aliases`, and the provenance quote keeps the
 * exact sentence the document used.
 */
import type { DateRange, EntityType } from "./types";

// ─── Text primitives ─────────────────────────────────────────────────────────

/** Strips accents so "Café" and "Cafe" collapse together. */
function deaccent(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/**
 * Reduces a name to comparable characters. `+` and `#` survive deliberately:
 * without them "C++", "C#" and "C" would all collapse to the same key, merging
 * three genuinely different skills into one.
 */
export function looseKey(s: string): string {
  return deaccent(s)
    .toLowerCase()
    .replace(/[^a-z0-9+#]/g, "");
}

function words(s: string): string[] {
  return deaccent(s)
    .toLowerCase()
    .replace(/[^a-z0-9+#.\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);
}

// ─── Skill / technology canonicalization ─────────────────────────────────────

/**
 * Words that describe the *packaging* of a skill rather than the skill itself.
 * A certificate titled "Advanced Python Programming — Fundamentals" is evidence
 * of the skill "Python"; keeping the surrounding words would leave it unable to
 * match the plain "Python" on the resume.
 */
const SKILL_NOISE = new Set([
  "programming",
  "development",
  "developer",
  "engineering",
  "engineer",
  "language",
  "framework",
  "library",
  "basics",
  "basic",
  "fundamentals",
  "fundamental",
  "essentials",
  "essential",
  "advanced",
  "intermediate",
  "beginner",
  "beginners",
  "introduction",
  "intro",
  "certification",
  "certificate",
  "certified",
  "course",
  "training",
  "bootcamp",
  "masterclass",
  "specialization",
  "nanodegree",
  "workshop",
  "professional",
  "complete",
  "crash",
  "using",
  "with",
  "for",
  "and",
  "the",
  "of",
  "in",
  "to",
  "a",
  "an",
]);

/**
 * Explicit synonym map for cases normalization alone cannot resolve, keyed by
 * {@link looseKey}. Only entries where the two names are genuinely the same
 * skill belong here — "React" and "React Native" are deliberately absent
 * because they are different skills that a naive prefix rule would merge.
 */
const SKILL_ALIASES: Record<string, string> = {
  // Languages
  js: "JavaScript",
  ecmascript: "JavaScript",
  // Canonical spellings are listed as their own aliases on purpose. The model
  // writes "javascript", "Javascript" and "JavaScript" across three documents,
  // and only the last survives titleCaseSkill's "already deliberately cased"
  // rule — so without an entry here the same skill reaches a resume as
  // "Javascript". These make the display spelling independent of what the
  // model happened to type.
  javascript: "JavaScript",
  ts: "TypeScript",
  typescript: "TypeScript",
  py: "Python",
  python3: "Python",
  python2: "Python",
  golang: "Go",
  "c++": "C++",
  cpp: "C++",
  cplusplus: "C++",
  "c#": "C#",
  csharp: "C#",
  "objectivec": "Objective-C",
  // Runtimes / frameworks
  node: "Node.js",
  nodejs: "Node.js",
  reactjs: "React",
  react: "React",
  nextjs: "Next.js",
  next: "Next.js",
  vuejs: "Vue.js",
  vue: "Vue.js",
  angularjs: "Angular",
  expressjs: "Express",
  dotnet: ".NET",
  net: ".NET",
  aspnet: "ASP.NET",
  // Data / ML
  ml: "Machine Learning",
  machinelearning: "Machine Learning",
  dl: "Deep Learning",
  deeplearning: "Deep Learning",
  ai: "Artificial Intelligence",
  artificialintelligence: "Artificial Intelligence",
  nlp: "Natural Language Processing",
  naturallanguageprocessing: "Natural Language Processing",
  cv: "Computer Vision",
  computervision: "Computer Vision",
  tf: "TensorFlow",
  tensorflow: "TensorFlow",
  opencv: "OpenCV",
  "open cv": "OpenCV",
  keras: "Keras",
  pandas: "Pandas",
  numpy: "NumPy",
  matplotlib: "Matplotlib",
  huggingface: "Hugging Face",
  langchain: "LangChain",
  torch: "PyTorch",
  pytorch: "PyTorch",
  sklearn: "Scikit-learn",
  scikitlearn: "Scikit-learn",
  llm: "Large Language Models",
  llms: "Large Language Models",
  // Data stores
  postgres: "PostgreSQL",
  postgresql: "PostgreSQL",
  mongo: "MongoDB",
  mongodb: "MongoDB",
  mysql: "MySQL",
  sqlite: "SQLite",
  redis: "Redis",
  firebase: "Firebase",
  elasticsearch: "Elasticsearch",
  // Cloud / infra
  aws: "AWS",
  amazonwebservices: "AWS",
  gcp: "Google Cloud Platform",
  googlecloud: "Google Cloud Platform",
  googlecloudplatform: "Google Cloud Platform",
  azure: "Microsoft Azure",
  microsoftazure: "Microsoft Azure",
  k8s: "Kubernetes",
  kubernetes: "Kubernetes",
  docker: "Docker",
  terraform: "Terraform",
  jenkins: "Jenkins",
  github: "GitHub",
  gitlab: "GitLab",
  cicd: "CI/CD",
  // Web
  html5: "HTML",
  css3: "CSS",
  tailwindcss: "Tailwind CSS",
  tailwind: "Tailwind CSS",
  graphql: "GraphQL",
  grpc: "gRPC",
  restapi: "REST APIs",
  restapis: "REST APIs",
  restfulapi: "REST APIs",
  restfulapis: "REST APIs",
  // Practice
  dsa: "Data Structures and Algorithms",
  datastructures: "Data Structures and Algorithms",
  datastructuresalgorithms: "Data Structures and Algorithms",
  oop: "Object-Oriented Programming",
  objectoriented: "Object-Oriented Programming",
  ui: "UI Design",
  ux: "UX Design",
  uiux: "UI/UX Design",
};

/**
 * Skills that are behavioural rather than technical. Used to classify when the
 * extractor did not, so the resume can group them separately.
 */
const SOFT_SKILLS = new Set([
  "communication",
  "teamwork",
  "leadership",
  "collaboration",
  "problemsolving",
  "criticalthinking",
  "timemanagement",
  "adaptability",
  "creativity",
  "publicspeaking",
  "presentation",
  "mentoring",
  "negotiation",
  "empathy",
  "projectmanagement",
  "stakeholdermanagement",
  "conflictresolution",
  "attentiontodetail",
  "workethic",
  "selfmotivation",
]);

export function isSoftSkill(name: string): boolean {
  return SOFT_SKILLS.has(looseKey(name));
}

/**
 * Reduces a skill or technology name to its canonical display form.
 * Returns both the key used for deduplication and the preferred spelling —
 * "PYTHON PROGRAMMING" and "python" both yield key `python`, display `Python`.
 */
export function canonicalizeSkill(raw: string): { key: string; display: string } {
  const trimmed = raw.trim();
  // Strip parentheticals and version numbers: "Python (3.11)" → "Python".
  const stripped = trimmed
    .replace(/\([^)]*\)/g, " ")
    .replace(/\bv?\d+(\.\d+)*\b/g, " ")
    .trim();

  // Try the whole phrase against the alias map before any word removal, so
  // multi-word aliases like "data structures" resolve as a unit.
  const wholeAlias = SKILL_ALIASES[looseKey(stripped)];
  if (wholeAlias) return { key: looseKey(wholeAlias), display: wholeAlias };

  // Remove packaging words ("Advanced ... Fundamentals") and retry.
  const core = words(stripped).filter((w) => !SKILL_NOISE.has(w));
  const coreName = core.join(" ").trim();
  if (!coreName) {
    // The name was entirely noise words — fall back to the original so the
    // information is kept rather than silently dropped.
    const fallback = stripped || trimmed;
    return { key: looseKey(fallback), display: titleCaseSkill(fallback) };
  }

  const coreAlias = SKILL_ALIASES[looseKey(coreName)];
  if (coreAlias) return { key: looseKey(coreAlias), display: coreAlias };

  return { key: looseKey(coreName), display: titleCaseSkill(coreName) };
}

/**
 * Restores conventional casing. Preserves an input that already looks
 * deliberately cased ("PostgreSQL", "iOS") instead of flattening it.
 */
function titleCaseSkill(s: string): string {
  const t = s.trim();
  if (!t) return t;
  // Mixed-case input that is not simply Capitalized is almost certainly the
  // author's intended spelling — leave it alone.
  if (/[a-z]/.test(t) && /[A-Z]/.test(t.slice(1))) return t;
  return t
    .split(/\s+/)
    .map((w) =>
      w.length <= 3 && w === w.toUpperCase() && /^[A-Za-z]+$/.test(w)
        ? w.toUpperCase()
        : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(),
    )
    .join(" ");
}

// ─── Organization canonicalization ───────────────────────────────────────────

/** Legal-form suffixes that carry no identity: "Google LLC" is "Google". */
const ORG_SUFFIXES = new Set([
  "inc",
  "inc.",
  "incorporated",
  "llc",
  "l.l.c",
  "ltd",
  "ltd.",
  "limited",
  "pvt",
  "pvt.",
  "private",
  "plc",
  "corp",
  "corp.",
  "corporation",
  "co",
  "co.",
  "company",
  "gmbh",
  "ag",
  "sa",
  "bv",
  "nv",
  "llp",
  "lp",
]);

/** Abbreviations expanded before comparison so "Univ." matches "University". */
const ORG_EXPANSIONS: Record<string, string> = {
  univ: "university",
  "univ.": "university",
  inst: "institute",
  "inst.": "institute",
  tech: "technology",
  natl: "national",
  intl: "international",
  dept: "department",
};

/**
 * Canonicalizes an organization name. Legal suffixes are dropped, common
 * abbreviations expanded, and "The" removed from the front — but descriptive
 * words like "University" are kept, because "Stanford" and "Stanford
 * University" being distinct keys is handled by the fuzzy matcher rather than
 * by aggressively truncating names.
 */
export function canonicalizeOrganization(raw: string): { key: string; display: string } {
  const trimmed = raw.trim().replace(/[,;]+$/, "");
  const toks = words(trimmed)
    .map((w) => ORG_EXPANSIONS[w] ?? w)
    .filter((w) => !ORG_SUFFIXES.has(w));
  if (toks.length && toks[0] === "the") toks.shift();
  const core = toks.join(" ").trim();
  if (!core) return { key: looseKey(trimmed), display: trimmed };
  return { key: looseKey(core), display: titleCaseOrg(trimmed) };
}

/** Keeps the author's casing when it looks intentional, else Title Cases. */
function titleCaseOrg(s: string): string {
  const t = s.trim().replace(/[,;]+$/, "");
  if (/[a-z]/.test(t)) return t; // already mixed case — trust it
  return t
    .split(/\s+/)
    .map((w) => (w.length <= 3 ? w.toUpperCase() : w.charAt(0) + w.slice(1).toLowerCase()))
    .join(" ");
}

// ─── Generic canonicalization ────────────────────────────────────────────────

/** Words that add no identity to a project or achievement title. */
const TITLE_NOISE = new Set(["a", "an", "the", "project", "final", "year"]);

export function canonicalizeTitle(raw: string): { key: string; display: string } {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  const toks = words(trimmed).filter((w) => !TITLE_NOISE.has(w));
  const core = toks.join(" ") || looseKey(trimmed);
  return { key: looseKey(core), display: trimmed };
}

/** URLs are identity-bearing: normalize scheme, host case and trailing slash. */
export function canonicalizeUrl(raw: string): { key: string; display: string } {
  let url = raw.trim();
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "");
    return { key: looseKey(`${host}${path}`), display: `${u.protocol}//${host}${path}${u.search}` };
  } catch {
    return { key: looseKey(raw), display: raw.trim() };
  }
}

/** Dispatches to the right canonicalizer for an entity type. */
export function canonicalize(
  type: EntityType,
  raw: string,
): { key: string; display: string } {
  switch (type) {
    case "skill":
    case "technology":
      return canonicalizeSkill(raw);
    case "organization":
      return canonicalizeOrganization(raw);
    case "link":
      return canonicalizeUrl(raw);
    default:
      return canonicalizeTitle(raw);
  }
}

// ─── Fuzzy matching ──────────────────────────────────────────────────────────

/** Levenshtein distance, iterative with a single row buffer. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = curr;
  }
  return prev[b.length];
}

/** 0–1 edit-distance similarity. */
export function editSimilarity(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  if (!max) return 1;
  return 1 - levenshtein(a, b) / max;
}

/**
 * Words that classify an entity rather than identify it. Used by the
 * containment rule below: dropping these from a name leaves what the name is
 * actually about.
 */
const GENERIC_DESCRIPTORS = new Set([
  "university",
  "institute",
  "college",
  "school",
  "academy",
  "technologies",
  "technology",
  "solutions",
  "systems",
  "labs",
  "laboratories",
  "software",
  "services",
  "consulting",
  "group",
  "foundation",
  "international",
  "global",
  "digital",
  "center",
  "centre",
]);

/**
 * Similarity between two names, combining edit distance with token containment.
 *
 * Containment matters because organization names are routinely abbreviated on
 * one document and spelled out on another: "Stanford" and "Stanford University"
 * are the same institution, and no edit-distance threshold catches that without
 * also merging genuinely different names.
 *
 * The rule is narrow on purpose. Containment only counts when every *extra*
 * word in the longer name is a generic descriptor — which is true of "Stanford
 * University" (extra word: "university") but false of "React Native" (extra
 * word: "native"). Without that restriction, every skill would absorb its own
 * more-specific variants: React Native would merge into React, and the two
 * would become indistinguishable on the user's resume.
 */
export function nameSimilarity(aDisplay: string, bDisplay: string): number {
  const a = looseKey(aDisplay);
  const b = looseKey(bDisplay);
  if (!a || !b) return 0;
  if (a === b) return 1;

  const edit = editSimilarity(a, b);

  const at = words(aDisplay);
  const bt = words(bDisplay);
  const small = at.length <= bt.length ? new Set(at) : new Set(bt);
  const large = at.length <= bt.length ? new Set(bt) : new Set(at);

  const shared = [...small].filter((t) => large.has(t));
  const contained = small.size > 0 && shared.length === small.size;
  if (!contained) return edit;

  // The shared part must carry real identity, so "Data Science Institute" and
  // "Data Analytics Institute" do not merge on the word "data".
  const distinctive = shared.some((t) => t.length >= 4 && !GENERIC_DESCRIPTORS.has(t));
  if (!distinctive) return edit;

  const extra = [...large].filter((t) => !small.has(t));
  const extraIsGeneric = extra.every((t) => GENERIC_DESCRIPTORS.has(t));
  if (!extraIsGeneric) return edit;

  return Math.max(edit, 0.92);
}

/**
 * Threshold above which two names are treated as the same entity. Tuned so
 * "PostgreSQL"/"PostgresSQL" (typo) merges while "React"/"React Native"
 * (0.71) and "Java"/"JavaScript" (0.4) stay separate.
 */
export const MATCH_THRESHOLD = 0.9;

export interface MatchCandidate {
  id: string;
  canonicalKey: string;
  name: string;
  aliases: string[];
}

/**
 * Finds an existing entity that the given name refers to, or null for a new
 * one. Exact key and alias hits win outright; otherwise the best fuzzy match
 * above {@link MATCH_THRESHOLD} is returned.
 */
export function findMatch<T extends MatchCandidate>(
  candidates: T[],
  key: string,
  display: string,
): T | null {
  const exact = candidates.find((c) => c.canonicalKey === key);
  if (exact) return exact;

  const loose = looseKey(display);
  const aliasHit = candidates.find((c) =>
    c.aliases.some((a) => looseKey(a) === loose || looseKey(a) === key),
  );
  if (aliasHit) return aliasHit;

  let best: T | null = null;
  let bestScore = 0;
  for (const c of candidates) {
    const score = nameSimilarity(display, c.name);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return bestScore >= MATCH_THRESHOLD ? best : null;
}

// ─── Dates ───────────────────────────────────────────────────────────────────

const MONTHS: Record<string, string> = {
  jan: "01", january: "01",
  feb: "02", february: "02",
  mar: "03", march: "03",
  apr: "04", april: "04",
  may: "05",
  jun: "06", june: "06",
  jul: "07", july: "07",
  aug: "08", august: "08",
  sep: "09", sept: "09", september: "09",
  oct: "10", october: "10",
  nov: "11", november: "11",
  dec: "12", december: "12",
};

/**
 * Parses the date formats that actually appear in resumes and certificates into
 * a partial ISO string. Returns undefined rather than guessing when the input
 * is unparseable — an invented date on a resume is a factual error.
 */
export function normalizeDate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (/^(present|current|ongoing|now)$/i.test(s)) return undefined;

  // Already ISO or partial ISO.
  const iso = s.match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?$/);
  if (iso) {
    const [, y, m, d] = iso;
    if (Number(y) < 1900 || Number(y) > 2100) return undefined;
    return d ? `${y}-${m}-${d}` : m ? `${y}-${m}` : y;
  }

  // Day-first ("12 June 2023") is tried before month-first, because the
  // month-first pattern also matches the tail of a day-first string and would
  // silently discard the day.
  const dayFirst = s.match(/(\d{1,2})\s+([a-z]+)\.?,?\s*(\d{4})/i);
  if (dayFirst) {
    const mm = MONTHS[dayFirst[2].toLowerCase()];
    if (mm) return `${dayFirst[3]}-${mm}-${dayFirst[1].padStart(2, "0")}`;
  }

  // "May 2024" / "May 12, 2024"
  const monthName = s.match(/([a-z]+)\.?\s+(\d{1,2})?,?\s*(\d{4})/i);
  if (monthName) {
    const mm = MONTHS[monthName[1].toLowerCase()];
    if (mm) {
      const y = monthName[3];
      const d = monthName[2];
      return d ? `${y}-${mm}-${d.padStart(2, "0")}` : `${y}-${mm}`;
    }
  }

  // Bare year anywhere in the string.
  const year = s.match(/\b(19|20)\d{2}\b/);
  if (year) return year[0];

  return undefined;
}

/** Extracts the 4-digit year from a normalized or raw date. */
export function dateToYear(raw?: string): string | undefined {
  const norm = normalizeDate(raw);
  if (norm) return norm.slice(0, 4);
  const m = raw?.match(/\b(19|20)\d{2}\b/);
  return m ? m[0] : undefined;
}

/**
 * Sortable numeric form of a partial date. Missing month/day sort to the start
 * of their period, which keeps timeline ordering stable for year-only entries.
 */
export function dateSortValue(raw?: string): number {
  const norm = normalizeDate(raw);
  if (!norm) return 0;
  const [y, m = "01", d = "01"] = norm.split("-");
  return Number(y) * 10000 + Number(m) * 100 + Number(d);
}

/**
 * Renders a stored date range the way a reader expects to see it.
 *
 * Shared because the resume and the portfolio each had their own version and
 * they disagreed: the resume printed "Jun 2024 – Aug 2024" while the portfolio
 * printed the raw stored value, "2024-06-03 – 2024-08-30". Both draw from the
 * same entity, so the same engagement was described two different ways
 * depending on which page the reader was looking at.
 *
 * A day is dropped rather than shown — "3 June" is precision a career summary
 * does not want — and a range whose ends render identically collapses, because
 * "2023 – 2023" is a worse way of writing "2023".
 */
export function formatDateRange(d?: DateRange): string | undefined {
  if (!d) return undefined;

  const fmt = (iso?: string): string | undefined => {
    if (!iso) return undefined;
    const [year, month] = iso.split("-");
    if (!month) return year;
    const name = new Date(Number(year), Number(month) - 1, 1).toLocaleString("en-US", { month: "short" });
    return `${name} ${year}`;
  };

  const start = fmt(d.start);
  const end = d.current ? "Present" : fmt(d.end);
  if (start && end) return start === end ? start : `${start} – ${end}`;
  return start ?? end;
}
