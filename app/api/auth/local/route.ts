import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/store";
import { hashPassword, verifyPassword } from "@/lib/password";
import { rateLimit, rateLimitResponse } from "@/lib/rateLimit";

/**
 * Auth for the local, single-device fallback used when Firebase isn't
 * configured. Previously any typed email/password combination was accepted
 * unconditionally — this verifies against a locally-hashed password so the
 * one local account on this machine can't be trivially impersonated.
 * Local mode is inherently single-user (see lib/store.ts), so this manages
 * exactly one credential, not a multi-user table.
 */
export async function POST(req: NextRequest) {
  const { allowed, retryAfterSec } = rateLimit("auth_local", 20, 15 * 60_000);
  if (!allowed) return rateLimitResponse(retryAfterSec);

  const body = await req.json().catch(() => null);
  const mode = body?.mode === "up" ? "up" : "in";
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  const name = typeof body?.name === "string" ? body.name.trim() : "";

  if (!email || !password) {
    return NextResponse.json({ error: "Email and password are required." }, { status: 400 });
  }
  if (password.length < 6) {
    return NextResponse.json({ error: "Password must be at least 6 characters." }, { status: 400 });
  }

  const existing = db.getLocalAuth();

  if (mode === "up") {
    if (existing) {
      return NextResponse.json({ error: "An account already exists on this device. Please sign in instead." }, { status: 400 });
    }
    if (!name) return NextResponse.json({ error: "Name is required." }, { status: 400 });
    db.setLocalAuth({ email, name, passwordHash: hashPassword(password) });
    return NextResponse.json({ ok: true, name, email });
  }

  // mode === "in"
  if (!existing) {
    return NextResponse.json({ error: "No local account found on this device. Please sign up first." }, { status: 400 });
  }
  if (existing.email !== email || !verifyPassword(password, existing.passwordHash)) {
    return NextResponse.json({ error: "Incorrect email or password." }, { status: 401 });
  }
  return NextResponse.json({ ok: true, name: existing.name, email: existing.email });
}
