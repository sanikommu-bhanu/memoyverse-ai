import { NextRequest, NextResponse } from "next/server";
import { getProfile, setProfile, getTokens } from "@/lib/hybridStore";
import { resolveUid, isUidError } from "@/lib/authGuard";
import { validateProfile, badRequest } from "@/lib/validate";

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  try {
    return NextResponse.json({ profile: await getProfile(uidOrError), tokens: getTokens() });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Failed to load profile" }, { status: 500 });
  }
}
export async function POST(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  const body = await req.json().catch(() => null);
  const result = validateProfile(body);
  if (result.error || !result.value) return badRequest(result.error || "Invalid profile.");
  try {
    await setProfile(result.value, uidOrError);
    return NextResponse.json({ ok: true, profile: result.value });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Failed to save profile" }, { status: 500 });
  }
}
