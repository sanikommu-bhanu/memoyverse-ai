/**
 * The knowledge base itself.
 *
 * One endpoint serving the graph, the timeline and the structured profile,
 * because all three are projections of the same entity and relation
 * collections. Separate endpoints would each pay for the same full read and
 * could return views that disagree with one another.
 *
 * `?view=` selects the projection; `?entity=` returns one entity with the full
 * evidence chain behind it.
 */
import { NextRequest, NextResponse } from "next/server";
import { resolveUid, isUidError } from "@/lib/authGuard";
import { buildGraphView, buildJourney, buildKnowledgeProfile } from "@/lib/knowledge/profile";
import { listEntities, listRelations } from "@/lib/knowledge/store";
import { toClientEntity } from "@/lib/knowledge/present";
import type { Entity } from "@/lib/knowledge/types";

/** Strips provenance quotes from list responses to keep payloads small. */
function summarizeEntity(entity: Entity) {
  return {
    id: entity.id,
    type: entity.type,
    ...(entity.subtype ? { subtype: entity.subtype } : {}),
    name: entity.name,
    attributes: entity.attributes,
    evidenceCount: new Set(entity.sources.map((s) => s.docId)).size,
    sourceTitles: [...new Set(entity.sources.map((s) => s.docTitle))],
    confidence: entity.confidence,
    ...(entity.conflicts?.length ? { hasConflicts: true } : {}),
  };
}

export async function GET(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const params = new URL(req.url).searchParams;
  const view = params.get("view") ?? "profile";
  const entityId = params.get("entity");

  try {
    // ─── One entity, with everything backing it ──────────────────────────────
    if (entityId) {
      const [entities, relations] = await Promise.all([listEntities(uid), listRelations(uid)]);
      const entity = entities.find((e) => e.id === entityId);
      if (!entity) return NextResponse.json({ error: "Entity not found" }, { status: 404 });

      const byId = new Map(entities.map((e) => [e.id, e]));
      const connected = relations
        .filter((r) => r.fromId === entityId || r.toId === entityId)
        .map((r) => {
          const otherId = r.fromId === entityId ? r.toId : r.fromId;
          const other = byId.get(otherId);
          return other
            ? {
                relation: r.type,
                direction: r.fromId === entityId ? "out" : "in",
                entity: summarizeEntity(other),
                weight: r.weight,
              }
            : null;
        })
        .filter(Boolean);

      return NextResponse.json({ entity: toClientEntity(entity), connected });
    }

    const kp = await buildKnowledgeProfile(uid);

    if (view === "graph") {
      const { nodes, edges } = buildGraphView(kp);
      return NextResponse.json({
        nodes,
        edges,
        totals: { entities: nodes.length, relations: edges.length, documents: kp.documents.length },
      });
    }

    if (view === "timeline") {
      // Both halves are returned: `undated` is entities the extractor found
      // but that carry no date, which the client must still show. Working
      // that list out client-side from documents missing off the timeline
      // silently lost every undated item that shared a document with a dated
      // one. See buildJourney.
      const { dated, undated } = buildJourney(kp);
      return NextResponse.json({ timeline: dated, undated });
    }

    // ─── Default: the structured profile ─────────────────────────────────────
    return NextResponse.json({
      profile: kp.profile,
      technicalSkills: kp.technicalSkills.map(summarizeEntity),
      softSkills: kp.softSkills.map(summarizeEntity),
      technologies: kp.technologies.map(summarizeEntity),
      projects: kp.projects.map(summarizeEntity),
      experience: kp.experience.map(summarizeEntity),
      internships: kp.internships.map(summarizeEntity),
      education: kp.education.map(summarizeEntity),
      certifications: kp.certifications.map(summarizeEntity),
      achievements: kp.achievements.map(summarizeEntity),
      organizations: kp.organizations.map(summarizeEntity),
      links: kp.links.map(summarizeEntity),
      counts: {
        documents: kp.documents.length,
        contributingDocuments: kp.sourceDocumentCount,
        relations: kp.relations.length,
      },
      generatedAt: kp.generatedAt,
    });
  } catch (e: unknown) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to load knowledge base" },
      { status: 500 },
    );
  }
}
