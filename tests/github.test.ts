/**
 * GitHub connection and import.
 *
 * The reported symptom was "GitHub does not connect", and the cause was not in
 * the OAuth code at all: the configured callback origin pointed at a port the
 * app was not serving, so the consent screen sent the browser somewhere that
 * could never complete the exchange. Nothing threw, so nothing was reported.
 * These tests cover the failure modes a real connection hits — revoked tokens,
 * rate limits, and accounts with nothing importable.
 *
 * The GitHub API is driven through a stubbed global fetch rather than a mocked
 * module, so the real githubFetch and planGithubImport code paths execute.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { githubFetch } from "@/lib/oauth";
import { planGithubImport } from "@/lib/connectors/github";

type Route = (url: string) => { status: number; body: unknown; headers?: Record<string, string> };

let route: Route;
const realFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    const { status, body, headers } = route(url);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...(headers ?? {}) },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function repo(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "crop-detector",
    full_name: "priyan/crop-detector",
    description: "Leaf disease classifier",
    html_url: "https://github.com/priyan/crop-detector",
    language: "Python",
    topics: ["ml"],
    fork: false,
    archived: false,
    stargazers_count: 4,
    forks_count: 0,
    created_at: "2024-01-10T00:00:00Z",
    updated_at: "2024-04-02T00:00:00Z",
    pushed_at: "2024-04-02T00:00:00Z",
    size: 900,
    ...over,
  };
}

const USER = { login: "priyan", name: "Priya Narayanan", html_url: "https://github.com/priyan" };

const README = Buffer.from(
  "# Crop Detector\n\nTrained a CNN to identify leaf disease from field photographs.",
).toString("base64");

// ─── Error surfaces ──────────────────────────────────────────────────────────

describe("githubFetch error reporting", () => {
  it("reports a rate limit as a rate limit, with the wait", async () => {
    const resetInSec = Math.floor((Date.now() + 8 * 60_000) / 1000);
    route = () => ({
      status: 403,
      body: { message: "API rate limit exceeded" },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetInSec) },
    });
    await expect(githubFetch("/user", "t")).rejects.toThrow(/rate limit reached/i);
    await expect(githubFetch("/user", "t")).rejects.toThrow(/minute/);
  });

  it("does not mistake an ordinary 403 for a rate limit", async () => {
    route = () => ({
      status: 403,
      body: { message: "Resource not accessible" },
      headers: { "x-ratelimit-remaining": "4999" },
    });
    await expect(githubFetch("/user/repos", "t")).rejects.toThrow(/GitHub 403 . Resource not accessible/);
  });

  it("surfaces GitHub's own message on a revoked token instead of a bare status", async () => {
    route = () => ({ status: 401, body: { message: "Bad credentials" } });
    await expect(githubFetch("/user", "revoked")).rejects.toThrow(/GitHub 401 . Bad credentials/);
  });
});

// ─── Import planning ─────────────────────────────────────────────────────────

describe("planGithubImport", () => {
  it("imports a real repository with its README and language breakdown", async () => {
    route = (url) => {
      if (url.endsWith("/user")) return { status: 200, body: USER };
      if (url.includes("/user/repos")) return { status: 200, body: [repo()] };
      if (url.endsWith("/languages")) return { status: 200, body: { Python: 9000, HTML: 1000 } };
      if (url.endsWith("/readme")) return { status: 200, body: { encoding: "base64", content: README } };
      return { status: 404, body: { message: "Not Found" } };
    };

    const plan = await planGithubImport("token");
    expect(plan.documents).toHaveLength(1);

    const doc = plan.documents[0];
    expect(doc.id).toBe("gh_1");
    expect(doc.url).toBe("https://github.com/priyan/crop-detector");
    expect(doc.createdYear).toBe("2024");
    // The README prose is what makes the import worth having — without it the
    // extractor sees only metadata and can ground no claim about the work.
    expect(doc.text).toMatch(/leaf disease from field photographs/i);
    expect(doc.text).toMatch(/Python/);
    expect(doc.text).toMatch(/HTML/);
    expect(plan.profile?.login).toBe("priyan");
  });

  it("still imports a repository that has no README", async () => {
    route = (url) => {
      if (url.endsWith("/user")) return { status: 200, body: USER };
      if (url.includes("/user/repos")) return { status: 200, body: [repo()] };
      if (url.endsWith("/languages")) return { status: 200, body: { Python: 9000 } };
      if (url.endsWith("/readme")) return { status: 404, body: { message: "Not Found" } };
      return { status: 404, body: {} };
    };
    const plan = await planGithubImport("token");
    expect(plan.documents).toHaveLength(1);
    expect(plan.documents[0].text).toMatch(/Leaf disease classifier/);
  });

  it("reports an empty account as empty rather than failing", async () => {
    route = (url) => {
      if (url.endsWith("/user")) return { status: 200, body: USER };
      if (url.includes("/user/repos")) return { status: 200, body: [] };
      return { status: 404, body: {} };
    };
    const plan = await planGithubImport("token");
    expect(plan.documents).toHaveLength(0);
    expect(plan.skipped).toHaveLength(0);
  });

  it("skips forks, archived and empty repositories, and says why", async () => {
    route = (url) => {
      if (url.endsWith("/user")) return { status: 200, body: USER };
      if (url.includes("/user/repos")) {
        return {
          status: 200,
          body: [
            repo({ id: 2, name: "forked", full_name: "priyan/forked", fork: true }),
            repo({ id: 3, name: "old", full_name: "priyan/old", archived: true }),
            repo({ id: 4, name: "blank", full_name: "priyan/blank", size: 0 }),
          ],
        };
      }
      return { status: 404, body: {} };
    };
    const plan = await planGithubImport("token");
    expect(plan.documents).toHaveLength(0);
    expect(plan.skipped.map((s) => s.reason)).toEqual([
      "fork of another repository",
      "archived",
      "empty repository",
    ]);
  });

  it("skips a repository with nothing to ground a claim in", async () => {
    route = (url) => {
      if (url.endsWith("/user")) return { status: 200, body: USER };
      if (url.includes("/user/repos")) {
        return { status: 200, body: [repo({ description: null, language: null })] };
      }
      if (url.endsWith("/languages")) return { status: 200, body: {} };
      if (url.endsWith("/readme")) return { status: 404, body: {} };
      return { status: 404, body: {} };
    };
    const plan = await planGithubImport("token");
    expect(plan.documents).toHaveLength(0);
    expect(plan.skipped[0].reason).toBe("no description, README or detected language");
  });

  it("propagates a revoked token rather than reporting an empty account", async () => {
    // Silently returning zero repositories would look identical to an empty
    // account, and the user would be told nothing was found instead of that
    // their connection is dead.
    route = () => ({ status: 401, body: { message: "Bad credentials" } });
    await expect(planGithubImport("revoked")).rejects.toThrow(/401/);
  });

  it("propagates a rate limit so the caller can report it as temporary", async () => {
    route = (url) => {
      if (url.endsWith("/user")) return { status: 200, body: USER };
      return {
        status: 429,
        body: { message: "API rate limit exceeded" },
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120),
        },
      };
    };
    await expect(planGithubImport("token")).rejects.toThrow(/rate limit/i);
  });
});

// ─── The misconfiguration that actually broke "Connect GitHub" ───────────────

/**
 * OAUTH reads its client id at module load, so the environment has to be in
 * place before the module is imported — hence resetModules and a dynamic
 * import rather than a top-level one.
 */
