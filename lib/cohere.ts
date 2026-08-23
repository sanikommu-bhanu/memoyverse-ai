// ─── 1. Client Initialization ───────────────────────────────────────────────
const KEY = process.env.COHERE_API_KEY || "";

/**
 * Which chat model serves every generation call.
 *
 * Analysis is 92-97% of an upload and is a single chat call, so its cost is
 * this model's generation speed times the tokens it emits — which makes this
 * constant worth more than every other optimization in the pipeline combined.
 * Measured over the real extraction prompt and fixtures
 * (harness/model-bench.harness.ts, four documents):
 *
 *   command-r-08-2024     157s total    16 tok/s on the resume   baseline
 *   command-a-03-2025      53s total    56 tok/s   same items, none ungrounded
 *   command-r7b-12-2024    35s total    89 tok/s   BUT see below
 *
 * command-r7b is the fastest and is deliberately not chosen: on the project
 * report fixture all five of the items it extracted failed the evidence
 * grounding check, and on the resume it returned objects where the schema
 * requires strings. Speed bought by inventing quotes is not speed, it is the
 * one failure this system exists to prevent.
 *
 * Overridable so a deployment can move to a newer model without a code change.
 */
const CHAT_MODEL = process.env.COHERE_CHAT_MODEL || "command-a-03-2025";
export const hasKey = () => Boolean(KEY && KEY.trim().length > 0);
import { isOllamaAvailable, ollamaEmbed, ollamaGenerate } from "./ollama";

