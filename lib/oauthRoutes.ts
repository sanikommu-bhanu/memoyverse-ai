/**
 * The two halves of an OAuth connection, written once and shared by all four
 * providers. They were previously duplicated per provider and had drifted into
 * four copies of the same three bugs.
 *
 * The flow is:
 *
 *   POST /api/auth/{provider}   (authenticated)  → { url }
 *      resolves the uid from the Firebase ID token and signs it into `state`
 *   browser → provider consent screen
 *   GET  /api/auth/{provider}/callback?code&state
 *      verifies `state`, recovers the uid, exchanges the code, PROVES the token
 *      works by calling the provider's own identity endpoint, and only then
 *      records the connection against that uid
 *
 * The initiation is a POST rather than a plain link because a top-level
 * navigation cannot carry an Authorization header, and without one the server
 * has no idea which account is connecting — which is precisely how the previous
 * implementation ended up storing every user's token in one global slot.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUidLimited, isUidError } from "./authGuard";
import {
  OAUTH,
  buildAuthUrl,
  getRedirectUri,
  exchangeCode,
  signState,
  verifyState,
  githubFetch,
  linkedinFetch,
  msFetch,
} from "./oauth";
import { setConnection, type Provider } from "./connections";

/** Human-readable provider names for error messages. */
const LABELS: Record<Provider, string> = {
  github: "GitHub",
  google: "Google",
  linkedin: "LinkedIn",
  microsoft: "Microsoft",
};

/** Env var a deployer has to set, named explicitly so the error is actionable. */
const ENV_HINT: Record<Provider, string> = {
  github: "GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET",
  google: "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET",
  linkedin: "LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET",
  microsoft: "MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET",
};

// ─── Start ───────────────────────────────────────────────────────────────────

/**
 * Catches the redirect URI pointing somewhere the app is not.
 *
 * The consent screen sends the browser to whatever `redirect_uri` we ask for.
 * If that origin is not this app, the callback never runs: no code is
 * exchanged, no token is stored, and the user is left looking at a GitHub
 * error page or a dead port with no idea why "Connect" did nothing. It is a
 * configuration mistake that produces no application error at all, which is
 * what makes it worth a check here.
 *
 * Only the unambiguous case is treated as fatal — a localhost callback whose
 * port is not the port serving this request. A production deployment behind a
 * custom domain legitimately sees the request arrive on one host while the
 * registered callback names another, so that case is a warning, not a block.
 */
function redirectUriMismatch(req: NextRequest, provider: Provider): string | null {
  let configured: URL;
  try {
    configured = new URL(getRedirectUri(provider));
  } catch {
    return null;
  }

  const forwardedHost = req.headers.get("x-forwarded-host");
  const host = forwardedHost ?? req.headers.get("host");
  if (!host) return null;
  const proto = req.headers.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");

  let actual: URL;
  try {
    actual = new URL(`${proto}://${host}`);
  } catch {
    return null;
  }

  if (configured.origin === actual.origin) return null;

  const bothLocal =
    ["localhost", "127.0.0.1"].includes(configured.hostname) &&
    ["localhost", "127.0.0.1"].includes(actual.hostname);

  if (bothLocal) {
    return (
      `${LABELS[provider]} cannot connect: the callback is configured as ${configured.origin} ` +
      `but this app is running on ${actual.origin}. The consent screen would send the browser ` +
      `to a port nothing is serving. Set NEXT_PUBLIC_APP_URL=${actual.origin} (and register ` +
      `${actual.origin}/api/auth/${provider}/callback on the ${LABELS[provider]} app).`
    );
  }

  console.warn(
    `[OAuth] ${provider} callback origin ${configured.origin} differs from the request origin ` +
      `${actual.origin}. This is correct only if ${configured.origin} is the app's public URL.`,
  );
  return null;
}