async function startWith(appUrl: string, requestHost: string) {
  vi.resetModules();
  process.env.GITHUB_CLIENT_ID = "test-client-id";
  process.env.GITHUB_CLIENT_SECRET = "test-client-secret";
  process.env.OAUTH_STATE_SECRET = "test-secret-for-state-signing-only";
  process.env.NEXT_PUBLIC_APP_URL = appUrl;

  const { startConnect } = await import("@/lib/oauthRoutes");
  const req = new NextRequest(`${requestHost}/api/auth/github`, {
    method: "POST",
    headers: { host: new URL(requestHost).host },
  });
  const res = await startConnect(req, "github");
  return { status: res.status, body: (await res.json()) as { url?: string; error?: string; setup?: boolean } };
}

describe("OAuth start — redirect URI sanity", () => {
  const savedUrl = process.env.NEXT_PUBLIC_APP_URL;
  afterEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = savedUrl;
  });

  it("refuses to start when the callback port is not the port serving the app", async () => {
    // The exact reported failure: NEXT_PUBLIC_APP_URL said :4000 while the dev
    // server ran on :3000, so the consent screen sent the browser to a port
    // nothing was listening on and the callback never ran. Nothing threw, so
    // the user saw a dead redirect with no explanation.
    const { status, body } = await startWith("http://localhost:4000", "http://localhost:3000");
    expect(status).toBe(400);
    expect(body.setup).toBe(true);
    expect(body.error).toMatch(/localhost:4000/);
    expect(body.error).toMatch(/localhost:3000/);
    expect(body.error).toMatch(/NEXT_PUBLIC_APP_URL/);
    expect(body.url).toBeUndefined();
  });

  it("starts normally when the callback origin matches", async () => {
    const { status, body } = await startWith("http://localhost:3000", "http://localhost:3000");
    expect(status).toBe(200);
    expect(body.url).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize\?/);
    expect(body.url).toContain(encodeURIComponent("http://localhost:3000/api/auth/github/callback"));
  });

  it("allows a public deployment whose request host differs from its public URL", async () => {
    // A custom domain legitimately sees requests arrive on a preview host while
    // the registered callback names the production domain. Blocking that would
    // break a working deployment, so it warns instead.
    const { status, body } = await startWith("https://memoryverse.app", "https://memoryverse-preview.vercel.app");
    expect(status).toBe(200);
    expect(body.url).toContain(encodeURIComponent("https://memoryverse.app/api/auth/github/callback"));
  });
});
