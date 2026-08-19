/**
 * Config for the performance profile.
 *
 * Identical to the observation config except that Firebase Admin is blanked:
 * the profile measures extraction, analysis and embedding, and the local JSON
 * store keeps the numbers about the pipeline rather than about someone's
 * network round trip to Firestore. The Cohere key is kept — the whole point is
 * to time the real model.
 */
import { defineConfig } from "vitest/config";
import fs from "fs";
import path from "path";

function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const file = path.resolve(__dirname, "..", ".env");
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2].replace(/^"([\s\S]*)"$/, "$1");
    }
  }
  out.FIREBASE_ADMIN_PROJECT_ID = "";
  out.FIREBASE_ADMIN_CLIENT_EMAIL = "";
  out.FIREBASE_ADMIN_PRIVATE_KEY = "";
  // Skip the Ollama probe's timeout on every embedding call.
  out.OLLAMA_BASE_URL = "http://127.0.0.1:1";
  return out;
}

export default defineConfig({
  test: {
    environment: "node",
    root: path.resolve(__dirname, ".."),
    include: ["harness/profile.harness.ts", "harness/outputs.harness.ts", "harness/url.harness.ts", "harness/journey.harness.ts", "harness/rag.harness.ts"],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
    env: loadEnv(),
    // console.log is the output of this harness, so it must reach the terminal.
    disableConsoleIntercept: true,
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "..") },
  },
});
