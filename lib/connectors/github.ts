/**
 * GitHub import.
 *
 * Fetches what the granted scopes actually permit and turns each repository
 * into a document for the standard pipeline, so a repo becomes a Project entity
 * with a technology stack and skill edges — the same shape a project report
 * would produce.
 *
 * The previous importer stored a repository's name, description and star count
 * as a text blob. That is metadata *about* code, not evidence of what the
 * person built: it cannot answer "what problem did this solve" or "what did you
 * contribute", and it produced no technologies beyond the single language
 * GitHub reports as primary. Reading the README and the full language breakdown
 * is what makes the import worth having.
 *
 * What it deliberately does not do is infer skill from activity. A repository
 * the user forked and never touched is not experience, and commit counts are
 * not proficiency — so nothing is claimed that the repository's own content
 * does not state.
 */
import { githubFetch } from "../oauth";

export interface GithubRepoDocument {
  id: string;
  name: string;
  fullName: string;
  url: string;
  text: string;
  createdYear?: string;
}

interface Repo {
  id: number;
  name: string;
  full_name: string;
  description: string | null;
  html_url: string;
  language: string | null;
  topics?: string[];
  fork: boolean;
  archived: boolean;
  stargazers_count: number;
  forks_count: number;
  created_at: string;
  updated_at: string;
  pushed_at: string;
  size: number;
  homepage?: string | null;
  license?: { name?: string } | null;
}

/** Repositories fetched per import. */
const MAX_REPOS = 20;
/** README characters kept — enough for the overview without the full manual. */
const README_LIMIT = 8000;

async function fetchReadme(fullName: string, token: string): Promise<string> {
  try {
    const res = await githubFetch(`/repos/${fullName}/readme`, token);
    if (!res?.content) return "";
    const decoded = Buffer.from(res.content, res.encoding === "base64" ? "base64" : "utf8").toString("utf8");
    return decoded.slice(0, README_LIMIT);
  } catch {
    // Not every repository has a README, and a missing one is not an error.
    return "";
  }
}

async function fetchLanguages(fullName: string, token: string): Promise<string[]> {
  try {
    const langs = await githubFetch(`/repos/${fullName}/languages`, token);
    // Ordered by bytes of code, so the dominant languages come first.
    return Object.entries(langs ?? {})
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .map(([name]) => name);
  } catch {
    return [];
  }
}

/**
 * Strips markdown noise from a README so the extractor sees prose rather than
 * badge URLs and HTML. Badges in particular are pure link soup and would
 * otherwise dominate the extracted "links".
 */
function cleanReadme(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s*[-*+]\s+/gm, "- ")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Renders a repository as a document.
 *
 * Written as labelled prose rather than JSON because the extractor's evidence
 * rule requires quotable sentences: it must be able to copy a span of this text
 * verbatim to justify every entity it produces.
 */
function repoToText(repo: Repo, languages: string[], readme: string): string {
  const lines: string[] = [
    `Software project: ${repo.name}`,
    `Repository: ${repo.full_name}`,
    `URL: ${repo.html_url}`,
  ];

  if (repo.description) lines.push(`Description: ${repo.description}`);
  if (languages.length) lines.push(`Languages used: ${languages.join(", ")}`);
  if (repo.topics?.length) lines.push(`Topics: ${repo.topics.join(", ")}`);
  if (repo.homepage) lines.push(`Live site: ${repo.homepage}`);
  if (repo.license?.name) lines.push(`License: ${repo.license.name}`);

  lines.push(`Created: ${repo.created_at.slice(0, 10)}`);
  lines.push(`Last updated: ${repo.pushed_at?.slice(0, 10) ?? repo.updated_at.slice(0, 10)}`);

  // Stars and forks are recorded as observed counts, not as achievements —
  // the extractor is told elsewhere never to turn them into claimed impact.
  if (repo.stargazers_count > 0) lines.push(`GitHub stars: ${repo.stargazers_count}`);
  if (repo.forks_count > 0) lines.push(`GitHub forks: ${repo.forks_count}`);

  const cleaned = cleanReadme(readme);
  if (cleaned) lines.push(`\nREADME:\n${cleaned}`);

  return lines.join("\n");
}

export interface GithubImportPlan {
  documents: GithubRepoDocument[];
  /** Repositories examined but not imported, and why. */
  skipped: { name: string; reason: string }[];
  profile?: { login: string; name?: string; bio?: string; location?: string; blog?: string; htmlUrl: string };
}

/**
 * Builds the import plan: fetches the profile and the user's own repositories,
 * enriches each with languages and README, and reports what was skipped.
 *
 * Forks and archived repositories are excluded by default because they are
 * usually not the user's own work — importing them would put someone else's
 * project on the user's portfolio.
 */
export async function planGithubImport(
  token: string,
  opts: { includeForks?: boolean } = {},
): Promise<GithubImportPlan> {
  const skipped: { name: string; reason: string }[] = [];

  let profile: GithubImportPlan["profile"];
  try {
    const me = await githubFetch("/user", token);
    profile = {
      login: me.login,
      ...(me.name ? { name: me.name } : {}),
      ...(me.bio ? { bio: me.bio } : {}),
      ...(me.location ? { location: me.location } : {}),
      ...(me.blog ? { blog: me.blog } : {}),
      htmlUrl: me.html_url,
    };
  } catch {
    // Profile is a bonus; repositories are the point of the import.
  }

  const repos: Repo[] = await githubFetch(
    "/user/repos?per_page=100&sort=pushed&affiliation=owner",
    token,
  );

  const candidates = repos.filter((repo) => {
    if (!opts.includeForks && repo.fork) {
      skipped.push({ name: repo.full_name, reason: "fork of another repository" });
      return false;
    }
    if (repo.archived) {
      skipped.push({ name: repo.full_name, reason: "archived" });
      return false;
    }
    if (repo.size === 0) {
      skipped.push({ name: repo.full_name, reason: "empty repository" });
      return false;
    }
    return true;
  });

  const selected = candidates.slice(0, MAX_REPOS);
  for (const repo of candidates.slice(MAX_REPOS)) {
    skipped.push({ name: repo.full_name, reason: `beyond the ${MAX_REPOS}-repository import limit` });
  }

  const documents: GithubRepoDocument[] = [];
  for (const repo of selected) {
    const [languages, readme] = await Promise.all([
      fetchLanguages(repo.full_name, token),
      fetchReadme(repo.full_name, token),
    ]);

    const text = repoToText(repo, languages, readme);
    // A repository with no description, no README and no detected language has
    // nothing an extractor could ground a claim in.
    if (!repo.description && !readme && !languages.length) {
      skipped.push({ name: repo.full_name, reason: "no description, README or detected language" });
      continue;
    }

    documents.push({
      id: `gh_${repo.id}`,
      name: repo.name,
      fullName: repo.full_name,
      url: repo.html_url,
      text,
      createdYear: repo.created_at.slice(0, 4),
    });
  }

  return { documents, skipped, ...(profile ? { profile } : {}) };
}

/** Renders the GitHub profile itself as a document. */
export function profileToText(profile: NonNullable<GithubImportPlan["profile"]>): string {
  const lines = [`GitHub profile: ${profile.login}`, `URL: ${profile.htmlUrl}`];
  if (profile.name) lines.push(`Name: ${profile.name}`);
  if (profile.bio) lines.push(`Bio: ${profile.bio}`);
  if (profile.location) lines.push(`Location: ${profile.location}`);
  if (profile.blog) lines.push(`Website: ${profile.blog}`);
  return lines.join("\n");
}
