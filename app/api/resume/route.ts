import { NextRequest, NextResponse } from "next/server";
import { buildResume } from "@/lib/rag";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { validateTemplate } from "@/lib/validate";
import { notifyUser } from "@/lib/notify";

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "resume", 10, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const template = validateTemplate((await req.json().catch(() => ({}))).template);
  const resume = await buildResume(template, uidOrError);
  await notifyUser(uidOrError, "Resume Generated", `Your ${template} resume is ready to review and download.`, "resume").catch(() => {});
  return NextResponse.json({ resume });
}
