import { NextRequest, NextResponse } from "next/server";
import { buildPortfolioHTML } from "@/lib/rag";
import { verifyToken, isAdminConfigured } from "@/lib/firebaseAdmin";

// Portfolios are shareable via a query-string token (e.g. a link handed to a
// recruiter), so this route intentionally accepts auth via ?token= as well as
// the Authorization header. It must still fail closed: when Firebase is
// configured, an invalid/missing token must never fall back to the shared
// "local" bucket — that would leak one user's portfolio data to anyone with
// a broken link.
export async function GET(req: NextRequest) {
  if (!isAdminConfigured()) {
    const html = await buildPortfolioHTML("local");
    return new NextResponse(html, { headers: { "Content-Type": "text/html" } });
  }
  const token = req.nextUrl.searchParams.get("token");
  const authHeader = req.headers.get("Authorization") || (token ? `Bearer ${token}` : null);
  const uid = await verifyToken(authHeader);
  if (!uid) {
    return NextResponse.json({ error: "Unauthorized. This portfolio link is invalid or has expired." }, { status: 401 });
  }
  const html = await buildPortfolioHTML(uid);
  return new NextResponse(html, { headers: { "Content-Type": "text/html" } });
}