// Startup Diagnostics
if (typeof process !== "undefined" && !process.env.__COHERE_DIAGNOSTICS_RUN) {
  process.env.__COHERE_DIAGNOSTICS_RUN = "1";
  const missing = [
    !KEY && "COHERE_API_KEY",
    !process.env.FIREBASE_ADMIN_PROJECT_ID && "FIREBASE_ADMIN_*",
    !process.env.GITHUB_CLIENT_ID && "GITHUB_*",
    !process.env.GOOGLE_CLIENT_ID && "GOOGLE_*",
    !process.env.LINKEDIN_CLIENT_ID && "LINKEDIN_*",
    !process.env.MICROSOFT_CLIENT_ID && "MICROSOFT_*"
  ].filter(Boolean);
  if (missing.length > 0) {
    console.warn("[Startup Warning] Missing environment variables. Some features will fall back to local mode or fail:", missing.join(", "));
  }

  // Diagnostic check.
  //
  // Off unless asked for, because it is a real chat call made on every cold
  // process, outside the throttle queue, against the same per-account chat
  // budget as the analysis it is about to compete with. On serverless that is
  // one wasted request per cold start for information the first genuine call
  // reports anyway.
  const checkCohereKey = async () => {
    if (process.env.COHERE_DIAGNOSTICS !== "1") return;
    if (!hasKey()) {
      console.warn("[Cohere Diagnostic] No key provided.");
      return;
    }
    try {
      // 1-token chat request to test the key
      const res = await fetch("https://api.cohere.com/v2/chat", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${KEY}`,
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify({
          model: CHAT_MODEL,
          messages: [{ role: "user", content: "Hi" }],
          max_tokens: 1
        })
      });
      const data = await res.json();
      if (!res.ok) {
        console.error(`[Cohere Diagnostic] Key rejected! Status: ${res.status}. Error:`, data?.message || data);
      } else {
        console.log(`[Cohere Diagnostic] Key is valid. Access to Cohere APIs confirmed.`);
      }
    } catch (e: any) {
      console.error("[Cohere Diagnostic] Network error checking key:", e.message);
    }
  };
  checkCohereKey();
}

// ─── 2. Rate Limiting & Queueing ────────────────────────────────────────────
/**
 * Sliding-window rate limiter.
 *
 * The previous implementation spaced every call by a fixed interval, which
 * made concurrency impossible: two calls issued at the same instant were run
 * three seconds apart even though the account's budget had room for both. That
 * is the correct shape for a serial pipeline and the wrong one for a parallel
 * extractor — sharding analysis into five concurrent calls bought nothing,
 * because the queue put them back in a line.
 *
 * A sliding window models the actual limit instead. Cohere counts *requests
 * per minute*; within that budget it does not care whether they arrive
 * together. So a burst of five starts immediately, and only the call that
 * would genuinely exceed the window waits — until the oldest timestamp falls
 * out of it, not for a fixed interval.
 *
 * `enqueue()` keeps its old signature so every call site is unchanged.
 */
class RateLimiter {
  /** Timestamps of calls admitted within the current window. */
  private admitted: number[] = [];
  /** Resolvers waiting for room, served strictly in arrival order. */
  private waiting: (() => void)[] = [];
  private draining = false;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number = 60_000,
  ) {}

  /** Drops timestamps that have aged out of the window. */
  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.admitted.length && this.admitted[0] <= cutoff) this.admitted.shift();
  }

  /** Resolves when this caller may issue its request. */
  async enqueue(): Promise<void> {
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;

    while (this.waiting.length) {
      const now = Date.now();
      this.prune(now);

      if (this.admitted.length < this.limit) {
        this.admitted.push(now);
        this.waiting.shift()!();
        continue;
      }

      // The window is full. The earliest moment room opens is when the oldest
      // admitted call ages out — waiting any less would just spin.
      const waitMs = this.admitted[0] + this.windowMs - now;
      await new Promise((r) => setTimeout(r, Math.max(waitMs, 25)));
    }

    this.draining = false;
  }
}

/**
 * Requests per minute allowed against each endpoint.
 *
 * Defaults match Cohere TRIAL key limits (Embed 5/min, Chat 20/min). A paid
 * key is far higher, so both are env-overridable — a production deployment
 * that left these at trial values would throttle itself for no reason.
 *
 * `COHERE_*_INTERVAL_MS` from the previous fixed-interval scheme is still
 * honoured so existing deployments keep working: an interval of N ms is the
 * same budget as 60000/N requests per minute.
 */
function rpmFrom(rpmVar: string, intervalVar: string, fallbackRpm: number): number {
  const rpm = Number(process.env[rpmVar]);
  if (Number.isFinite(rpm) && rpm > 0) return rpm;
  const interval = Number(process.env[intervalVar]);
  if (Number.isFinite(interval) && interval > 0) return Math.max(1, Math.floor(60_000 / interval));
  return fallbackRpm;
}

const EMBED_RPM = rpmFrom("COHERE_EMBED_RPM", "COHERE_EMBED_INTERVAL_MS", 5);
const CHAT_RPM = rpmFrom("COHERE_CHAT_RPM", "COHERE_CHAT_INTERVAL_MS", 20);
const embedQueue = new RateLimiter(EMBED_RPM);
const chatQueue = new RateLimiter(CHAT_RPM);

// ─── 3. Retry Logic & Error Handling ────────────────────────────────────────
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

function formatError(e: any): never {
  const msg = e?.message || String(e);
  if (msg.includes("invalid api token") || msg.includes("401") || msg.includes("403")) {
    throw new Error("Invalid API key");
  }
  if (msg.includes("429") || msg.includes("quota") || msg.includes("rate limit")) {
    throw new Error("Rate limit exceeded");
  }
  if (msg.includes("503") || msg.includes("500") || msg.includes("Unavailable") || msg.includes("504")) {
    throw new Error("Service unavailable. The AI service is currently down.");
  }
  if (e?.name === "TimeoutError" || msg.includes("timeout")) {
    throw new Error("Request timed out.");
  }
  throw new Error(`Network error or AI failure: ${msg}`);
}

async function withRetry<T>(fn: () => Promise<T>, retries = 3): Promise<T> {
  let lastError;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await fn();
    } catch (e: any) {
      lastError = e;
      const msg = e?.message || "";
      // Don't retry on 401/403 Invalid Key or Timeouts
      if (e?.name === "TimeoutError" || msg.includes("invalid api token") || msg.includes("401") || msg.includes("403")) {
        break;
      }
      // Exponential backoff for 429 and 500s
      const backoff = Math.min(1000 * Math.pow(2, attempt), 8000);
      await delay(backoff);
    }
  }
  return formatError(lastError);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const e = new Error("Request timed out.");
      e.name = "TimeoutError";
      reject(e);
    }, ms);
    promise.then(resolve).catch(reject).finally(() => clearTimeout(timer));
  });
}

// ─── 4. Operations ──────────────────────────────────────────────────────────

/** Real 1024-dim Cohere embedding via embed-v4.0. Falls back to Ollama → local on failure. */
export async function embed(text: string, isQuery = false): Promise<{values: number[], source: "cohere" | "local", dim: number}> {
  if (!hasKey()) {
    try {
      if (await isOllamaAvailable()) {
        const vals = await ollamaEmbed(text);
        console.log(`[Embed] Served by Ollama (${vals.length}-dim)`);
        return { values: vals, source: "local", dim: vals.length };
      }
    } catch (e: any) {
      console.warn("[Embed] Ollama failed:", e.message);
    }
    const vals = localEmbed(text);
    return { values: vals, source: "local", dim: vals.length };
  }
  
  try {
    return await withRetry(async () => {
      await embedQueue.enqueue(); // Respect 5/min limit
      
      const res = await withTimeout(fetch("https://api.cohere.com/v1/embed", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${KEY}`,
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify({
          model: "embed-english-v3.0",
          texts: [text.slice(0, 8000)],
          input_type: isQuery ? "search_query" : "search_document",
          embedding_types: ["float"]
        })
      }), 12000);
      
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Failed to embed with Cohere");
      
      const vals = data.embeddings?.float?.[0];
      if (vals && vals.length > 0) {
        console.log(`[Embed] Served by Cohere (${vals.length}-dim)`);
        return { values: vals, source: "cohere", dim: vals.length };
      }
      const localVals = localEmbed(text);
      return { values: localVals, source: "local", dim: localVals.length };
    });
  } catch (e: any) {
    console.warn(`[Embed] Cohere failed: ${e?.message} — trying Ollama…`);
    try {
      if (await isOllamaAvailable()) {
        const vals = await ollamaEmbed(text);
        console.log(`[Embed] Served by Ollama fallback (${vals.length}-dim)`);
        return { values: vals, source: "local", dim: vals.length };
      }
    } catch (oe: any) {
      console.warn("[Embed] Ollama fallback also failed:", oe.message);
    }
    const vals = localEmbed(text);
    return { values: vals, source: "local", dim: vals.length };
  }
}

