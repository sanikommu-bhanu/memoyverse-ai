import { NextResponse } from "next/server";

/**
 * In-memory sliding-window rate limiter. Tracks per server instance — on a
 * multi-instance serverless deployment each instance counts independently,
 * so this is a best-effort abuse guard (better than nothing, previously
 * there was none at all), not a hard multi-instance guarantee. For strict
 * enforcement at scale, back this with a shared store (e.g. Upstash Redis).
 */
const hits = new Map<string, number[]>();
let lastSweep = Date.now();

function sweep(windowMs: number) {
  const now = Date.now();
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [key, timestamps] of hits) {
    const kept = timestamps.filter(t => now - t < windowMs);
    if (kept.length === 0) hits.delete(key);
    else hits.set(key, kept);
  }
}

export function rateLimit(key: string, limit: number, windowMs: number): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  sweep(windowMs);
  const timestamps = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (timestamps.length >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  timestamps.push(now);
  hits.set(key, timestamps);
  return { allowed: true, retryAfterSec: 0 };
}

export function rateLimitResponse(retryAfterSec: number) {
  return NextResponse.json(
    { error: "Too many requests. Please slow down and try again shortly." },
    { status: 429, headers: { "Retry-After": String(retryAfterSec) } }
  );
}
