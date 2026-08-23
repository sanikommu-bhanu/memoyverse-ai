/**
 * Publishing a portfolio to a public URL.
 *
 * What gets stored is a *publication record* — the slug, the owner, which
 * sections were chosen, and the view counters — and never the rendered page.
 * The page is built from the owner's live knowledge every time it is served.
 *
 * That is the difference between a published portfolio and an exported file,
 * and it is the whole reason this exists. A frozen copy is stale the moment its
 * author uploads their next certificate, and they have to remember to publish
 * again for the link they already gave a recruiter to tell the truth. Rendering
 * on read means the link is correct forever: new documents appear on it
 * automatically, corrections propagate, and improvements to the renderer reach
 * every portfolio ever published without anyone republishing anything.
 *
 * It also keeps the record tiny. Portfolio HTML runs to a hundred kilobytes and
 * more, which is an awkward thing to put in a Firestore document with a one
 * megabyte ceiling; the record here is a few hundred bytes.
 *
 * The slug lives in a top-level collection rather than under the owner, because
 * the visitor resolving it has no uid — resolving a slug *is* how the owner is
 * discovered.
 */
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { adminDB, isAdminConfigured } from "../firebaseAdmin";
import { pruneUndefined } from "../knowledge/store";

export interface Publication {
  /** The public path segment: /p/{slug}. */
  slug: string;
  /** Owner. Never sent to a visitor. */
  uid: string;
  /** Section selection at publish time, applied on every render. */
  sections: string[];
  publishedAt: string;
  updatedAt: string;
  /** Total page views, excluding the owner's own previews. */
  views: number;
  lastViewedAt?: string;
}

/** What the owner is shown about their own publication. */
export interface PublicationSummary {
  slug: string;
  url: string;
  sections: string[];
  publishedAt: string;
  updatedAt: string;
  views: number;
  lastViewedAt?: string;
}

// ─── Slugs ───────────────────────────────────────────────────────────────────

/**
 * Words that would make a portfolio URL collide with a real route or read as
 * something it is not.
 */
const RESERVED_SLUGS = new Set([
  "api", "app", "admin", "auth", "login", "logout", "signup", "settings", "profile",
  "new", "edit", "delete", "p", "portfolio", "resume", "about", "help", "support",
  "static", "public", "assets", "favicon", "robots", "sitemap", "www", "null", "undefined",
]);

/**
 * A readable slug from the owner's name, plus a short random suffix.
 *
 * The name half is what makes the link worth sending to anyone —
 * `/p/priya-narayanan-7f3a` is a link a person will paste into an application,
 * and `/p/8c1d44f2e9` is not. The random half is what stops the URL from being
 * guessable from a name alone, so a portfolio is shared by its owner rather
 * than discovered by anyone who can spell them.
 */
