/**
 * Config for the manual harnesses in this directory.
 *
 * Deliberately separate from vitest.config.ts. The unit suite forces
 * COHERE_API_KEY to "" so it exercises deterministic paths and never touches
 * the network; these harnesses exist for the opposite reason — to observe what
 * the real model and the real renderer actually produce. They are not part of
 * `npm test` (the default config only includes `tests/**`), because a suite
 * that spends real API quota on every run stops being run.
 */
import { defineConfig } from "vitest/config";
import fs from "fs";
import path from "path";

/** Loads .env, which Node does not do on its own for a plain vitest run. */
function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const file = path.resolve(__dirname, "..", ".env");
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^"([\s\S]*)"$/, "$1");
  }
  return out;
}

export default defineConfig({
  test: {
    environment: "node",
    root: path.resolve(__dirname, ".."),
    // Named explicitly, never globbed. A `harness/**` glob also picked up the
    // harnesses written for vitest.profile.config.ts — and because *this*
    // config keeps the real Firebase credentials, those seeded their test uids
    // into the developer's live Firestore instead of the local JSON store.
    include: ["harness/resume.harness.ts"],
    fileParallelism: false,
    // Real extraction over several documents plus PDF rendering; the unit
    // suite's 30s ceiling is far too low for a live model round trip.
    testTimeout: 300_000,
    hookTimeout: 300_000,
    env: loadEnv(),
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "..") },
  },
});
