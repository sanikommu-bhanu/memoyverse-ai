/**
 * Observation harness for everything downstream of the knowledge base:
 * portfolio, knowledge graph, career insights — and the property all of them
 * depend on, that one user's knowledge never reaches another's.
 *
 * Runs the genuine pipeline into the local store under two separate uids, then
 * reads each feature through its real entry point. The isolation check is last
 * and is the one with teeth: it asserts rather than reports, because a leak
 * there is the worst failure this system can have.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

import { RESUME, CERTIFICATE, INTERNSHIP_LETTER, PROJECT_REPORT } from "../tests/fixtures";
import { ingestDocument, type IngestInput } from "../lib/knowledge/pipeline";
import {
  listChunks, listDocuments, listEntities, listRelations, wipeKnowledge,
} from "../lib/knowledge/store";
import { buildKnowledgeProfile, buildGraphView, buildTimeline } from "../lib/knowledge/profile";
import { buildPortfolioContent } from "../lib/portfolio/content";
import { renderPortfolioHTML } from "../lib/portfolio/render";
import { computeInsights } from "../lib/insights";
import { isAdminConfigured } from "../lib/firebaseAdmin";

const OUT_DIR = path.resolve(__dirname, "out");
/**
 * Refuses to run against a real project.
 *
 * This harness seeds and wipes synthetic uids. Pointed at a live Firestore it
 * writes that test data into the real database — which is exactly what a
 * too-broad glob in vitest.harness.config.ts once caused. The config was fixed,
 * but a guard here cannot be undone by the next config edit.
 */
if (isAdminConfigured()) {
  throw new Error(
    "This harness must run with Firebase Admin unconfigured (use harness/vitest.profile.config.ts). " +
      "Refusing to seed test data into a live Firestore.",
  );
}

const USER_A = "harness-user-a";
const USER_B = "harness-user-b";

function input(fileName: string, text: string, i: number): IngestInput {
  return {
    docId: `h_${i}`,
    fileName,
    mime: "text/plain",
    sourceType: "upload",
    getText: async () => text,
  };
}