export async function startConnect(req: NextRequest, provider: Provider): Promise<NextResponse> {
  const uidOrError = await resolveUidLimited(req, `oauth_start_${provider}`, 20, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;

  const cfg = OAUTH[provider];
  if (!cfg.clientId || !cfg.clientSecret) {
    return NextResponse.json(
      { error: `${LABELS[provider]} is not configured on this server. Set ${ENV_HINT[provider]}.`, setup: true },
      { status: 400 },
    );
  }

  const misconfigured = redirectUriMismatch(req, provider);
  if (misconfigured) return NextResponse.json({ error: misconfigured, setup: true }, { status: 400 });

  let url: string;
  try {
    url = buildAuthUrl(provider, signState(uidOrError, provider));
  } catch (e: unknown) {
    // signState throws when no signing secret is configured. Failing here is
    // correct: an unsigned state would make the callback unable to tell which
    // user it belongs to.
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Could not start the connection.", setup: true },
      { status: 500 },
    );
  }

  return NextResponse.json({ url });
}

// ─── Callback ────────────────────────────────────────────────────────────────

/** Where the callback sends the browser back to, with a truthful outcome. */
function back(req: NextRequest, params: Record<string, string>): NextResponse {
  const url = new URL("/settings", req.url);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return NextResponse.redirect(url);
}

/**
 * Confirms the freshly issued token actually works and names the account it
 * belongs to.
 *
 * This is the step that makes "Connected" mean something. A code exchange can
 * succeed and still leave a token that every API call rejects — a revoked
 * installation, or a scope the user unticked on the consent screen. Calling the
 * provider's identity endpoint once, here, is what separates a real connection
 * from a stored string.
 */
async function verifyAndLabel(provider: Provider, token: string): Promise<string | undefined> {
  switch (provider) {
    case "github": {
      const me = await githubFetch("/user", token);
      if (!me?.login) throw new Error("GitHub did not identify the account for this token.");
      return me.login as string;
    }
    case "google": {
      const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!r.ok) throw new Error(`Google rejected the new token (HTTP ${r.status}).`);
      const me = (await r.json()) as { email?: string; name?: string };
      return me.email ?? me.name;
    }
    case "linkedin": {
      const r = await fetch("https://api.linkedin.com/v2/userinfo", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!r.ok) throw new Error(`LinkedIn rejected the new token (HTTP ${r.status}).`);
      const me = (await r.json()) as { email?: string; name?: string };
      return me.name ?? me.email;
    }
    case "microsoft": {
      const me = await msFetch("/me", token);
      return (me?.userPrincipalName ?? me?.displayName) as string | undefined;
    }
  }
}

export async function handleCallback(req: NextRequest, provider: Provider): Promise<NextResponse> {
  const params = new URL(req.url).searchParams;

  // The user pressed Cancel, or the provider refused. Both arrive here as an
  // `error` parameter and neither is an application failure.
  const providerError = params.get("error");
  if (providerError) {
    const description = params.get("error_description") ?? providerError;
    return back(req, {
      error:
        providerError === "access_denied"
          ? `${LABELS[provider]} connection was cancelled.`
          : `${LABELS[provider]}: ${description}`,
    });
  }

  const code = params.get("code");
  if (!code) return back(req, { error: `${LABELS[provider]} did not return an authorization code.` });

  // Checked before the code is spent: an unverifiable state means we cannot
  // attribute the token to a user, and a token we cannot attribute must never
  // be stored.
  const state = verifyState(params.get("state"), provider);
  if (!state) {
    return back(req, {
      error: `The ${LABELS[provider]} connection could not be verified — it may have expired. Please try again.`,
    });
  }

  try {
    const grant = await exchangeCode(provider, code);
    const accountLabel = await verifyAndLabel(provider, grant.accessToken);

    await setConnection(state.uid, {
      provider,
      accessToken: grant.accessToken,
      ...(grant.refreshToken ? { refreshToken: grant.refreshToken } : {}),
      ...(grant.scope ? { scope: grant.scope } : {}),
      ...(accountLabel ? { accountLabel } : {}),
      ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
      connectedAt: new Date().toISOString(),
    });

    return back(req, { connected: provider, ...(accountLabel ? { account: accountLabel } : {}) });
  } catch (e: unknown) {
    // Nothing was stored, so the UI will keep showing "Connect" — which is the
    // truth. The message is surfaced rather than swallowed into a generic
    // failure so the user can tell a cancelled scope from an outage.
    return back(req, { error: e instanceof Error ? e.message : `${LABELS[provider]} connection failed.` });
  }
}
