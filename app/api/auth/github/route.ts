import { NextRequest } from "next/server";
import { startConnect } from "@/lib/oauthRoutes";

/** Authenticated start of the github connection. See lib/oauthRoutes.ts. */
export async function POST(req: NextRequest) {
  return startConnect(req, "github");
}
