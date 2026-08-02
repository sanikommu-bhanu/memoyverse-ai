import { NextRequest, NextResponse } from "next/server";
import { getNotifications, clearNotifications } from "@/lib/hybridStore";
import { resolveUid, isUidError } from "@/lib/authGuard";

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  try {
    return NextResponse.json({ notifications: await getNotifications(uidOrError) });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Failed to load notifications" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  try {
    await clearNotifications(uidOrError);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Failed to clear notifications" }, { status: 500 });
  }
}
