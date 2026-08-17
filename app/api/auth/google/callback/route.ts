import { NextRequest } from "next/server";
import { handleCallback } from "@/lib/oauthRoutes";

/** Provider redirect target for google. See lib/oauthRoutes.ts. */
export async function GET(req: NextRequest) {
  return handleCallback(req, "google");
}
