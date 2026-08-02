import { NextRequest, NextResponse } from "next/server";
import { getInsights } from "@/lib/rag";
import { resolveUid, isUidError } from "@/lib/authGuard";

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  try {
    return NextResponse.json(await getInsights(uidOrError));
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Failed to load insights" }, { status: 500 });
  }
}
