import { NextRequest } from "next/server";
import { handleCallback } from "@/lib/oauthRoutes";

/** Provider redirect target for linkedin. See lib/oauthRoutes.ts. */
export async function GET(req: NextRequest) {
  return handleCallback(req, "linkedin");
}
