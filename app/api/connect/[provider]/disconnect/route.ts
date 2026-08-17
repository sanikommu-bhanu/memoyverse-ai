/**
 * Removes one provider connection from the authenticated account.
 *
 * Scoped to the caller's uid, so disconnecting cannot reach another user's
 * credential — the reason this is a route rather than a client-side state reset
 * is that the credential lives on the server and has to be deleted there.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { deleteConnection, isProvider } from "@/lib/connections";

export async function POST(
  req: NextRequest,
  { params }: { params: { provider: string } },
) {
  const uidOrError = await resolveUidLimited(req, "oauth_disconnect", 30, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;

  if (!isProvider(params.provider)) {
    return NextResponse.json({ error: "Unknown provider." }, { status: 400 });
  }

  try {
    await deleteConnection(uidOrError, params.provider);
    return NextResponse.json({ ok: true });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Could not disconnect." },
      { status: 500 },
    );
  }
}
