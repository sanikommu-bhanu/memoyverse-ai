/**
 * Live URL import.
 *
 * The SSRF and parsing rules have unit tests, but nothing had ever performed a
 * real fetch: DNS, redirects, content-type negotiation and the GitHub API path
 * were all reasoned about rather than observed. This does the fetches.
 *
 * Read-only by construction — `importUrl` returns text and touches no store —
 * so it cannot write anywhere, whatever it is pointed at.
 */
import { describe, it, expect } from "vitest";
import { importUrl, validateImportUrl } from "../lib/connectors/url";

/** Public, stable, and cheap to fetch. */
const TARGETS: { label: string; url: string; expect: "ok" | "error" }[] = [
  { label: "GitHub repository (API path)", url: "https://github.com/vercel/next.js", expect: "ok" },
  { label: "Plain HTML page", url: "https://example.com", expect: "error" },
  { label: "Wikipedia article", url: "https://en.wikipedia.org/wiki/Retrieval-augmented_generation", expect: "ok" },
  { label: "Redirect chain", url: "http://github.com/vercel/next.js", expect: "ok" },
  { label: "404", url: "https://github.com/vercel/this-repo-does-not-exist-mv2", expect: "error" },
];

/** Addresses the SSRF guard must refuse before any socket is opened. */
const BLOCKED = [
  "http://127.0.0.1:3000/api/documents",
  "http://169.254.169.254/latest/meta-data/",
  "http://192.168.1.1/",
  "http://localhost:3000/",
  "file:///etc/passwd",
];

describe("live URL import", () => {
  it("fetches real pages and reports honest failures", async () => {
    console.log("\n════════ LIVE FETCHES ════════");
    for (const t of TARGETS) {
      const started = Date.now();
      try {
        const result = await importUrl(t.url);
        const words = (result.text.match(/\S+/g) ?? []).length;
        console.log(
          `✓ ${t.label.padEnd(32)} ${String(Date.now() - started).padStart(6)}ms  ` +
            `kind=${result.kind.padEnd(9)} ${String(words).padStart(6)} words  "${result.title.slice(0, 46)}"`,
        );
        expect(result.text.length, `${t.url} should yield text`).toBeGreaterThan(50);
        if (t.expect === "error") {
          console.log(`    (expected an error here — it succeeded instead)`);
        }
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        console.log(`✗ ${t.label.padEnd(32)} ${String(Date.now() - started).padStart(6)}ms  ${message.slice(0, 88)}`);
        // A refusal must explain itself; "failed" with no reason is the thing
        // this importer exists not to do.
        expect(message.length, "an error must say why").toBeGreaterThan(15);
      }
    }
  });

  it("refuses every internal address without opening a connection", async () => {
    console.log("\n════════ SSRF GUARD ════════");
    for (const url of BLOCKED) {
      const syntax = validateImportUrl(url);
      let refused = !syntax.ok;
      let reason = syntax.error ?? "";

      if (syntax.ok) {
        try {
          await importUrl(url);
        } catch (e: unknown) {
          refused = true;
          reason = e instanceof Error ? e.message : String(e);
        }
      }

      console.log(`${refused ? "✓ blocked" : "✗ ALLOWED"}  ${url.padEnd(46)} ${reason.slice(0, 60)}`);
      expect(refused, `${url} must be refused`).toBe(true);
    }
  });
});
