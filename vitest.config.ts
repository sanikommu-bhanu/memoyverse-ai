import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // The local knowledge store is a single JSON file under the OS temp
    // directory. Running test files in parallel would have them overwrite each
    // other's fixtures, so files run one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    env: {
      // Force the deterministic paths: no AI provider, no Firebase, so tests
      // exercise the heuristic extractor and the local store rather than
      // depending on network services or a developer's .env.
      COHERE_API_KEY: "",
      FIREBASE_ADMIN_PROJECT_ID: "",
      FIREBASE_ADMIN_CLIENT_EMAIL: "",
      FIREBASE_ADMIN_PRIVATE_KEY: "",
      // Point the Ollama probe at a closed port so it fails immediately rather
      // than waiting out its 1.5s timeout on every embedding call.
      OLLAMA_BASE_URL: "http://127.0.0.1:1",
    },
  },
  resolve: {
    // Mirrors the "@/*" path alias in tsconfig.json so test files import
    // modules by the same specifier the application uses.
    alias: { "@": path.resolve(__dirname, ".") },
  },
});
