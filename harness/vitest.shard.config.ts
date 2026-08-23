import { defineConfig } from "vitest/config";
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "..");

function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const file = path.resolve(__dirname, "..", ".env");
  for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^"([\s\S]*)"$/, "$1");
  }
  out.FIREBASE_ADMIN_PROJECT_ID = "";
  out.FIREBASE_ADMIN_CLIENT_EMAIL = "";
  out.FIREBASE_ADMIN_PRIVATE_KEY = "";
  out.OLLAMA_BASE_URL = "http://127.0.0.1:1";
  return out;
}

export default defineConfig({
  test: {
    environment: "node",
    root: ROOT,
    include: ["harness/shard-bench.harness.ts"],
    fileParallelism: false,
    testTimeout: 900_000,
    hookTimeout: 900_000,
    env: loadEnv(),
    disableConsoleIntercept: true,
  },
  resolve: { alias: { "@": path.resolve(__dirname, "..") } },
});
