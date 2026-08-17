/**
 * The user-stated profile.
 *
 * Distinct from extracted knowledge: these are fields the user typed or that an
 * OAuth provider returned. Ingestion fills empty fields here from documents but
 * never overwrites a value the user set — see mergeProfileFromExtraction in the
 * pipeline.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUid, isUidError } from "@/lib/authGuard";
import { validateProfile, badRequest } from "@/lib/validate";
import { getUserProfile, setUserProfile } from "@/lib/knowledge/store";
import { listConnections } from "@/lib/connections";

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  try {
    return NextResponse.json({
      profile: await getUserProfile(uidOrError),
      // This user's own connections, and never the credentials themselves.
      // Previously this returned a process-global token map, so one account
      // connecting GitHub made every other account render as connected.
      connections: await listConnections(uidOrError),
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to load profile" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;

  const body = await req.json().catch(() => null);
  const result = validateProfile(body);
  if (result.error || !result.value) return badRequest(result.error || "Invalid profile.");

  try {
    // Merged rather than replaced: the profile form does not include every
    // field (fcmToken and avatar arrive from other flows), and a plain write
    // would silently clear whatever the form did not send.
    const existing = await getUserProfile(uidOrError);
    await setUserProfile(uidOrError, { ...existing, ...result.value });
    return NextResponse.json({ ok: true, profile: { ...existing, ...result.value } });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to save profile" },
      { status: 500 },
    );
  }
}
