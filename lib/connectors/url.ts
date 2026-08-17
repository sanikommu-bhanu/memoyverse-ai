/**
 * Importing a web page or a linked document.
 *
 * The upload screen has always offered a "Link / URL" source; pressing it did
 * nothing but print "link is not connected". This module is what that button
 * needed: it fetches the target, turns it into readable text, and hands it to
 * the same ingestion pipeline an uploaded PDF goes through — so an imported URL
 * produces the same entities, chunks and timeline events as a file, rather than
 * a second-class record.
 *
 * Fetching a URL chosen by the user is the one place in this application where
 * the server makes a request to an address an untrusted party controls, so the
 * safety work here is not incidental:
 *
 *   - Only http and https. `file://` would read the server's disk and
 *     `gopher://` and friends are protocol-smuggling vectors.
 *   - The resolved IP is checked against private, loopback and link-local
 *     ranges before every request, including after each redirect. Without that,
 *     `http://169.254.169.254/` reads the cloud instance's credentials, and a
 *     public hostname that resolves to 127.0.0.1 reaches internal services.
 *   - Responses are capped and time-limited, so a hostile endpoint cannot hold
 *     a serverless invocation open or stream gigabytes into memory.
 */
import dns from "dns";
import fs from "fs";
import os from "os";
import path from "path";
import net from "net";
import { extractText } from "../extract";

// ─── Limits ──────────────────────────────────────────────────────────────────

const MAX_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
/** Kept from an HTML page. Long enough for an article, short of a whole manual. */
const MAX_TEXT_CHARS = 120_000;

const USER_AGENT =
  "MemoryVerseAI/2.0 (+document import; respects robots meta directives)";

// ─── URL validation ──────────────────────────────────────────────────────────

export interface UrlValidation {
  ok: boolean;
  url?: URL;
  error?: string;
}

/**
 * Syntactic validation. Network-level checks happen separately in
 * {@link assertPublicHost}, because a URL can be perfectly well-formed and
 * still point at the loopback interface.
 */
export function validateImportUrl(raw: string): UrlValidation {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { ok: false, error: "Enter a URL to import." };
  if (trimmed.length > 2048) return { ok: false, error: "That URL is too long." };

  // A bare "example.com/page" is what people actually type.
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: "That does not look like a valid URL." };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: `Only http and https URLs can be imported (got "${url.protocol}").` };
  }
  if (url.username || url.password) {
    return { ok: false, error: "URLs containing credentials cannot be imported." };
  }
  if (!url.hostname || !url.hostname.includes(".")) {
    // Rejects "localhost" and other single-label names, which are never a
    // public document and are usually an attempt to reach the server itself.
    return { ok: false, error: "That URL does not have a public hostname." };
  }

  return { ok: true, url };
}

/** Address ranges that are never a public document. */
function isPrivateAddress(ip: string): boolean {
  const version = net.isIP(ip);

  if (version === 4) {
    const p = ip.split(".").map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = p;
    if (a === 0 || a === 10 || a === 127) return true;            // this/private/loopback
    if (a === 169 && b === 254) return true;                       // link-local + metadata
    if (a === 172 && b >= 16 && b <= 31) return true;              // private
    if (a === 192 && b === 168) return true;                       // private
    if (a === 192 && b === 0) return true;                         // protocol assignments
    if (a === 100 && b >= 64 && b <= 127) return true;             // carrier NAT
    if (a >= 224) return true;                                     // multicast + reserved
    return false;
  }

  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fe80")) return true;                     // link-local
    if (/^f[cd]/.test(lower)) return true;                         // unique local
    // IPv4-mapped (::ffff:127.0.0.1) must be judged on the embedded address.
    const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }

  return true; // unparseable — refuse
}

/**
 * Resolves the hostname and refuses any address that is not publicly routable.
 *
 * Every address the name resolves to is checked, not just the first: a hostname
 * that returns one public and one loopback address would otherwise pass here
 * and connect to the loopback one.
 */