export function slugFor(name: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    // Combining marks are removed rather than treated as separators. NFKD
    // splits "í" into "i" plus a combining acute, and letting the generic
    // separator rule see that mark turns "María" into "mari-a" — a hyphen
    // through the middle of a name, in the URL its owner shows to employers.
    .replace(/\p{Mark}+/gu, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");

  const safe = base && !RESERVED_SLUGS.has(base) ? base : "portfolio";
  // Four bytes of randomness: enough that the suffix cannot be guessed, short
  // enough that the URL still reads as a name.
  return `${safe}-${crypto.randomBytes(2).toString("hex")}`;
}

// ─── Backends ────────────────────────────────────────────────────────────────

function firestoreActive(): boolean {
  if (!isAdminConfigured()) return false;
  if (adminDB() === null) {
    throw new Error(
      "Firebase Admin is configured but failed to initialise, so portfolios cannot be published safely.",
    );
  }
  return true;
}

const LOCAL_DIR = path.join(os.tmpdir(), "memoryverse_data");
const LOCAL_FILE = path.join(LOCAL_DIR, "portfolios.json");

function readLocal(): Record<string, Publication> {
  try {
    if (!fs.existsSync(LOCAL_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(LOCAL_FILE, "utf-8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocal(all: Record<string, Publication>): void {
  if (!fs.existsSync(LOCAL_DIR)) fs.mkdirSync(LOCAL_DIR, { recursive: true });
  fs.writeFileSync(LOCAL_FILE, JSON.stringify(all, null, 2));
}

function publicationsCol() {
  const db = adminDB();
  if (!db) throw new Error("Firestore is not available");
  return db.collection("portfolios");
}

// ─── Operations ──────────────────────────────────────────────────────────────

/** The owner's existing publication, if they have one. */
export async function getPublicationForUser(uid: string): Promise<Publication | null> {
  if (firestoreActive()) {
    const snap = await publicationsCol().where("uid", "==", uid).limit(1).get();
    return snap.empty ? null : (snap.docs[0].data() as Publication);
  }
  return Object.values(readLocal()).find((p) => p.uid === uid) ?? null;
}

/** Resolves a public slug. Returns null rather than throwing for a bad link. */
export async function getPublicationBySlug(slug: string): Promise<Publication | null> {
  if (!slug || slug.length > 64) return null;
  if (firestoreActive()) {
    const doc = await publicationsCol().doc(slug).get();
    return doc.exists ? (doc.data() as Publication) : null;
  }
  return readLocal()[slug] ?? null;
}

/**
 * Publishes, or updates an existing publication in place.
 *
 * Republishing deliberately keeps the same slug and view count. The link is the
 * artifact the user has already given to other people, so changing which
 * sections are shown must not invalidate it — and resetting the counter would
 * throw away the only record of whether anyone read it.
 */
export async function publishPortfolio(
  uid: string,
  name: string,
  sections: string[],
): Promise<Publication> {
  const existing = await getPublicationForUser(uid);
  const now = new Date().toISOString();

  const publication: Publication = existing
    ? { ...existing, sections, updatedAt: now }
    : {
        slug: slugFor(name),
        uid,
        sections,
        publishedAt: now,
        updatedAt: now,
        views: 0,
      };

  const clean = pruneUndefined(publication);
  if (firestoreActive()) {
    await publicationsCol().doc(publication.slug).set(clean);
  } else {
    const all = readLocal();
    all[publication.slug] = clean;
    writeLocal(all);
  }
  return publication;
}

/** Takes a portfolio offline. The link stops resolving immediately. */
export async function unpublishPortfolio(uid: string): Promise<boolean> {
  const existing = await getPublicationForUser(uid);
  if (!existing) return false;

  if (firestoreActive()) {
    await publicationsCol().doc(existing.slug).delete();
  } else {
    const all = readLocal();
    delete all[existing.slug];
    writeLocal(all);
  }
  return true;
}

/**
 * Counts a view.
 *
 * Never awaited by the response path and never allowed to throw: a portfolio
 * must render for its visitor whether or not the counter could be written. An
 * analytics failure that takes the page down with it would be a strictly worse
 * outcome than an undercount.
 */
export async function recordView(slug: string): Promise<void> {
  try {
    const now = new Date().toISOString();
    if (firestoreActive()) {
      const { FieldValue } = await import("firebase-admin/firestore");
      await publicationsCol()
        .doc(slug)
        .update({ views: FieldValue.increment(1), lastViewedAt: now });
      return;
    }
    const all = readLocal();
    const record = all[slug];
    if (!record) return;
    record.views = (record.views ?? 0) + 1;
    record.lastViewedAt = now;
    writeLocal(all);
  } catch {
    /* see the note above — an uncounted view is not a failure worth surfacing */
  }
}

/** Shapes a publication for its owner, adding the absolute URL. */
export function toSummary(publication: Publication, origin: string): PublicationSummary {
  return {
    slug: publication.slug,
    url: `${origin.replace(/\/+$/, "")}/p/${publication.slug}`,
    sections: publication.sections,
    publishedAt: publication.publishedAt,
    updatedAt: publication.updatedAt,
    views: publication.views ?? 0,
    ...(publication.lastViewedAt ? { lastViewedAt: publication.lastViewedAt } : {}),
  };
}
