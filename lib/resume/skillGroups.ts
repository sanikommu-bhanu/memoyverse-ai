/**
 * Grouping skills into the categories a technical reader expects.
 *
 * A resume that prints
 *
 *   Technical: Flask, Python, PostgreSQL, Docker, TensorFlow, OpenCV, React,
 *   JavaScript, Machine Learning, Git
 *
 * has told the reader nothing about the shape of the candidate. Ten names in
 * arbitrary strength order read as a keyword dump, and the reader has to sort
 * them mentally before learning anything. The same ten names under
 * "Languages", "Frameworks", "Data & ML" and "Infrastructure" say immediately
 * that this is a Python developer who does both web and ML work.
 *
 * The grouping is a lookup, not a model call. Every name reaching here has
 * already been through {@link canonicalizeSkill}, so it arrives in one known
 * spelling and a table can resolve it exactly — which makes the section
 * deterministic, instant, and free. Anything the table does not recognise is
 * kept rather than dropped: an unrecognised skill is still the candidate's.
 */

/** The categories, in the order they should be printed. */
export const SKILL_CATEGORIES = [
  "Languages",
  "Frameworks & Libraries",
  "Data & ML",
  "Databases",
  "Cloud & DevOps",
  "Tools & Practices",
] as const;

export type SkillCategory = (typeof SKILL_CATEGORIES)[number];

/**
 * Canonical skill name → category.
 *
 * Keyed on the canonical display spelling produced by `canonicalizeSkill`, so
 * this table and the alias map stay in step: a name that reaches a resume in a
 * spelling not listed here is a name the alias map does not normalize either,
 * and both are fixed in the same place.
 */
const CATEGORY_OF: Record<string, SkillCategory> = {
  // ── Languages ──
  Python: "Languages",
  JavaScript: "Languages",
  TypeScript: "Languages",
  Java: "Languages",
  "C++": "Languages",
  "C#": "Languages",
  C: "Languages",
  Go: "Languages",
  Rust: "Languages",
  Ruby: "Languages",
  PHP: "Languages",
  Swift: "Languages",
  Kotlin: "Languages",
  Scala: "Languages",
  R: "Languages",
  MATLAB: "Languages",
  SQL: "Languages",
  HTML: "Languages",
  CSS: "Languages",
  Bash: "Languages",
  "Objective-C": "Languages",

  // ── Frameworks & Libraries ──
  React: "Frameworks & Libraries",
  "React Native": "Frameworks & Libraries",
  "Next.js": "Frameworks & Libraries",
  "Vue.js": "Frameworks & Libraries",
  Angular: "Frameworks & Libraries",
  Svelte: "Frameworks & Libraries",
  "Node.js": "Frameworks & Libraries",
  Express: "Frameworks & Libraries",
  Django: "Frameworks & Libraries",
  Flask: "Frameworks & Libraries",
  FastAPI: "Frameworks & Libraries",
  "Spring Boot": "Frameworks & Libraries",
  Laravel: "Frameworks & Libraries",
  ".NET": "Frameworks & Libraries",
  "ASP.NET": "Frameworks & Libraries",
  "Tailwind CSS": "Frameworks & Libraries",
  Bootstrap: "Frameworks & Libraries",
  GraphQL: "Frameworks & Libraries",
  gRPC: "Frameworks & Libraries",
  "REST APIs": "Frameworks & Libraries",

  // ── Data & ML ──
  "Machine Learning": "Data & ML",
  "Deep Learning": "Data & ML",
  "Artificial Intelligence": "Data & ML",
  "Computer Vision": "Data & ML",
  "Natural Language Processing": "Data & ML",
  "Large Language Models": "Data & ML",
  "Data Science": "Data & ML",
  "Data Analysis": "Data & ML",
  TensorFlow: "Data & ML",
  PyTorch: "Data & ML",
  Keras: "Data & ML",
  "Scikit-learn": "Data & ML",
  OpenCV: "Data & ML",
  Pandas: "Data & ML",
  NumPy: "Data & ML",
  Matplotlib: "Data & ML",
  "Hugging Face": "Data & ML",
  LangChain: "Data & ML",
  Spark: "Data & ML",
  Hadoop: "Data & ML",
  Tableau: "Data & ML",
  "Power BI": "Data & ML",
  Jupyter: "Data & ML",

  // ── Databases ──
  PostgreSQL: "Databases",
  MySQL: "Databases",
  MongoDB: "Databases",
  Redis: "Databases",
  SQLite: "Databases",
  Firebase: "Databases",
  Supabase: "Databases",
  Elasticsearch: "Databases",

  // ── Cloud & DevOps ──
  AWS: "Cloud & DevOps",
  "Microsoft Azure": "Cloud & DevOps",
  "Google Cloud Platform": "Cloud & DevOps",
  Docker: "Cloud & DevOps",
  Kubernetes: "Cloud & DevOps",
  Terraform: "Cloud & DevOps",
  Jenkins: "Cloud & DevOps",
  "CI/CD": "Cloud & DevOps",
  Linux: "Cloud & DevOps",
  Microservices: "Cloud & DevOps",
  Kafka: "Cloud & DevOps",
  RabbitMQ: "Cloud & DevOps",

  // ── Tools & Practices ──
  Git: "Tools & Practices",
  GitHub: "Tools & Practices",
  GitLab: "Tools & Practices",
  Figma: "Tools & Practices",
  "Adobe Photoshop": "Tools & Practices",
  "Adobe Illustrator": "Tools & Practices",
  "UI/UX Design": "Tools & Practices",
  "UI Design": "Tools & Practices",
  "UX Design": "Tools & Practices",
  Blender: "Tools & Practices",
  Unity: "Tools & Practices",
  Excel: "Tools & Practices",
  Selenium: "Tools & Practices",
  Jest: "Tools & Practices",
  Pytest: "Tools & Practices",
  Cypress: "Tools & Practices",
  "Data Structures and Algorithms": "Tools & Practices",
  "Object-Oriented Programming": "Tools & Practices",
  Agile: "Tools & Practices",
  Scrum: "Tools & Practices",
};

