import { NextRequest, NextResponse } from "next/server";
import { sendNotification } from "@/lib/firebaseAdmin";
import { resolveUid, isUidError } from "@/lib/authGuard";
import { getProfile, setProfile } from "@/lib/hybridStore";

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;
  const parsed = await req.json().catch(() => null);
  const fcmToken = typeof parsed?.fcmToken === "string" ? parsed.fcmToken.slice(0, 4096) : undefined;
  const title = typeof parsed?.title === "string" ? parsed.title.slice(0, 200) : undefined;
  const body = typeof parsed?.body === "string" ? parsed.body.slice(0, 1000) : undefined;

  // Save FCM token for this user
  if (fcmToken) {
    const p = (await getProfile(uid)) || { name: "", email: "", title: "", location: "", bio: "" };
    p.fcmToken = fcmToken;
    await setProfile(p, uid);
    return NextResponse.json({ ok: true, saved: true });
  }

  // Send notification if requested
  if (title && body) {
    const p = await getProfile(uid);
    if (p?.fcmToken) {
      const sent = await sendNotification(p.fcmToken, title, body);
      return NextResponse.json({ ok: true, sent });
    }
    return NextResponse.json({ ok: false, error: "No FCM token registered for this user" });
  }

  return NextResponse.json({ error: "Provide fcmToken or title+body" }, { status: 400 });
}
