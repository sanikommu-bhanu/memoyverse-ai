/**
 * Which Cohere model should the extraction stage use?
 *
 * The analyzing stage is 92-97% of every upload and is one chat call, so its
 * cost is the model's generation speed times the tokens it emits. This times
 * the REAL extraction prompt over the REAL fixtures on each candidate model and
 * validates the output against the real schema, so speed is never bought by
 * silently accepting worse extractions.
 */
import { describe, it } from "vitest";
import { RESUME, CERTIFICATE, INTERNSHIP_LETTER, PROJECT_REPORT } from "../tests/fixtures";
import { buildExtractionPrompt, guessDocumentKind } from "../lib/knowledge/extract";
import { validateExtraction, filterUngrounded } from "../lib/knowledge/schema";

const KEY = process.env.COHERE_API_KEY || "";

const MODELS = [
  "command-r-08-2024",   // what ships today
  "command-a-03-2025",
  "command-r7b-12-2024",
];

const DOCS = [
  { fileName: "Priya_Narayanan_Resume.pdf", text: RESUME },
  { fileName: "ML_Specialization_Certificate.pdf", text: CERTIFICATE },
  { fileName: "Nexora_Internship_Letter.pdf", text: INTERNSHIP_LETTER },
  { fileName: "Crop_Disease_Detector_Report.pdf", text: PROJECT_REPORT },
];

async function call(model: string, prompt: string) {
  const started = Date.now();
  const res = await fetch("https://api.cohere.com/v2/chat", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 3000,
      temperature: 0.1,
      response_format: { type: "json_object" },
    }),
  });
  const data: any = await res.json();
  const ms = Date.now() - started;
  if (!res.ok) return { ms, error: data?.message || `HTTP ${res.status}` };
  const text = data?.message?.content?.[0]?.text ?? "";
  return { ms, text, outTokens: data?.usage?.tokens?.output_tokens ?? 0 };
}

function parse(t: string): unknown {
  try {
    const clean = t.replace(/```json|```/gi, "").trim();
    const s = clean.indexOf("{"), e = clean.lastIndexOf("}");
    return JSON.parse(s !== -1 && e > s ? clean.slice(s, e + 1) : clean);
  } catch { return null; }
}

/** Counts what the pipeline would actually persist from this extraction. */
function itemCount(x: any): number {
  const keys = ["skills","technologies","projects","experience","education","certifications","achievements","organizations"];
  return keys.reduce((n, k) => n + (Array.isArray(x?.[k]) ? x[k].length : 0), 0);
}

describe("extraction model comparison", () => {
  it("times the real extraction prompt on each candidate model", async () => {
    if (!KEY) throw new Error("COHERE_API_KEY missing");

    const totals: Record<string, number> = {};

    for (const model of MODELS) {
      console.log(`\n════════ ${model} ════════`);
      let total = 0;
      for (const d of DOCS) {
        const kind = guessDocumentKind(d.text, d.fileName);
        const prompt = buildExtractionPrompt(d.text, d.fileName, kind);
        const r = await call(model, prompt);
        total += r.ms;
        if ((r as any).error) {
          console.log(`  ${d.fileName.padEnd(38)} ${String(r.ms).padStart(7)}ms  ERROR ${(r as any).error}`);
          continue;
        }
        const parsed = parse((r as any).text);
        const outcome = parsed ? validateExtraction(parsed) : { ok: false, errors: "unparseable" as string };
        let grounded = "-";
        let items = 0;
        if (outcome.ok && (outcome as any).data) {
          const f = filterUngrounded((outcome as any).data, d.text);
          items = itemCount(f.data);
          const droppedN = Object.values(f.dropped).reduce((a: number, b: any) => a + b, 0);
          grounded = `${items} items kept, ${droppedN} dropped as ungrounded`;
        } else {
          grounded = `INVALID: ${(outcome as any).errors}`.slice(0, 110);
        }
        const tok = (r as any).outTokens;
        console.log(
          `  ${d.fileName.padEnd(38)} ${String(r.ms).padStart(7)}ms  ` +
          `${String(tok).padStart(5)} out-tok  ${tok && r.ms ? Math.round(tok / (r.ms / 1000)) : 0} tok/s  ${grounded}`
        );
      }
      totals[model] = total;
      console.log(`  ── total ${total}ms`);
    }

    console.log("\n════════ SUMMARY (4 documents) ════════");
    const base = totals[MODELS[0]] || 1;
    for (const m of MODELS) {
      const t = totals[m];
      console.log(`  ${m.padEnd(24)} ${String(t).padStart(7)}ms   ${t === base ? "baseline" : `${(base / t).toFixed(1)}x faster`}`);
    }
    console.log("");
  });
});
