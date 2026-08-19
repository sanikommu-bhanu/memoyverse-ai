// OAuth configuration — all values come from environment variables
// See .env.example and SETUP_GUIDE.md for where to get each key

import crypto from "crypto";

export const OAUTH = {
  github: {
    clientId: process.env.GITHUB_CLIENT_ID || "",
    clientSecret: process.env.GITHUB_CLIENT_SECRET || "",
    scope: "read:user public_repo",
    authUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    apiBase: "https://api.github.com",
  },
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    scope: "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email",
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    apiBase: "https://www.googleapis.com",
  },
  linkedin: {
    clientId: process.env.LINKEDIN_CLIENT_ID || "",
    clientSecret: process.env.LINKEDIN_CLIENT_SECRET || "",
    scope: "openid profile email",
    authUrl: "https://www.linkedin.com/oauth/v2/authorization",
    tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
    apiBase: "https://api.linkedin.com/v2",
  },
  microsoft: {
    clientId: process.env.MICROSOFT_CLIENT_ID || "",
    clientSecret: process.env.MICROSOFT_CLIENT_SECRET || "",
    tenant: process.env.MICROSOFT_TENANT_ID || "common",
    scope: "Files.Read User.Read offline_access",
    get authUrl() { return `https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/authorize`; },
    get tokenUrl() { return `https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/token`; },
    apiBase: "https://graph.microsoft.com/v1.0",
  },
};

export function getRedirectUri(provider: string) {
  let base = process.env.NEXT_PUBLIC_APP_URL;
  if (!base && process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL) {
    base = `https://${process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (!base && process.env.NEXT_PUBLIC_VERCEL_URL) {
    base = `https://${process.env.NEXT_PUBLIC_VERCEL_URL}`;
  }
  if (!base && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    base = `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (!base && process.env.VERCEL_URL) {
    base = `https://${process.env.VERCEL_URL}`;
  }
  if (!base) {
    base = "http://localhost:3000";
  }
  return `${base}/api/auth/${provider}/callback`;
}

// ─── State ───────────────────────────────────────────────────────────────────

/**
 * The `state` parameter previously carried the literal provider name, which
 * made it useless for its actual purpose. It has to do two jobs:
 *
 *   CSRF defence — an attacker who can make the victim's browser hit the
 *   callback with their own `code` would otherwise bind the attacker's GitHub
 *   account to the victim's MemoryVerse account. A value the attacker cannot
 *   produce prevents that.
 *
 *   Identity carriage — the callback is a top-level redirect from the provider,
 *   so it arrives with no Authorization header and cannot resolve the user any
 *   other way. Signing the uid into the state is what lets the token be stored
 *   against the account that actually requested it, instead of globally.
 *
 * The value is signed rather than encrypted: it is not secret, it only has to
 * be unforgeable and to expire.
 */
function stateSecret(): string {
  const secret =
    process.env.OAUTH_STATE_SECRET ||
    process.env.FIREBASE_ADMIN_PRIVATE_KEY ||
    process.env.GITHUB_CLIENT_SECRET;
  if (!secret) {
    throw new Error(
      "No OAUTH_STATE_SECRET is configured. Set OAUTH_STATE_SECRET before using OAuth connections.",
    );
  }
  return secret;
}

interface StatePayload {
  uid: string;
  provider: string;
  /** Expiry, epoch ms. A state is single-use in practice and short-lived. */
  exp: number;
  nonce: string;
}

const STATE_TTL_MS = 10 * 60_000;

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function signState(uid: string, provider: keyof typeof OAUTH): string {
  const payload: StatePayload = {
    uid,
    provider,
    exp: Date.now() + STATE_TTL_MS,
    nonce: crypto.randomBytes(9).toString("hex"),
  };
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const mac = b64url(crypto.createHmac("sha256", stateSecret()).update(body).digest());
  return `${body}.${mac}`;
}

/**
 * Verifies a state value and returns its payload, or null when it is forged,
 * malformed, expired, or for a different provider than the callback serving it.
 */
export function verifyState(state: string | null, provider: keyof typeof OAUTH): StatePayload | null {
  if (!state || !state.includes(".")) return null;
  const [body, mac] = state.split(".", 2);
  if (!body || !mac) return null;

  let expected: string;
  try {
    expected = b64url(crypto.createHmac("sha256", stateSecret()).update(body).digest());
  } catch {
    return null;
  }

  // Constant-time compare so the signature cannot be discovered byte by byte.
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  let payload: StatePayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64").toString("utf8")) as StatePayload;
  } catch {
    return null;
  }

  if (!payload?.uid || payload.provider !== provider) return null;
  if (!payload.exp || payload.exp < Date.now()) return null;
  return payload;
}