describe("downstream outputs and user isolation", () => {
  it("builds portfolio, graph and insights, and keeps two users separate", async () => {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    await wipeKnowledge(USER_A).catch(() => {});
    await wipeKnowledge(USER_B).catch(() => {});

    // ─── User A gets the full document set ───────────────────────────────────
    const docsA: [string, string][] = [
      ["Priya_Resume.pdf", RESUME],
      ["ML_Certificate.pdf", CERTIFICATE],
      ["Nexora_Internship.pdf", INTERNSHIP_LETTER],
      ["Crop_Disease_Report.pdf", PROJECT_REPORT],
    ];
    for (let i = 0; i < docsA.length; i++) {
      const r = await ingestDocument(USER_A, input(docsA[i][0], docsA[i][1], i));
      console.log(`A: ${docsA[i][0].padEnd(28)} ${r.doc.stage} entities=${r.stats?.entityCount ?? 0}`);
    }

    // ─── User B gets exactly one, different document ─────────────────────────
    const rb = await ingestDocument(USER_B, input("Only_Certificate.pdf", CERTIFICATE, 99));
    console.log(`B: Only_Certificate.pdf       ${rb.doc.stage} entities=${rb.stats?.entityCount ?? 0}`);

    const kpA = await buildKnowledgeProfile(USER_A);
    const kpB = await buildKnowledgeProfile(USER_B);

    // ─── Portfolio ───────────────────────────────────────────────────────────
    console.log("\n════════ PORTFOLIO ════════");
    const portfolio = await buildPortfolioContent(kpA);
    const p = portfolio as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(p)) {
      const size = Array.isArray(value)
        ? `${value.length} item(s)`
        : value && typeof value === "object"
          ? `{${Object.keys(value as object).length} field(s)}`
          : typeof value === "string"
            ? `"${value.slice(0, 70)}${value.length > 70 ? "…" : ""}"`
            : String(value);
      console.log(`  ${key.padEnd(22)} ${size}`);
    }

    const html = renderPortfolioHTML(portfolio);
    fs.writeFileSync(path.join(OUT_DIR, "portfolio.html"), html, "utf-8");
    const textOnly = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ");
    console.log(`  HTML: ${html.length} bytes, ${(textOnly.match(/\S+/g) ?? []).length} words of visible text`);

    // Placeholder content is the specific failure mode to look for here.
    // Case-sensitive, word-bounded: a case-insensitive "NaN" matches inside
    // "Narayanan" and reports a defect that is not there.
    const suspicious = [
      /Lorem ipsum/i, /John Doe/i, /Jane Doe/i, /your name here/i,
      /passionate/i, /cutting-edge/i, /innovative solutions/i,
      /\bundefined\b/, /\[object Object\]/, /\bNaN\b/,
    ].filter((re) => re.test(textOnly)).map((re) => re.source);
    console.log(`  Placeholder/generic phrases found: ${suspicious.length ? suspicious.join(", ") : "none"}`);

    // ─── Knowledge graph ─────────────────────────────────────────────────────
    console.log("\n════════ KNOWLEDGE GRAPH ════════");
    const graph = buildGraphView(kpA);
    console.log(`  nodes=${graph.nodes.length} edges=${graph.edges.length}`);
    const nodeIds = new Set(graph.nodes.map((n) => n.id));
    const dangling = graph.edges.filter((e) => !nodeIds.has(e.from) || !nodeIds.has(e.to));
    console.log(`  dangling edges: ${dangling.length}`);
    const edgeTypes = new Map<string, number>();
    for (const e of graph.edges) edgeTypes.set(e.type, (edgeTypes.get(e.type) ?? 0) + 1);
    console.log(`  edge types: ${[...edgeTypes].map(([t, n]) => `${t}=${n}`).join(", ") || "(none)"}`);
    for (const n of graph.nodes.slice(0, 12)) {
      console.log(`    ${n.type.padEnd(13)} ${n.label} (evidence ${n.weight})`);
    }

    // ─── Timeline / Journey ──────────────────────────────────────────────────
    const timeline = buildTimeline(kpA);
    console.log(`\n════════ JOURNEY ════════`);
    console.log(`  ${timeline.length} dated entries`);
    for (const t of timeline) console.log(`    ${t.dateLabel.padEnd(22)} ${t.type.padEnd(13)} ${t.title}`);

    // ─── Career insights ─────────────────────────────────────────────────────
    console.log("\n════════ CAREER INSIGHTS ════════");
    const insights = computeInsights(kpA);
    console.log(`  readiness=${insights.readiness} targetRole="${insights.targetRole}"`);
    console.log(`  resumeScore=${insights.resumeScore} portfolioScore=${insights.portfolioScore}`);
    console.log(`  docs total=${insights.totalDocs} contributing=${insights.contributingDocs}`);
    console.log(`  topSkills: ${insights.topSkills.slice(0, 10).join(", ") || "(none)"}`);
    console.log(`  missingSkills: ${insights.missingSkills.slice(0, 8).join(", ") || "(none)"}`);
    console.log(`  roleMatches: ${insights.roleMatches.slice(0, 4).map((r) => `${r.title} ${r.match}%`).join(" | ")}`);
    console.log(`  breakdown: ${JSON.stringify(insights.breakdown)}`);
    for (const c of insights.readinessComponents) {
      console.log(`    ${c.label.padEnd(24)} ${c.score}/${c.weight}  ${c.detail}`);
    }

    // ─── Isolation ───────────────────────────────────────────────────────────
    console.log("\n════════ USER ISOLATION ════════");
    const [entA, entB] = [await listEntities(USER_A), await listEntities(USER_B)];
    const [docA, docB] = [await listDocuments(USER_A), await listDocuments(USER_B)];
    const [chkA, chkB] = [await listChunks(USER_A), await listChunks(USER_B)];
    const [relA, relB] = [await listRelations(USER_A), await listRelations(USER_B)];

    console.log(`  A: ${docA.length} docs, ${entA.length} entities, ${relA.length} relations, ${chkA.length} chunks`);
    console.log(`  B: ${docB.length} docs, ${entB.length} entities, ${relB.length} relations, ${chkB.length} chunks`);

    // B only ever saw the certificate, so nothing that came from A's other
    // documents may appear anywhere in B's knowledge.
    const aOnlyDocIds = new Set(docA.map((d) => d.id));
    const bReferencedDocs = new Set(entB.flatMap((e) => e.sources.map((s) => s.docId)));
    const bleed = [...bReferencedDocs].filter((id) => aOnlyDocIds.has(id));
    console.log(`  B entities citing A's documents: ${bleed.length ? bleed.join(", ") : "none"}`);

    const bNames = new Set(entB.map((e) => e.name.toLowerCase()));
    const aExclusive = ["nexora technologies", "crop disease detector", "campus bus tracker"];
    const leaked = aExclusive.filter((n) => bNames.has(n));
    console.log(`  A-exclusive entities present for B: ${leaked.length ? leaked.join(", ") : "none"}`);
    console.log(`  B portfolio projects: ${(await buildPortfolioContent(kpB)).projects?.length ?? 0}`);

    expect(bleed, "user B must not reference user A's documents").toHaveLength(0);
    expect(leaked, "user B must not have user A's entities").toHaveLength(0);
    expect(chkB.length).toBeLessThan(chkA.length);
    expect(docB).toHaveLength(1);

    console.log(`\nArtifacts: ${OUT_DIR}\n`);
    await wipeKnowledge(USER_A).catch(() => {});
    await wipeKnowledge(USER_B).catch(() => {});
  });
});
