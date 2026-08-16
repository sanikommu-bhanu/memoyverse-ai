/**
 * Career insights computed from the knowledge graph.
 *
 * Every number here is derived from entities the ingestion pipeline actually
 * extracted, and each one carries an explanation of how it was reached. That
 * matters more than it sounds: a "78% job ready" figure with no derivation is
 * indistinguishable from a decorative progress bar, and the previous
 * implementation was close to being exactly that — readiness was a weighted
 * count of documents by category, so uploading the same certificate five times
 * raised it.
 *
 * The role catalogue below is reference data, not user data: it is the rubric
 * that "which skills am I missing?" is measured against. The user's side of
 * that comparison — every skill, project and credential — comes entirely from
 * their own documents.
 */
import { canonicalizeSkill } from "./knowledge/normalize";
import { buildKnowledgeProfile, evidenceCount } from "./knowledge/profile";
import type { Entity, KnowledgeProfile } from "./knowledge/types";

// ─── Role catalogue ──────────────────────────────────────────────────────────

interface RoleProfile {
  title: string;
  /** Skills the role is defined by. Absence of these is a real gap. */
  core: string[];
  /** Skills that strengthen a candidate but are not disqualifying. */
  supporting: string[];
}

/**
 * Role rubrics used to pick the closest target role and report gaps against it.
 * Skill names are canonicalized on load so they compare against the user's
 * deduplicated entities rather than raw strings.
 */
const ROLE_CATALOGUE: RoleProfile[] = [
  {
    title: "AI / Machine Learning Engineer",
    core: ["Python", "Machine Learning", "Deep Learning", "TensorFlow", "PyTorch"],
    supporting: ["NumPy", "Pandas", "Scikit-learn", "Computer Vision", "Natural Language Processing", "AWS", "Docker", "SQL", "Large Language Models"],
  },
  {
    title: "Data Scientist",
    core: ["Python", "SQL", "Machine Learning", "Pandas", "Data Analysis"],
    supporting: ["NumPy", "Matplotlib", "Scikit-learn", "Tableau", "Power BI", "R", "Statistics", "Excel"],
  },
  {
    title: "Backend Engineer",
    core: ["REST APIs", "SQL", "Git"],
    supporting: ["Python", "Java", "Node.js", "Go", "PostgreSQL", "MongoDB", "Redis", "Docker", "Kubernetes", "AWS", "Microservices"],
  },
  {
    title: "Frontend Engineer",
    core: ["JavaScript", "HTML", "CSS", "React"],
    supporting: ["TypeScript", "Next.js", "Tailwind CSS", "Vue.js", "Angular", "Figma", "REST APIs", "Git"],
  },
  {
    title: "Full-Stack Engineer",
    core: ["JavaScript", "React", "Node.js", "SQL", "Git"],
    supporting: ["TypeScript", "Next.js", "MongoDB", "PostgreSQL", "REST APIs", "Docker", "AWS"],
  },
  {
    title: "Mobile Engineer",
    core: ["Git"],
    supporting: ["Swift", "Kotlin", "Flutter", "React Native", "Firebase", "REST APIs"],
  },
  {
    title: "DevOps / Cloud Engineer",
    core: ["Linux", "Docker", "CI/CD", "Git"],
    supporting: ["Kubernetes", "Terraform", "AWS", "Microsoft Azure", "Google Cloud Platform", "Bash", "Jenkins", "Ansible"],
  },
  {
    title: "Data Analyst",
    core: ["SQL", "Excel", "Data Analysis"],
    supporting: ["Python", "Tableau", "Power BI", "Pandas", "Statistics"],
  },
];

/** Canonical keys for a role's skills, computed once at module load. */
const ROLE_KEYS = ROLE_CATALOGUE.map((role) => ({
  role,
  core: role.core.map((s) => canonicalizeSkill(s).key),
  supporting: role.supporting.map((s) => canonicalizeSkill(s).key),
}));

// ─── Scoring components ──────────────────────────────────────────────────────

