/**
 * The public portfolio page.
 *
 * Deliberately the only route in this application with no authentication. A
 * portfolio that a recruiter cannot open is not a portfolio, and every previous
 * way of sharing one — a signed API URL, a downloaded HTML file — required the
 * reader to either hold a token or receive an attachment.
 *
 * Being public is exactly why the rest of the file is careful:
 *
 *   Only the slug is trusted, and only to look up a record. The owner's uid is
 *   never accepted from the request; it is read from the publication the slug
 *   resolves to. There is no parameter a visitor can set that selects whose
 *   portfolio they see.
 *
 *   Only published sections render. The section list is the one stored at
 *   publish time, not one the visitor can widen through the query string — the
 *   authenticated builder accepts `?sections=`, and honouring that here would
 *   let anyone reveal sections the owner chose to keep off their public page.
 *
 *   An unknown slug is a plain 404. Distinguishing "never existed" from
 *   "unpublished" would confirm that a given person had published something.
 */
import { NextRequest, NextResponse } from "next/server";
import { buildKnowledgeProfile } from "@/lib/knowledge/profile";
import { buildPortfolioContent } from "@/lib/portfolio/content";
import { renderPortfolioHTML } from "@/lib/portfolio/render";
import { getPublicationBySlug, recordView } from "@/lib/portfolio/publish";
import { rateLimit } from "@/lib/rateLimit";

export const maxDuration = 60;

/**
 * Rendering reads the owner's whole knowledge graph, so an unauthenticated
 * endpoint that does it on every request needs a ceiling. Generous enough that
 * a portfolio being read by a hiring panel is unaffected.
 */
const VIEWS_PER_MINUTE = 30;

function notFound(): NextResponse {
  return new NextResponse(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Portfolio not found</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#070d1a;color:#f1f5f9;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-align:center;padding:24px}
  h1{font-size:1.5rem;margin:0 0 8px}
  p{color:#94a3b8;margin:0;max-width:38ch;line-height:1.6}
</style>
<div>
  <h1>This portfolio isn't available</h1>
  <p>The link may be mistyped, or its owner may have taken it offline.</p>
</div>`,
    { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

export async function GET(
  req: NextRequest,
  { params }: { params: { slug: string } },
) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "anonymous";
  const limited = rateLimit(`portfolio-view:${ip}`, VIEWS_PER_MINUTE, 60_000);
  if (!limited.allowed) {
    return new NextResponse("Too many requests. Try again shortly.", {
      status: 429,
      headers: { "Retry-After": String(limited.retryAfterSec) },
    });
  }

  const publication = await getPublicationBySlug(params.slug);
  if (!publication) return notFound();

  try {
    const kp = await buildKnowledgeProfile(publication.uid);
    const content = await buildPortfolioContent(kp, publication.sections);

    // An owner who deleted every document still has a live link. Showing an
    // empty scaffold under their name would be worse than showing nothing.
    if (content.isEmpty) return notFound();

    const html = renderPortfolioHTML(content);

    // Not awaited: the visitor waits for the page, not for the counter.
    void recordView(publication.slug);

    return new NextResponse(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        // Short enough that a document uploaded now shows up on the next
        // reader's visit, long enough that a link doing the rounds on a hiring
        // team does not rebuild the graph for each of them.
        "Cache-Control": "public, max-age=0, s-maxage=60, stale-while-revalidate=300",
        // The page is inert HTML with no scripts of its own. Saying so means a
        // future renderer change cannot silently introduce an injection path.
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; font-src data:; base-uri 'none'; form-action 'none'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
      },
    });
  } catch {
    // The owner's data failed to load. A visitor cannot act on the reason and
    // should not be shown one.
    return notFound();
  }
}