/**
 * Pattern fallbacks for names the table does not list by hand.
 *
 * Ordered, first match wins. These exist because the table can never be
 * complete — a candidate will always name a library nobody anticipated — and
 * putting "PyTorch Lightning" under Data & ML is better than putting it in the
 * catch-all beside their version control system.
 */
const CATEGORY_PATTERNS: [RegExp, SkillCategory][] = [
  [/\b(sql|database|db)\b/i, "Databases"],
  [/(aws|azure|gcp|cloud|kubernetes|docker|devops|terraform|ansible|ci\/cd)/i, "Cloud & DevOps"],
  [/(learning|neural|tensor|torch|vision|nlp|llm|analytics|statistic|data)/i, "Data & ML"],
  [/(\.js$|react|vue|angular|django|flask|rails|spring|framework|api)/i, "Frameworks & Libraries"],
  [/(testing|agile|scrum|design|management|methodology)/i, "Tools & Practices"],
];

export function categoryOfSkill(name: string): SkillCategory {
  const exact = CATEGORY_OF[name];
  if (exact) return exact;
  for (const [pattern, category] of CATEGORY_PATTERNS) {
    if (pattern.test(name)) return category;
  }
  return "Tools & Practices";
}

export interface SkillGroup {
  category: SkillCategory;
  skills: string[];
}

/**
 * Groups skills for display, preserving the strength order they arrive in.
 *
 * Categories holding a single skill are folded into "Tools & Practices"
 * instead of being printed as their own line. A resume section reading
 * "Databases: PostgreSQL" over one line and "Languages: Python" over the next
 * wastes two lines to say what one would, and the whitespace it costs is
 * whitespace a project does not get.
 */
export function groupSkills(skills: string[]): SkillGroup[] {
  const buckets = new Map<SkillCategory, string[]>();
  for (const skill of skills) {
    const category = categoryOfSkill(skill);
    const list = buckets.get(category);
    if (list) list.push(skill);
    else buckets.set(category, [skill]);
  }

  const orphans: string[] = [];
  const groups: SkillGroup[] = [];

  for (const category of SKILL_CATEGORIES) {
    const list = buckets.get(category);
    if (!list?.length) continue;
    if (list.length === 1 && category !== "Tools & Practices") {
      orphans.push(...list);
      continue;
    }
    groups.push({ category, skills: list });
  }

  if (orphans.length) {
    const misc = groups.find((g) => g.category === "Tools & Practices");
    if (misc) misc.skills.push(...orphans);
    else groups.push({ category: "Tools & Practices", skills: orphans });
  }

  // A single surviving group needs no label — it would be a heading for the
  // whole list, which is what the section heading already is.
  return groups;
}
