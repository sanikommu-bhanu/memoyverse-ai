import { NextRequest, NextResponse } from "next/server";
import { verifyToken, isAdminConfigured } from "./firebaseAdmin";
import { rateLimit, rateLimitResponse } from "./rateLimit";

/**
 * Resolves the request's user id.
 *
 * - Firebase not configured at all → single-user local dev mode ("local").
 * - Firebase configured → a valid ID token is required. Missing/expired/invalid
 *   tokens must fail closed (401), never fall back to the shared "local" bucket —
 *   silently reusing that bucket would leak one user's data isolation into another's.
 */
export async function resolveUid(req: NextRequest): Promise<string | NextResponse> {
  if (!isAdminConfigured()) return "local";
  const uid = await verifyToken(req.headers.get("Authorization"));
  if (!uid) {
    return NextResponse.json({ error: "Unauthorized. Please sign in again." }, { status: 401 });
  }
  return uid;
}

export function isUidError(v: string | NextResponse): v is NextResponse {
  return v instanceof NextResponse;
}

/** Resolves the uid (see resolveUid) and applies a per-user rate limit in one call. */
export async function resolveUidLimited(
  req: NextRequest, routeName: string, limit: number, windowMs: number
): Promise<string | NextResponse> {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  const { allowed, retryAfterSec } = rateLimit(`${routeName}:${uidOrError}`, limit, windowMs);
  if (!allowed) return rateLimitResponse(retryAfterSec);
  return uidOrError;
}
