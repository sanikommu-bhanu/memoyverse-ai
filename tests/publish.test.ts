/**
 * Tests for portfolio publishing.
 *
 * The interesting properties are about identity and continuity: a slug must
 * resolve to exactly one owner, and republishing must not break a link its
 * owner has already given to someone else.
 */
import { beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import {
  getPublicationBySlug,
  getPublicationForUser,
  publishPortfolio,
  slugFor,
  toSummary,
  unpublishPortfolio,
} from "@/lib/portfolio/publish";

const LOCAL_FILE = path.join(os.tmpdir(), "memoryverse_data", "portfolios.json");

beforeEach(() => {
  try {
    fs.unlinkSync(LOCAL_FILE);
  } catch {
    /* nothing published yet */
  }
});

describe("slugFor", () => {
  it("builds a readable slug from a name", () => {
    expect(slugFor("Priya Narayanan")).toMatch(/^priya-narayanan-[0-9a-f]{4}$/);
  });

  it("adds randomness so a slug cannot be derived from a name alone", () => {
    // Otherwise anyone who can spell a person's name can find their portfolio,
    // which makes "published" mean "listed" rather than "shareable".
    const a = slugFor("Priya Narayanan");
    const b = slugFor("Priya Narayanan");
    expect(a).not.toBe(b);
  });

  it("handles names that reduce to nothing", () => {
    expect(slugFor("!!!")).toMatch(/^portfolio-[0-9a-f]{4}$/);
    expect(slugFor("")).toMatch(/^portfolio-[0-9a-f]{4}$/);
  });

  it("does not mint a slug that collides with a real route", () => {
    expect(slugFor("api")).toMatch(/^portfolio-[0-9a-f]{4}$/);
    expect(slugFor("Settings")).toMatch(/^portfolio-[0-9a-f]{4}$/);
  });

  it("strips characters that would break a URL", () => {
    expect(slugFor("Ana María O'Brien-Smith")).toMatch(/^ana-maria-o-brien-smith-[0-9a-f]{4}$/);
  });

  it("folds an accent into its base letter instead of splitting the word", () => {
    // NFKD leaves a combining mark behind; treating it as a separator would
    // hyphenate the middle of a name.
    expect(slugFor("José Müller")).toMatch(/^jose-muller-[0-9a-f]{4}$/);
  });
});

describe("publishPortfolio", () => {
  it("creates a resolvable publication owned by one user", async () => {
    const pub = await publishPortfolio("user-a", "Priya Narayanan", ["Projects", "Skills"]);

    const resolved = await getPublicationBySlug(pub.slug);
    expect(resolved?.uid).toBe("user-a");
    expect(resolved?.sections).toEqual(["Projects", "Skills"]);
    expect(resolved?.views).toBe(0);
  });

  it("keeps the same link and view count when republished", async () => {
    // The link is already in someone else's inbox by the time the user changes
    // their section selection. Minting a new slug would silently break it.
    const first = await publishPortfolio("user-a", "Priya Narayanan", ["Projects"]);

    const all = JSON.parse(fs.readFileSync(LOCAL_FILE, "utf-8"));
    all[first.slug].views = 17;
    fs.writeFileSync(LOCAL_FILE, JSON.stringify(all));

    const second = await publishPortfolio("user-a", "Priya Narayanan", ["Projects", "Contact"]);
    expect(second.slug).toBe(first.slug);
    expect(second.views).toBe(17);
    expect(second.sections).toEqual(["Projects", "Contact"]);
    expect(second.publishedAt).toBe(first.publishedAt);
  });

  it("gives two users separate publications", async () => {
    const a = await publishPortfolio("user-a", "Priya Narayanan", ["Projects"]);
    const b = await publishPortfolio("user-b", "Priya Narayanan", ["Projects"]);

    expect(a.slug).not.toBe(b.slug);
    expect((await getPublicationBySlug(a.slug))?.uid).toBe("user-a");
    expect((await getPublicationBySlug(b.slug))?.uid).toBe("user-b");
  });
});

describe("unpublishPortfolio", () => {
  it("stops the link resolving", async () => {
    const pub = await publishPortfolio("user-a", "Priya Narayanan", ["Projects"]);
    expect(await getPublicationBySlug(pub.slug)).toBeTruthy();

    expect(await unpublishPortfolio("user-a")).toBe(true);
    expect(await getPublicationBySlug(pub.slug)).toBeNull();
    expect(await getPublicationForUser("user-a")).toBeNull();
  });

  it("reports nothing to do when the user never published", async () => {
    expect(await unpublishPortfolio("user-none")).toBe(false);
  });
});

describe("getPublicationBySlug", () => {
  it("returns null for a missing or oversized slug rather than throwing", async () => {
    expect(await getPublicationBySlug("does-not-exist")).toBeNull();
    expect(await getPublicationBySlug("")).toBeNull();
    expect(await getPublicationBySlug("x".repeat(500))).toBeNull();
  });
});

describe("toSummary", () => {
  it("builds an absolute link and never leaks the owner", async () => {
    const pub = await publishPortfolio("user-a", "Priya Narayanan", ["Projects"]);
    const summary = toSummary(pub, "https://example.com/");

    expect(summary.url).toBe(`https://example.com/p/${pub.slug}`);
    // The uid identifies the account. It has no business in a payload whose
    // whole purpose is to be copied and pasted somewhere public.
    expect(JSON.stringify(summary)).not.toContain("user-a");
  });
});