/**
 * A scored dimension of career readiness, with the reasoning attached.
 *
 * Each component is capped at its own weight, which is what stops any single
 * behaviour from dominating: uploading twenty certificates cannot push
 * readiness up on its own, because the credentials component tops out.
 */
export interface ReadinessComponent {
  key: string;
  label: string;
  /** Points earned, 0..weight. */
  score: number;
  weight: number;
  /** Plain-language account of how the score was reached. */
  detail: string;
}

/**
 * Skills evidenced by more than one document.
 *
 * Corroboration is the strongest signal the knowledge base carries: a skill on
 * a resume is a claim, and the same skill on a resume, a certificate and a
 * project report is a demonstrated capability.
 */
function corroboratedSkills(kp: KnowledgeProfile): Entity[] {
  return kp.technicalSkills.filter((s) => evidenceCount(s) >= 2);
}

function componentScores(kp: KnowledgeProfile): ReadinessComponent[] {
  const corroborated = corroboratedSkills(kp);
  const projectsWithTech = kp.projects.filter((p) =>
    kp.relations.some((r) => r.fromId === p.id && r.type === "USES_TECHNOLOGY"),
  );
  const datedRoles = [...kp.experience, ...kp.internships].filter((e) => e.attributes.dates);
  const documentedProjects = kp.projects.filter(
    (p) => p.attributes.outcome || p.attributes.contribution || (p.attributes.highlights?.length ?? 0) > 0,
  );

  return [
    {
      key: "skills",
      label: "Skill depth",
      score: Math.min(22, kp.technicalSkills.length * 1.5),
      weight: 22,
      detail: `${kp.technicalSkills.length} distinct technical skill${kp.technicalSkills.length === 1 ? "" : "s"} extracted from your documents.`,
    },
    {
      key: "corroboration",
      label: "Corroborated skills",
      score: Math.min(18, corroborated.length * 3),
      weight: 18,
      detail: corroborated.length
        ? `${corroborated.length} skill${corroborated.length === 1 ? " appears" : "s appear"} in two or more separate documents: ${corroborated.slice(0, 5).map((s) => s.name).join(", ")}.`
        : "No skill is yet backed by more than one document. Upload a certificate or project report that overlaps with your resume.",
    },
    {
      key: "experience",
      label: "Work experience",
      score: Math.min(20, kp.experience.length * 10 + kp.internships.length * 7),
      weight: 20,
      detail:
        kp.experience.length || kp.internships.length
          ? `${kp.experience.length} role${kp.experience.length === 1 ? "" : "s"} and ${kp.internships.length} internship${kp.internships.length === 1 ? "" : "s"} on record.`
          : "No work experience or internships extracted yet.",
    },
    {
      key: "projects",
      label: "Project evidence",
      score: Math.min(16, projectsWithTech.length * 4 + documentedProjects.length * 2),
      weight: 16,
      detail: kp.projects.length
        ? `${kp.projects.length} project${kp.projects.length === 1 ? "" : "s"}, ${projectsWithTech.length} with an identified technology stack and ${documentedProjects.length} with a described contribution or outcome.`
        : "No projects extracted yet.",
    },
    {
      key: "credentials",
      label: "Credentials",
      score: Math.min(12, kp.certifications.length * 3 + kp.education.length * 4),
      weight: 12,
      detail: `${kp.certifications.length} certification${kp.certifications.length === 1 ? "" : "s"} and ${kp.education.length} education record${kp.education.length === 1 ? "" : "s"}.`,
    },
    {
      key: "recognition",
      label: "Recognition",
      score: Math.min(6, kp.achievements.length * 3),
      weight: 6,
      detail: kp.achievements.length
        ? `${kp.achievements.length} achievement${kp.achievements.length === 1 ? "" : "s"} on record.`
        : "No awards or achievements extracted yet.",
    },
    {
      key: "timeline",
      label: "Dated history",
      score: Math.min(6, datedRoles.length * 3),
      weight: 6,
      detail: datedRoles.length
        ? `${datedRoles.length} role${datedRoles.length === 1 ? " has" : "s have"} start and end dates, so your timeline is placeable.`
        : "None of your roles carry dates, so they cannot be placed on a timeline.",
    },
  ];
}