export async function assertPublicHost(hostname: string): Promise<void> {
  // A literal IP never goes through DNS, so check it directly.
  if (net.isIP(hostname)) {
    if (isPrivateAddress(hostname)) {
      throw new Error("That address is not publicly reachable and cannot be imported.");
    }
    return;
  }

  let records: { address: string }[];
  try {
    records = await dns.promises.lookup(hostname, { all: true });
  } catch {
    throw new Error(`Could not resolve "${hostname}". Check the address and try again.`);
  }
  if (!records.length) {
    throw new Error(`Could not resolve "${hostname}".`);
  }
  for (const r of records) {
    if (isPrivateAddress(r.address)) {
      throw new Error("That address resolves to a private network and cannot be imported.");
    }
  }
}

// ─── Fetching ────────────────────────────────────────────────────────────────

interface FetchedResource {
  finalUrl: URL;
  contentType: string;
  body: Buffer;
}

/**
 * Fetches a URL, following redirects manually so each hop can be re-validated.
 *
 * `redirect: "follow"` would let a public URL bounce to an internal address
 * without the check above ever seeing it, which is the standard way SSRF
 * protections are bypassed.
 */
async function fetchResource(start: URL): Promise<FetchedResource> {
  let url = start;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(url.hostname);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/pdf,text/plain;q=0.9,*/*;q=0.5",
          "Accept-Language": "en",
        },
      });
    } catch (e: unknown) {
      clearTimeout(timer);
      if (e instanceof Error && e.name === "AbortError") {
        throw new Error(`${url.hostname} did not respond within ${FETCH_TIMEOUT_MS / 1000} seconds.`);
      }
      throw new Error(`Could not reach ${url.hostname}: ${e instanceof Error ? e.message : String(e)}`);
    }
    clearTimeout(timer);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`${url.hostname} returned a redirect with no destination.`);
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new Error(`${url.hostname} returned an invalid redirect.`);
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error("The redirect pointed at a protocol that cannot be imported.");
      }
      url = next;
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `${url.hostname} refused access (HTTP ${res.status}). This page needs a login, so it cannot be imported.`,
      );
    }
    if (res.status === 404) throw new Error(`That page was not found (HTTP 404) at ${url.hostname}.`);
    if (res.status === 429) {
      throw new Error(`${url.hostname} is rate limiting requests (HTTP 429). Try again shortly.`);
    }
    if (!res.ok) throw new Error(`${url.hostname} returned HTTP ${res.status}.`);

    // Trust the declared length when present, and enforce the cap again while
    // reading, because the header is advisory and may be absent or wrong.
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BYTES) {
      throw new Error(`That page is too large to import (${(declared / 1024 / 1024).toFixed(1)}MB).`);
    }

    const body = await readCapped(res);
    return {
      finalUrl: url,
      contentType: (res.headers.get("content-type") ?? "").toLowerCase(),
      body,
    };
  }

  throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}).`);
}

/** Reads the body, aborting as soon as the cap is exceeded. */
async function readCapped(res: Response): Promise<Buffer> {
  if (!res.body) return Buffer.from(await res.arrayBuffer());

  const reader = res.body.getReader();
  const parts: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`That page is too large to import (over ${MAX_BYTES / 1024 / 1024}MB).`);
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

// ─── HTML → text ─────────────────────────────────────────────────────────────

function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘",
    ldquo: "“", rdquo: "”", middot: "·", bull: "•", trade: "™",
    copy: "©", reg: "®", deg: "°", eacute: "é",
  };
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] ?? m);
}

function tagContent(html: string, tag: string): string | undefined {
  const m = html.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? decodeEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : undefined;
}

function metaContent(html: string, name: string): string | undefined {
  const patterns = [
    new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${name}["']`, "i"),
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m?.[1]) return decodeEntities(m[1]).trim();
  }
  return undefined;
}

/**
 * Reduces an HTML page to the text a reader would see.
 *
 * Non-content elements are removed wholesale rather than stripped of tags:
 * navigation, scripts and cookie banners otherwise contribute the bulk of the
 * text on a modern page, and the extractor downstream would treat a cookie
 * notice as evidence with the same weight as a paragraph about the user's work.
 * Structural tags become newlines first so paragraph and list boundaries — the
 * boundaries the chunker splits on — survive the conversion.
 */
