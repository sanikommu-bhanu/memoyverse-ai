/**
 * Did sharding actually make analysis faster, and did it cost accuracy?
 *
 * The claim being tested is specific: splitting extraction into concurrent,
 * line-cited shards makes the analyzing stage finish in under ten seconds
 * without extracting less or grounding worse. Both halves matter. A speedup
 * bought by returning fewer items is not a speedup, it is a regression wearing
 * a stopwatch — so this reports item counts and drop counts beside the timings
 * and runs both paths over the same fixtures in the same process.
 *
 *   npx vitest run --config harness/vitest.shard.config.ts
 */
import { describe, it, expect } from "vitest";
import { RESUME, CERTIFICATE, INTERNSHIP_LETTER, PROJECT_REPORT } from "../tests/fixtures";
import { extractKnowledge, guessDocumentKind } from "../lib/knowledge/extract";
import type { Extraction } from "../lib/knowledge/schema";

const ALL_DOCS = [
  { fileName: "Priya_Narayanan_Resume.pdf", text: RESUME },
  { fileName: "ML_Specialization_Certificate.pdf", text: CERTIFICATE },
  { fileName: "Nexora_Internship_Letter.pdf", text: INTERNSHIP_LETTER },
  { fileName: "Crop_Disease_Detector_Report.pdf", text: PROJECT_REPORT },
];

/**
 * `BENCH_ONLY=resume` runs a single fixture. A full pass spends about eight
 * minutes waiting out rate-limit windows, which is too slow a loop for
 * checking one document after a change to the grounding rule.
 */
const DOCS = process.env.BENCH_ONLY
  ? ALL_DOCS.filter((d) => d.fileName.toLowerCase().includes(process.env.BENCH_ONLY!.toLowerCase()))
  : ALL_DOCS;

/** `BENCH_SHARDED_ONLY=1` skips the baseline, halving the calls and the wait. */
const SHARDED_ONLY = process.env.BENCH_SHARDED_ONLY === "1";

/** Total extracted items, so a faster run that found less is visible as such. */
function itemCount(e: Extraction): number {
  return (
    e.skills.length +
    e.technologies.length +
    e.projects.length +
    e.experience.length +
    e.education.length +
    e.certifications.length +
    e.achievements.length +
    e.organizations.length
  );
}

function breakdown(e: Extraction): string {
  const parts: string[] = [];
  const add = (label: string, n: number) => {
    if (n) parts.push(`${label} ${n}`);
  };
  add("sk", e.skills.length);
  add("tech", e.technologies.length);
  add("proj", e.projects.length);
  add("exp", e.experience.length);
  add("edu", e.education.length);
  add("cert", e.certifications.length);
  add("ach", e.achievements.length);
  add("org", e.organizations.length);
  return parts.join(" ");
}

async function measure(mode: "single" | "sharded", doc: { fileName: string; text: string }) {
  const previous = process.env.EXTRACT_MODE;
  process.env.EXTRACT_MODE = mode === "single" ? "single" : "sharded";
  const started = Date.now();
  try {
    const result = await extractKnowledge(doc.text, doc.fileName);
    return { ms: Date.now() - started, result };
  } finally {
    if (previous === undefined) delete process.env.EXTRACT_MODE;
    else process.env.EXTRACT_MODE = previous;
  }
}

/**
 * Seconds of quiet left between documents.
 *
 * Not politeness — correctness of the measurement. A Cohere trial key allows
 * 20 chat requests per minute, and a resume dispatches five shards. Running
 * the documents back to back exhausts that window, and every later call then
 * measures how long this process waited for its own rate limiter rather than
 * how long the model took. The first attempt at this benchmark reported 47
 * seconds for a one-page certificate for exactly that reason.
 *
 * A real upload arrives into an empty window. Spacing reproduces that.
 */
const WINDOW_CLEAR_MS = 62_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("extraction: single call vs sharded", () => {
  it("reports wall time and yield for both paths", async () => {
    expect(process.env.COHERE_API_KEY, "COHERE_API_KEY must be set").toBeTruthy();

    const rows: string[] = [];
    let singleTotal = 0;
    let shardedTotal = 0;
    let shardedWorst = 0;

    for (const [index, doc] of DOCS.entries()) {
      const kind = guessDocumentKind(doc.text, doc.fileName);

      if (index > 0) await sleep(WINDOW_CLEAR_MS);

      const single = SHARDED_ONLY
        ? { ms: 0, result: { method: "skipped", extraction: null, dropped: {} } as never }
        : await measure("single", doc);

      if (!SHARDED_ONLY) await sleep(WINDOW_CLEAR_MS);
      const sharded = await measure("sharded", doc);

      singleTotal += single.ms;
      shardedTotal += sharded.ms;
      shardedWorst = Math.max(shardedWorst, sharded.ms);

      const shardDetail = (sharded.result.shards ?? [])
        .map((s) => `${s.id}${s.ok ? "" : "✗"} ${s.ms}ms`)
        .join(", ");

      rows.push(
        [
          ``,
          `── ${doc.fileName}  (${kind})`,
          SHARDED_ONLY
            ? ``
            : `   single   ${String(single.ms).padStart(6)}ms  ${single.result.method.padEnd(9)} ${itemCount(single.result.extraction)} items   ${breakdown(single.result.extraction)}`,
          `   sharded  ${String(sharded.ms).padStart(6)}ms  ${sharded.result.method.padEnd(9)} ${itemCount(sharded.result.extraction)} items   ${breakdown(sharded.result.extraction)}`,
          `   shards   ${shardDetail}`,
          `   dropped  ${SHARDED_ONLY ? "" : `single=${JSON.stringify(single.result.dropped)} `}sharded=${JSON.stringify(sharded.result.dropped)}`,
          sharded.result.aiError ? `   note     ${sharded.result.aiError}` : ``,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    console.log(
      [
        ...rows,
        ``,
        `════════════════════════════════════════════════════`,
        `  single   total ${singleTotal}ms   mean ${Math.round(singleTotal / DOCS.length)}ms`,
        `  sharded  total ${shardedTotal}ms   mean ${Math.round(shardedTotal / DOCS.length)}ms   worst ${shardedWorst}ms`,
        `  speedup  ${(singleTotal / Math.max(shardedTotal, 1)).toFixed(2)}×`,
        `════════════════════════════════════════════════════`,
      ].join("\n"),
    );

    // The point of the exercise. Stated as an assertion so a regression that
    // quietly puts analysis back over the budget fails rather than being
    // noticed later in a log nobody reads.
    expect(shardedWorst, "slowest document must analyze in under 10s").toBeLessThan(10_000);
  }, 900_000);
});