export function buildAuthUrl(provider: keyof typeof OAUTH, state: string): string {
  const cfg = OAUTH[provider];
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: getRedirectUri(provider),
    scope: cfg.scope,
    response_type: "code",
    state,
    ...(provider === "google" ? { access_type: "offline", prompt: "consent" } : {}),
  });
  return `${cfg.authUrl}?${params}`;
}

// ─── Code exchange ───────────────────────────────────────────────────────────

export interface TokenResponse {
  accessToken: string;
  refreshToken?: string;
  scope?: string;
  /** ISO timestamp, when the provider reported a lifetime. */
  expiresAt?: string;
}

/**
 * Exchanges an authorization code for a token.
 *
 * Returns the whole grant rather than just the access token: the refresh token
 * and granted scope are what let the caller distinguish "the user declined the
 * repository scope" from "the connection works", and the expiry is what stops
 * a stale credential being presented as a live connection.
 */
export async function exchangeCode(
  provider: keyof typeof OAUTH,
  code: string,
): Promise<TokenResponse> {
  const cfg = OAUTH[provider];
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error(`${provider} is not configured on this server.`);
  }

  const body: Record<string, string> = {
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    code,
    redirect_uri: getRedirectUri(provider),
    grant_type: "authorization_code",
  };

  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  if (provider === "github") headers["Accept"] = "application/json";

  const r = await fetch(cfg.tokenUrl, {
    method: "POST",
    headers,
    body: new URLSearchParams(body),
  });

  const text = await r.text();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`${provider} returned an unreadable token response (HTTP ${r.status}).`);
  }

  if (data.error) {
    throw new Error(`${provider} token error: ${data.error_description || data.error}`);
  }
  if (!r.ok) throw new Error(`${provider} token request failed (HTTP ${r.status}).`);

  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  if (!accessToken) {
    // A 200 with no token is a real failure mode (revoked app, reused code) and
    // must not be stored as a working connection.
    throw new Error(`${provider} did not return an access token.`);
  }

  const expiresIn = Number(data.expires_in);
  return {
    accessToken,
    ...(typeof data.refresh_token === "string" ? { refreshToken: data.refresh_token } : {}),
    ...(typeof data.scope === "string" ? { scope: data.scope } : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0
      ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() }
      : {}),
  };
}

// GitHub API helpers
/**
 * Calls the GitHub API and fails with something a user can act on.
 *
 * A bare `GitHub 403` cannot be distinguished from a rate limit, a revoked
 * token or a repository the granted scope does not cover — and the import
 * route decides what to tell the user from this message, so collapsing all
 * three into a status code made an honest error impossible to write.
 */
export async function githubFetch(path: string, token: string) {
  const r = await fetch(`${OAUTH.github.apiBase}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (r.ok) return r.json();

  // GitHub signals a rate limit as 403/429 with the remaining count at zero,
  // and includes the reset time — which is the one thing worth telling a user.
  const remaining = r.headers.get("x-ratelimit-remaining");
  if ((r.status === 403 || r.status === 429) && remaining === "0") {
    const reset = Number(r.headers.get("x-ratelimit-reset"));
    const waitMin = Number.isFinite(reset) ? Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60_000)) : null;
    throw new Error(
      `GitHub rate limit reached${waitMin ? ` — try again in about ${waitMin} minute${waitMin === 1 ? "" : "s"}` : ""} (429).`,
    );
  }

  let detail = "";
  try {
    const body = (await r.json()) as { message?: string };
    if (body?.message) detail = ` — ${body.message}`;
  } catch {
    /* GitHub does not always return JSON on an error */
  }
  throw new Error(`GitHub ${r.status}${detail}`);
}

// Google Drive API helpers
export async function driveFetch(path: string, token: string) {
  const r = await fetch(`https://www.googleapis.com${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`Drive ${r.status}`);
  return r.json();
}

// LinkedIn API helpers
export async function linkedinFetch(path: string, token: string) {
  const r = await fetch(`${OAUTH.linkedin.apiBase}${path}`, {
    headers: { Authorization: `Bearer ${token}`, "X-Restli-Protocol-Version": "2.0.0" },
  });
  if (!r.ok) throw new Error(`LinkedIn ${r.status}`);
  return r.json();
}

// Microsoft Graph (OneDrive) helpers
export async function msFetch(path: string, token: string) {
  const r = await fetch(`${OAUTH.microsoft.apiBase}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`OneDrive ${r.status}`);
  return r.json();
}