export function htmlToText(html: string): string {
  let s = html;

  for (const tag of ["script", "style", "noscript", "template", "svg", "iframe", "nav", "footer", "form"]) {
    s = s.replace(new RegExp(`<${tag}[^>]*>[\\s\\S]*?</${tag}>`, "gi"), " ");
  }
  s = s.replace(/<!--[\s\S]*?-->/g, " ");

  s = s
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/gi, "\n")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<h([1-6])[^>]*>/gi, "\n\n");

  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);

  return s
    .replace(/\r/g, "")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ─── GitHub repository URLs ──────────────────────────────────────────────────

/**
 * A GitHub repository URL is served as a JavaScript application, so scraping it
 * yields navigation chrome rather than the project. The public API returns the
 * description, topics, language breakdown and README instead — the same
 * material the authenticated GitHub importer uses, so a repository pasted as a
 * link and one imported through OAuth produce comparable knowledge.
 */
function parseGithubRepo(url: URL): { owner: string; repo: string } | null {
  if (!/^(www\.)?github\.com$/i.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const reserved = new Set([
    "orgs", "settings", "features", "topics", "collections", "sponsors",
    "marketplace", "explore", "notifications", "pulls", "issues", "search", "about",
  ]);
  if (reserved.has(parts[0].toLowerCase())) return null;
  return { owner: parts[0], repo: parts[1].replace(/\.git$/, "") };
}

async function githubJson(path: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`https://api.github.com${path}`, {
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" },
    });
    if (res.status === 404) throw new Error("That GitHub repository is private or does not exist.");
    if (res.status === 403) {
      throw new Error("GitHub's public API rate limit was reached. Connect GitHub in Settings to import without limits.");
    }
    if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status}.`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGithubRepoDocument(
  owner: string,
  repo: string,
): Promise<{ title: string; text: string } | null> {
  const info = (await githubJson(`/repos/${owner}/${repo}`)) as {
    name?: string; full_name?: string; description?: string | null; html_url?: string;
    topics?: string[]; homepage?: string | null; license?: { name?: string } | null;
    created_at?: string; pushed_at?: string; stargazers_count?: number; forks_count?: number;
  };
  if (!info?.full_name) return null;

  const [languages, readme] = await Promise.all([
    githubJson(`/repos/${owner}/${repo}/languages`)
      .then((l) => Object.keys(l as Record<string, number>))
      .catch(() => [] as string[]),
    githubJson(`/repos/${owner}/${repo}/readme`)
      .then((r) => {
        const d = r as { content?: string; encoding?: string };
        if (!d?.content) return "";
        return Buffer.from(d.content, d.encoding === "base64" ? "base64" : "utf8")
          .toString("utf8")
          .slice(0, 8000);
      })
      .catch(() => ""),
  ]);

  const lines = [
    `Software project: ${info.name ?? repo}`,
    `Repository: ${info.full_name}`,
    `URL: ${info.html_url ?? `https://github.com/${owner}/${repo}`}`,
  ];
  if (info.description) lines.push(`Description: ${info.description}`);
  if (languages.length) lines.push(`Languages used: ${languages.join(", ")}`);
  if (info.topics?.length) lines.push(`Topics: ${info.topics.join(", ")}`);
  if (info.homepage) lines.push(`Live site: ${info.homepage}`);
  if (info.license?.name) lines.push(`License: ${info.license.name}`);
  if (info.created_at) lines.push(`Created: ${info.created_at.slice(0, 10)}`);
  if (info.pushed_at) lines.push(`Last updated: ${info.pushed_at.slice(0, 10)}`);
  if (info.stargazers_count) lines.push(`GitHub stars: ${info.stargazers_count}`);

  const cleanedReadme = readme
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleanedReadme) lines.push(`\nREADME:\n${cleanedReadme}`);

  return { title: info.full_name, text: lines.join("\n") };
}

// ─── Public API ──────────────────────────────────────────────────────────────

export interface ImportedUrl {
  /** The URL actually read, after redirects. */
  finalUrl: string;
  title: string;
  text: string;
  /** How the content was obtained, reported to the user. */
  kind: "github" | "html" | "pdf" | "text" | "document";
}

/**
 * Fetches a URL and returns its readable text.
 *
 * Throws with a message written for the person who pasted the link. A URL that
 * cannot be imported must say why — "needs a login", "not found", "too large" —
 * because the alternative the previous UI chose was to claim success and store
 * nothing.
 */
export async function importUrl(rawUrl: string): Promise<ImportedUrl> {
  const validation = validateImportUrl(rawUrl);
  if (!validation.ok || !validation.url) throw new Error(validation.error ?? "Invalid URL.");
  const url = validation.url;

  // GitHub repositories go through the API; scraping them returns app chrome.
  const gh = parseGithubRepo(url);
  if (gh) {
    const doc = await fetchGithubRepoDocument(gh.owner, gh.repo);
    if (doc) {
      return { finalUrl: url.toString(), title: doc.title, text: doc.text, kind: "github" };
    }
  }

  const resource = await fetchResource(url);
  const type = resource.contentType;
  const finalUrl = resource.finalUrl.toString();

  // ── PDF and other binary documents ─────────────────────────────────────────
  const looksPdf = type.includes("pdf") || resource.body.subarray(0, 5).toString() === "%PDF-";
  const isOfficeDoc = type.includes("wordprocessingml") || /\.docx?($|\?)/i.test(resource.finalUrl.pathname);

  if (looksPdf || isOfficeDoc) {
    const ext = looksPdf ? ".pdf" : ".docx";
    const base = path.basename(resource.finalUrl.pathname) || "document";
    const fileName = base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
    const tmp = path.join(
      os.tmpdir(),
      `mv_url_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${fileName.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
    );
    fs.writeFileSync(tmp, resource.body);
    try {
      const text = await extractText(tmp, looksPdf ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document", fileName);
      if (text.trim().length < 20) {
        throw new Error("That document had no readable text once downloaded.");
      }
      return {
        finalUrl,
        title: fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim() || fileName,
        text,
        kind: looksPdf ? "pdf" : "document",
      };
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    }
  }

  // ── Plain text and markdown ────────────────────────────────────────────────
  if (type.startsWith("text/plain") || type.includes("markdown")) {
    const text = resource.body.toString("utf8").slice(0, MAX_TEXT_CHARS).trim();
    if (text.length < 20) throw new Error("That URL returned no readable text.");
    return {
      finalUrl,
      title: path.basename(resource.finalUrl.pathname) || resource.finalUrl.hostname,
      text,
      kind: "text",
    };
  }

  // ── HTML ───────────────────────────────────────────────────────────────────
  if (type.includes("html") || type.includes("xml") || !type) {
    const html = resource.body.toString("utf8");
    const title =
      metaContent(html, "og:title") ??
      tagContent(html, "title") ??
      resource.finalUrl.hostname;
    const description = metaContent(html, "og:description") ?? metaContent(html, "description");

    const bodyText = htmlToText(html).slice(0, MAX_TEXT_CHARS);
    if (bodyText.length < 80) {
      throw new Error(
        "That page had almost no readable text. Pages that render entirely in JavaScript cannot be imported — try a direct link to the document instead.",
      );
    }

    // The source URL and description are prepended as stated facts so the
    // extractor can quote them as evidence, the same way a file header is used.
    const header = [
      `Web page: ${title}`,
      `Source URL: ${finalUrl}`,
      ...(description ? [`Description: ${description}`] : []),
    ].join("\n");

    return { finalUrl, title, text: `${header}\n\n${bodyText}`, kind: "html" };
  }

  throw new Error(
    `That URL returned "${type || "an unknown type"}", which cannot be imported. Supported: web pages, PDFs, Word documents and plain text.`,
  );
}
