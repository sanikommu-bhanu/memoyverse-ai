/**
 * Drains the processing queue.
 *
 * Two callers, deliberately:
 *
 *   POST — the signed-in user's own client, called right after an upload and
 *   whenever the upload screen is open. This is the common path and the reason
 *   processing normally starts within a second of the upload finishing.
 *
 *   GET with the cron secret — the safety net. If the user closes the tab
 *   mid-upload, or a worker is torn down holding a lease, nothing else would
 *   ever pick that document up. The sweep finds users with claimable work and
 *   drains them.
 *
 * Both are safe to call concurrently: claiming is atomic, so a duplicate call
 * finds nothing to claim rather than doing the work twice.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUid, isUidError } from "@/lib/authGuard";
import { drainForUser } from "@/lib/knowledge/worker";
import { queueStatus, usersWithPendingWork } from "@/lib/knowledge/jobs";

export const maxDuration = 300;

/** Leaves headroom under maxDuration so the response is always written. */
const BUDGET_MS = 240_000;

// ─── User-triggered drain ────────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  try {
    const result = await drainForUser(uid, { budgetMs: BUDGET_MS });
    return NextResponse.json({ ok: true, ...result, queue: await queueStatus(uid) });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Processing failed." },
      { status: 500 },
    );
  }
}

// ─── Queue status ────────────────────────────────────────────────────────────

/**
 * Without the cron secret this reports the caller's own queue, which is what
 * the upload screen polls. The counts come from the documents themselves, so
 * they cannot drift from what the user sees in their library.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.get("authorization");

  // Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`.
  if (secret && auth === `Bearer ${secret}`) {
    const uids = await usersWithPendingWork();
    const swept: Record<string, unknown> = {};
    for (const uid of uids) {
      // A small budget each: the sweep's job is to get orphaned work moving,
      // not to finish everyone's queue in one invocation.
      swept[uid] = await drainForUser(uid, { budgetMs: 60_000, maxDocuments: 2 });
    }
    return NextResponse.json({ ok: true, sweptUsers: uids.length, swept });
  }

  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  return NextResponse.json({ ok: true, queue: await queueStatus(uidOrError) });
}
