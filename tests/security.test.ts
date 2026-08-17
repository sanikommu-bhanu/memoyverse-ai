/**
 * Security properties.
 *
 * Two pieces of this system take input from outside and hand it to something
 * powerful: the URL importer makes the server fetch an address the user chose,
 * and the OAuth state parameter decides which account a credential is stored
 * against. Both are places where being almost right is the same as being wrong,
 * so they get their own tests rather than relying on the happy path.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { validateImportUrl, assertPublicHost, htmlToText } from "@/lib/connectors/url";
import { signState, verifyState } from "@/lib/oauth";

// ─── SSRF ────────────────────────────────────────────────────────────────────

describe("URL import — address validation", () => {
  it("accepts ordinary public URLs", () => {
    for (const url of [
      "https://example.com/article",
      "http://example.com",
      "example.com/page",           // scheme is inferred
      "https://github.com/owner/repo",
    ]) {
      expect(validateImportUrl(url).ok, url).toBe(true);
    }
  });

  it("rejects non-http schemes", () => {
    // file:// would read the server's own disk; the others are smuggling vectors.
    for (const url of ["file:///etc/passwd", "gopher://x.com", "ftp://example.com", "data:text/html,x"]) {
      const result = validateImportUrl(url);
      expect(result.ok, url).toBe(false);
      expect(result.error).toMatch(/http|valid/i);
    }
  });

  it("rejects single-label hosts that point at the server itself", () => {
    for (const url of ["http://localhost:3000/admin", "http://localhost", "http://metadata"]) {
      expect(validateImportUrl(url).ok, url).toBe(false);
    }
  });

  it("rejects URLs carrying credentials", () => {
    const result = validateImportUrl("https://user:password@example.com/x");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/credential/i);
  });

  it("refuses every private, loopback and link-local address", async () => {
    const blocked = [
      "127.0.0.1",        // loopback
      "10.0.0.5",         // private
      "172.16.0.1",       // private
      "172.31.255.254",   // private, upper bound
      "192.168.1.1",      // private
      "169.254.169.254",  // cloud instance metadata — the classic SSRF target
      "0.0.0.0",
      "100.64.0.1",       // carrier-grade NAT
      "224.0.0.1",        // multicast
      "::1",              // IPv6 loopback
      "fe80::1",          // IPv6 link-local
      "fc00::1",          // IPv6 unique local
      "::ffff:127.0.0.1", // IPv4-mapped loopback
    ];
    for (const ip of blocked) {
      await expect(assertPublicHost(ip), `${ip} must be refused`).rejects.toThrow();
    }
  });

  it("allows public addresses", async () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700::1111"]) {
      await expect(assertPublicHost(ip), `${ip} should be allowed`).resolves.toBeUndefined();
    }
  });
});

describe("URL import — HTML extraction", () => {
  it("drops scripts, styles and navigation rather than reading them as content", () => {
    const text = htmlToText(`
      <html><head><style>.a{color:red}</style><script>alert(1)</script></head>
      <body><nav>Home About Contact</nav>
      <h1>Crop Disease Detector</h1>
      <p>Trained an image classifier on leaf photographs.</p>
      <footer>Cookie policy</footer></body></html>`);

    expect(text).toContain("Crop Disease Detector");
    expect(text).toContain("image classifier");
    expect(text).not.toContain("alert(1)");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("Cookie policy");
  });

  it("keeps paragraph and list boundaries the chunker splits on", () => {
    const text = htmlToText("<p>First para</p><ul><li>Alpha</li><li>Beta</li></ul><p>Second</p>");
    expect(text).toMatch(/First para/);
    expect(text).toMatch(/- Alpha/);
    expect(text).toMatch(/- Beta/);
    expect(text.split("\n").length).toBeGreaterThan(2);
  });

  it("decodes entities so text is not littered with &amp;", () => {
    expect(htmlToText("<p>R&amp;D at Nexora &mdash; 2024</p>")).toBe("R&D at Nexora — 2024");
  });
});

// ─── OAuth state ─────────────────────────────────────────────────────────────

describe("OAuth state", () => {
  beforeAll(() => {
    process.env.OAUTH_STATE_SECRET = "test-secret-for-state-signing-only";
  });

  it("round-trips the uid that started the flow", () => {
    const state = signState("user-abc", "github");
    const payload = verifyState(state, "github");
    expect(payload?.uid).toBe("user-abc");
  });

  it("rejects a forged or tampered state", () => {
    const state = signState("user-abc", "github");
    const [body, mac] = state.split(".");

    expect(verifyState(`${body}.${"a".repeat(mac.length)}`, "github"), "bad signature").toBeNull();
    expect(verifyState("garbage", "github")).toBeNull();
    expect(verifyState("", "github")).toBeNull();
    expect(verifyState(null, "github")).toBeNull();

    // A body swapped for another user's must not verify under the old MAC —
    // this is the attack the signature exists to stop.
    const other = Buffer.from(JSON.stringify({
      uid: "attacker", provider: "github", exp: Date.now() + 60_000, nonce: "x",
    })).toString("base64url");
    expect(verifyState(`${other}.${mac}`, "github")).toBeNull();
  });

  it("refuses a state minted for a different provider", () => {
    // Otherwise a GitHub state could be replayed at the Google callback and
    // bind the wrong credential to the account.
    const state = signState("user-abc", "github");
    expect(verifyState(state, "google")).toBeNull();
  });

  it("refuses an expired state", () => {
    const state = signState("user-abc", "github");
    const [body, mac] = state.split(".");
    const decoded = JSON.parse(Buffer.from(body, "base64").toString("utf8"));
    expect(decoded.exp).toBeGreaterThan(Date.now());

    // Re-sign an already-expired payload with the real secret: the signature is
    // valid, so only the expiry check can reject it.
    const crypto = require("crypto") as typeof import("crypto");
    const expired = Buffer.from(JSON.stringify({ ...decoded, exp: Date.now() - 1000 }))
      .toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const goodMac = crypto
      .createHmac("sha256", process.env.OAUTH_STATE_SECRET!)
      .update(expired).digest("base64")
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

    expect(verifyState(`${expired}.${goodMac}`, "github"), "expired state must be refused").toBeNull();
    expect(mac).toBeTruthy();
  });

  it("produces a different state every time", () => {
    // A nonce means an intercepted state cannot be replayed as a known value.
    const a = signState("user-abc", "github");
    const b = signState("user-abc", "github");
    expect(a).not.toBe(b);
  });
});