/**
 * Embeds many texts in a single API call.
 *
 * Cohere's embed endpoint accepts up to 96 inputs per request, and the trial
 * key's rate limit is counted per *request*, not per text. Embedding a
 * 24-chunk document one chunk at a time therefore costs 24 slots against a
 * 5-per-minute limit — nearly five minutes of throttled waiting for one upload.
 * Batching turns that into a single call, which is what makes chunk-level
 * retrieval affordable on a free key.
 */
const EMBED_BATCH_SIZE = 96;

export async function embedBatch(
  texts: string[],
  isQuery = false
): Promise<{ values: number[][], source: "cohere" | "local", dim: number }> {
  if (!texts.length) return { values: [], source: "local", dim: 0 };

  const localAll = () => {
    const values = texts.map(t => localEmbed(t));
    return { values, source: "local" as const, dim: values[0]?.length ?? 0 };
  };

  if (!hasKey()) {
    try {
      if (await isOllamaAvailable()) {
        const values: number[][] = [];
        for (const t of texts) values.push(await ollamaEmbed(t));
        console.log(`[Embed] ${texts.length} chunk(s) served by Ollama`);
        return { values, source: "local", dim: values[0]?.length ?? 0 };
      }
    } catch (e: any) {
      console.warn("[Embed] Ollama batch failed:", e.message);
    }
    return localAll();
  }

  try {
    const values: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
      const slice = texts.slice(i, i + EMBED_BATCH_SIZE);
      const batch = await withRetry(async () => {
        await embedQueue.enqueue();
        const res = await withTimeout(fetch("https://api.cohere.com/v1/embed", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${KEY}`,
            "Content-Type": "application/json",
            "Accept": "application/json"
          },
          body: JSON.stringify({
            model: "embed-english-v3.0",
            texts: slice.map(t => t.slice(0, 8000)),
            input_type: isQuery ? "search_query" : "search_document",
            embedding_types: ["float"]
          })
        }), 30000);

        const data = await res.json();
        if (!res.ok) throw new Error(data.message || "Failed to embed with Cohere");
        const out = data.embeddings?.float;
        if (!Array.isArray(out) || out.length !== slice.length) {
          throw new Error(`Cohere returned ${out?.length ?? 0} embeddings for ${slice.length} texts`);
        }
        return out as number[][];
      });
      values.push(...batch);
    }
    console.log(`[Embed] ${texts.length} chunk(s) served by Cohere (${values[0]?.length ?? 0}-dim)`);
    return { values, source: "cohere", dim: values[0]?.length ?? 0 };
  } catch (e: any) {
    console.warn(`[Embed] Cohere batch failed: ${e?.message} — falling back to local`);
    try {
      if (await isOllamaAvailable()) {
        const values: number[][] = [];
        for (const t of texts) values.push(await ollamaEmbed(t));
        return { values, source: "local", dim: values[0]?.length ?? 0 };
      }
    } catch { /* fall through to the deterministic local embedder */ }
    return localAll();
  }
}

/**
 * Generate text using Cohere command-r. Falls back to Ollama if key is absent.
 * `json` forces Cohere's structured JSON output mode — only pass it for
 * callers that actually parse the result as JSON (see analyze.ts). Forcing
 * json_object mode on prose/markdown prompts (chat answers, resumes) makes
 * Cohere wrap or mangle the output instead of returning readable text.
 */
export async function generate(
  prompt: string,
  maxTokens = 800,
  opts: { json?: boolean; timeoutMs?: number } = {}
): Promise<string> {
  if (!hasKey()) {
    try {
      if (await isOllamaAvailable()) {
        console.log("[Generate] Served by Ollama (no Cohere key)");
        return ollamaGenerate(prompt, maxTokens);
      }
    } catch (e: any) {
      console.warn("[Generate] Ollama failed:", e.message);
    }
    throw new Error("API key not valid. Please pass a valid API key.");
  }

  return await withRetry(async () => {
    await chatQueue.enqueue(); // Respect 20/min limit

    const res = await withTimeout(fetch("https://api.cohere.com/v2/chat", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${KEY}`,
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify({
        model: CHAT_MODEL,
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxTokens,
        temperature: 0.1,
        ...(opts.json ? { response_format: { type: "json_object" } } : {}),
      })
      // Structured knowledge extraction returns far more tokens than a chat
      // answer and needs a correspondingly longer ceiling; callers that know
      // they are asking for a large document pass their own timeout.
    }), opts.timeoutMs ?? 20000);

    const data = await res.json();
    if (!res.ok) {
      const e = new Error(data.message || "Failed to generate text with Cohere");
      (e as any).status = res.status;
      throw e;
    }

    const text = data.message?.content?.[0]?.text;
    if (!text) throw new Error("Empty response from AI");

    console.log("[Generate] Served by Cohere");
    return text.trim();
  });
}