// ─── Role matching ───────────────────────────────────────────────────────────

export interface RoleMatch {
  title: string;
  /** Percentage of the role's core and supporting skills the user has. */
  match: number;
  /** Core skills the user has evidence for. */
  have: string[];
  /** Core skills with no evidence in any document. */
  missing: string[];
}

/**
 * Ranks the catalogue against the user's actual skills.
 *
 * Core skills are weighted three times supporting ones, so someone with the
 * defining skills of a role but few of its adjacent tools still matches it —
 * which is the realistic case for a student or a career changer.
 */
export function matchRoles(kp: KnowledgeProfile): RoleMatch[] {
  const owned = new Set(
    [...kp.technicalSkills, ...kp.technologies].map((s) => s.canonicalKey),
  );
  const nameByKey = new Map(
    [...kp.technicalSkills, ...kp.technologies].map((s) => [s.canonicalKey, s.name]),
  );

  return ROLE_KEYS.map(({ role, core, supporting }) => {
    const haveCore = core.filter((k) => owned.has(k));
    const haveSupporting = supporting.filter((k) => owned.has(k));
    const total = core.length * 3 + supporting.length;
    const earned = haveCore.length * 3 + haveSupporting.length;

    return {
      title: role.title,
      match: total ? Math.round((earned / total) * 100) : 0,
      have: haveCore.map((k) => nameByKey.get(k) ?? k),
      missing: core
        .map((k, i) => (owned.has(k) ? null : role.core[i]))
        .filter((s): s is string => Boolean(s)),
    };
  }).sort((a, b) => b.match - a.match);
}

// ─── Gap analysis ────────────────────────────────────────────────────────────

/**
 * Concrete next steps, each tied to something genuinely absent from the
 * knowledge base. Suggestions the user has already satisfied are not shown —
 * telling someone with three internships to "get internship experience" is the
 * failure mode this avoids.
 */
function nextSteps(kp: KnowledgeProfile, target: RoleMatch | undefined): string[] {
  const steps: string[] = [];

  for (const skill of target?.missing.slice(0, 3) ?? []) {
    steps.push(`${skill} — a core skill for ${target?.title} with no evidence in your documents`);
  }

  if (!kp.experience.length && !kp.internships.length) {
    steps.push("Internship or work experience — upload an offer or completion letter");
  }
  if (kp.projects.length < 2) {
    steps.push("A second documented project — upload a project report or connect GitHub");
  }
  if (!kp.certifications.length) {
    steps.push("A certification — upload the certificate PDF to link it to your skills");
  }
  if (!kp.links.some((l) => l.subtype === "github")) {
    steps.push("A GitHub profile link — connect GitHub so your repositories become projects");
  }
  if (corroboratedSkills(kp).length === 0 && kp.technicalSkills.length > 0) {
    steps.push("A second document confirming your top skills — right now each appears only once");
  }
  if (!kp.education.length) {
    steps.push("Education records — upload a degree certificate or transcript");
  }

  return steps.slice(0, 5);
}

// ─── Output ──────────────────────────────────────────────────────────────────

export interface Insights {
  /** Overall readiness, 0–100, as the sum of the components below. */
  readiness: number;
  readinessComponents: ReadinessComponent[];
  /** Best-matching role from the catalogue, used in the readiness sentence. */
  targetRole: string;
  roleMatches: RoleMatch[];
  topSkills: string[];
  /** Skill strength as a share of the best-evidenced skill. */
  topSkillScores: { skill: string; count: number; pct: number }[];
  missingSkills: string[];
  /** How complete the resume would be, by section. */
  resumeScore: number;
  portfolioScore: number;
  totalDocs: number;
  /** Documents that contributed at least one entity. */
  contributingDocs: number;
  breakdown: {
    certs: number;
    projects: number;
    internships: number;
    research: number;
    achievements: number;
  };
  entityCounts: Record<string, number>;
  processing: { completed: number; failed: number; processing: number };
  generatedAt: string;
}

