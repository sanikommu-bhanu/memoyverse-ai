import { NextRequest, NextResponse } from "next/server";
import { getDocs, delDoc, wipeAll } from "@/lib/hybridStore";
import { resolveUid, isUidError } from "@/lib/authGuard";
import { toClientDoc } from "@/lib/sanitize";

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  try {
    const docs = await getDocs(uidOrError);
    return NextResponse.json({ docs: docs.map(toClientDoc) });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Failed to load documents" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;
  const body = await req.json().catch(() => null);
  if (!body?.id || (typeof body.id !== "string")) {
    return NextResponse.json({ error: "No id" }, { status: 400 });
  }
  try {
    if (body.id === "__ALL__") { await wipeAll(uid); return NextResponse.json({ ok: true }); }
    await delDoc(body.id, uid);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Delete failed" }, { status: 500 });
  }
}