/**
 * Streaming variant of generate() — yields text deltas as they arrive from
 * Cohere's v2 chat streaming endpoint (newline-delimited JSON events, not
 * classic `data:` SSE). Falls back to a single-chunk yield from Ollama or
 * the non-streaming call when Cohere isn't configured/available.
 */
export async function* generateStream(prompt: string, maxTokens = 800): AsyncGenerator<string> {
  if (!hasKey()) {
    if (await isOllamaAvailable().catch(() => false)) {
      yield await ollamaGenerate(prompt, maxTokens);
      return;
    }
    throw new Error("API key not valid. Please pass a valid API key.");
  }

  await chatQueue.enqueue(); // Respect 20/min limit

  const res = await withTimeout(fetch("https://api.cohere.com/v2/chat", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${KEY}`,
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    body: JSON.stringify({
      model: CHAT_MODEL,
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
      temperature: 0.1,
      stream: true,
    }),
  }), 30000);

  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.message || `Failed to stream from Cohere (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let gotAny = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (!line) continue;
        try {
          const evt = JSON.parse(line);
          const delta = evt?.delta?.message?.content?.text;
          if (evt?.type === "content-delta" && typeof delta === "string") {
            gotAny = true;
            yield delta;
          }
        } catch {
          // Not a JSON event line (e.g. keep-alive) — ignore.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (!gotAny) throw new Error("Empty streamed response from AI");
}

export function parseJSON<T>(t: string, fb: T): T {
  try {
    const clean = t.replace(/```json|```/gi, "").trim();
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(clean.substring(start, end + 1)) as T;
    }
    return JSON.parse(clean) as T;
  } catch {
    return fb;
  }
}

// ─── 5. Local Fallback (unchanged) ──────────────────────────────────────────
const VOCAB = [
  "python","javascript","typescript","react","node","java","c++","tensorflow","pytorch",
  "machine learning","deep learning","computer vision","nlp","sql","mongodb","firebase",
  "aws","docker","kubernetes","git","github","figma","data structures","algorithms",
  "opencv","flask","django","express","nextjs","html","css","tailwind","api","graphql",
  "linux","cloud","certificate","project","internship","research","achievement","resume",
  "skill","university","college","hackathon","award","publication","2021","2022","2023",
  "2024","2025","2026","engineer","developer","intern","analyst","scientist","student",
  "bachelor","master","degree","coursera","udemy","google","microsoft","amazon","meta",
  "mobile","web","backend","frontend","fullstack","devops","ai","ml","data","analysis",
  "pandas","numpy","kaggle","excel","portfolio","linkedin","certification","completion",
  "issued","workshop","conference","paper","thesis","leadership","team","experience",
];
function localEmbed(text: string): number[] {
  const l = text.toLowerCase();
  return VOCAB.map(w => Math.min(1, (l.split(w).length - 1) * 0.4));
}
