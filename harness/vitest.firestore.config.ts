/**
 * Config for the Firestore transaction harness.
 *
 * Deliberately keeps the real Firebase credentials — the opposite of
 * vitest.profile.config.ts — because the branch under test only exists when
 * Firestore is active. The harness writes under one synthetic uid and deletes
 * it in a `finally`; `node harness/cleanup-firestore.js` clears anything a
 * crash leaves behind.
 */
import { defineConfig } from "vitest/config";
import fs from "fs";
import path from "path";

function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const file = path.resolve(__dirname, "..", ".env");
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^"([\s\S]*)"$/, "$1");
  }
  return out;
}

export default defineConfig({
  test: {
    environment: "node",
    root: path.resolve(__dirname, ".."),
    include: ["harness/firestore-txn.harness.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    env: loadEnv(),
    disableConsoleIntercept: true,
  },
  resolve: { alias: { "@": path.resolve(__dirname, "..") } },
});