/**
 * Completeness of the sections a resume needs, weighted by how much a recruiter
 * expects each. Unlike the readiness score this is about presentation
 * readiness, not capability.
 */
function resumeCompleteness(kp: KnowledgeProfile): number {
  const checks: [boolean, number][] = [
    [Boolean(kp.profile.name), 10],
    [Boolean(kp.profile.email), 8],
    [kp.technicalSkills.length >= 5, 14],
    [kp.experience.length + kp.internships.length > 0, 22],
    [kp.projects.length >= 2, 18],
    [kp.education.length > 0, 14],
    [kp.certifications.length > 0, 8],
    [kp.links.length > 0, 6],
  ];
  return Math.round(checks.reduce((sum, [ok, weight]) => sum + (ok ? weight : 0), 0));
}

/** Portfolio completeness — weighted toward the sections visitors actually read. */
function portfolioCompleteness(kp: KnowledgeProfile): number {
  const withNarrative = kp.projects.filter(
    (p) => p.attributes.problem || p.attributes.solution || p.attributes.description,
  ).length;
  const checks: [boolean, number][] = [
    [Boolean(kp.profile.name), 8],
    [kp.projects.length > 0, 20],
    [withNarrative >= 2, 16],
    [kp.technicalSkills.length >= 5, 14],
    [kp.experience.length + kp.internships.length > 0, 16],
    [kp.certifications.length > 0, 8],
    [kp.achievements.length > 0, 6],
    [kp.links.some((l) => l.subtype === "github"), 12],
  ];
  return Math.round(checks.reduce((sum, [ok, weight]) => sum + (ok ? weight : 0), 0));
}

export async function getInsights(uid = "local"): Promise<Insights> {
  const kp = await buildKnowledgeProfile(uid);
  return computeInsights(kp);
}

/** Pure computation, separated from loading so it can be tested directly. */
export function computeInsights(kp: KnowledgeProfile): Insights {
  const components = componentScores(kp);
  const readiness = Math.round(
    Math.min(100, components.reduce((sum, c) => sum + c.score, 0)),
  );

  const roleMatches = matchRoles(kp);
  const target = roleMatches[0];

  const ranked = kp.technicalSkills.map((s) => ({ skill: s.name, count: evidenceCount(s) }));
  const maxCount = ranked[0]?.count || 1;
  const topSkillScores = ranked.slice(0, 10).map((r) => ({
    ...r,
    pct: Math.round((r.count / maxCount) * 100),
  }));

  const documents = kp.documents;
  return {
    readiness,
    readinessComponents: components,
    // With no skills at all, naming a "best match" role would be meaningless.
    targetRole: kp.technicalSkills.length && target ? target.title : "your target",
    roleMatches: roleMatches.slice(0, 4),
    topSkills: topSkillScores.map((s) => s.skill),
    topSkillScores,
    missingSkills: nextSteps(kp, target),
    resumeScore: resumeCompleteness(kp),
    portfolioScore: portfolioCompleteness(kp),
    totalDocs: documents.length,
    contributingDocs: kp.sourceDocumentCount,
    breakdown: {
      certs: kp.certifications.length,
      projects: kp.projects.length,
      internships: kp.internships.length,
      research: kp.education.length,
      achievements: kp.achievements.length,
    },
    entityCounts: {
      skills: kp.technicalSkills.length + kp.softSkills.length,
      technologies: kp.technologies.length,
      projects: kp.projects.length,
      experience: kp.experience.length + kp.internships.length,
      education: kp.education.length,
      certifications: kp.certifications.length,
      achievements: kp.achievements.length,
      organizations: kp.organizations.length,
      links: kp.links.length,
    },
    processing: {
      completed: documents.filter((d) => d.stage === "completed").length,
      failed: documents.filter((d) => d.stage === "failed").length,
      processing: documents.filter((d) => d.stage !== "completed" && d.stage !== "failed").length,
    },
    generatedAt: new Date().toISOString(),
  };
}
