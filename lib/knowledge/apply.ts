/**
 * Maps a validated {@link Extraction} onto the entity/relation graph.
 *
 * This is the step the product description calls "separating the document into
 * meaningful entities". A certificate does not become a "Certificate" blob — it
 * becomes a Certification entity, an Organization entity for its issuer, a
 * Skill entity for what it validates, and the ISSUED_BY / VALIDATES_SKILL edges
 * that connect them. Every entity and every edge carries the certificate's
 * verbatim evidence quote as its provenance.
 */
import { GraphBuilder, makeProvenance, toDateRange } from "./merge";
import { isSoftSkill } from "./normalize";
import type { Extraction } from "./schema";
import type { EntityAttributes, EntitySubtype, Provenance, SourceType } from "./types";

export interface ApplyContext {
  docId: string;
  docTitle: string;
  sourceType: SourceType;
  /** Effective date of the document, used to break attribute conflicts. */
  documentDate?: string;
}

export interface ApplyResult {
  /** Ids of every entity this document contributed to. */
  entityIds: string[];
  conflicts: { entityId: string; attribute: string; resolvedTo: string; reason: string }[];
}

/**
 * Upserts a list of skill names discovered inside a larger item (a project's
 * tech stack, a certificate's topics) and links them back to that item.
 *
 * The parent's evidence quote is reused as provenance: the sentence that proves
 * the project exists is the same sentence that proves the project used Python.
 */
function linkNames(
  builder: GraphBuilder,
  names: string[],
  type: "skill" | "technology",
  parentId: string,
  relation: "USES_TECHNOLOGY" | "DEMONSTRATES_SKILL" | "VALIDATES_SKILL",
  provenance: Provenance,
  documentDate?: string,
): string[] {
  const ids: string[] = [];
  for (const name of names) {
    const subtype: EntitySubtype | undefined =
      type === "skill" ? (isSoftSkill(name) ? "soft" : "technical") : undefined;
    const id = builder.upsert({ type, subtype, name, provenance, documentDate });
    if (!id) continue;
    builder.relate(parentId, id, relation, provenance);
    ids.push(id);
  }
  return ids;
}

/** Drops empty strings and empty arrays so nothing is stored as a placeholder. */
function attrs(input: EntityAttributes): EntityAttributes {
  const out: EntityAttributes = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

export function applyExtraction(
  builder: GraphBuilder,
  extraction: Extraction,
  ctx: ApplyContext,
): ApplyResult {
  const touched = new Set<string>();
  const conflictsBefore = builder.detectedConflicts.length;

  const prov = (confidence: number, quote?: string, section?: string): Provenance =>
    makeProvenance({
      docId: ctx.docId,
      docTitle: ctx.docTitle,
      sourceType: ctx.sourceType,
      confidence,
      ...(quote ? { quote } : {}),
      ...(section ? { section } : {}),
    });

  const track = (id: string) => {
    if (id) touched.add(id);
    return id;
  };

  // ─── Organizations ─────────────────────────────────────────────────────────
  // Upserted first so later items (experience, certifications) can attach to
  // the same entity rather than creating a near-duplicate from their own
  // spelling of the name.
  for (const org of extraction.organizations) {
    track(
      builder.upsert({
        type: "organization",
        subtype: org.kind as EntitySubtype,
        name: org.name,
        provenance: prov(org.confidence, org.evidence),
        documentDate: ctx.documentDate,
      }),
    );
  }

  // ─── Standalone skills and technologies ────────────────────────────────────
  for (const skill of extraction.skills) {
    track(
      builder.upsert({
        type: "skill",
        subtype: skill.kind as EntitySubtype,
        name: skill.name,
        provenance: prov(skill.confidence, skill.evidence, "skills"),
        documentDate: ctx.documentDate,
      }),
    );
  }
  for (const tech of extraction.technologies) {
    track(
      builder.upsert({
        type: "technology",
        name: tech.name,
        provenance: prov(tech.confidence, tech.evidence),
        documentDate: ctx.documentDate,
      }),
    );
  }

  // ─── Projects ──────────────────────────────────────────────────────────────
  for (const project of extraction.projects) {
    const p = prov(project.confidence, project.evidence, "projects");
    const id = track(
      builder.upsert({
        type: "project",
        name: project.name,
        attributes: attrs({
          description: project.description,
          problem: project.problem,
          solution: project.solution,
          outcome: project.outcome,
          contribution: project.contribution,
          organization: project.organization,
          url: project.url,
          dates: toDateRange(project.startDate, project.endDate),
        }),
        provenance: p,
        documentDate: ctx.documentDate,
      }),
    );
    if (!id) continue;

    linkNames(builder, project.technologies, "technology", id, "USES_TECHNOLOGY", p, ctx.documentDate)
      .forEach(track);
    linkNames(builder, project.skills, "skill", id, "DEMONSTRATES_SKILL", p, ctx.documentDate)
      .forEach(track);

    if (project.organization) {
      const orgId = track(
        builder.upsert({
          type: "organization",
          name: project.organization,
          provenance: p,
          documentDate: ctx.documentDate,
        }),
      );
      builder.relate(id, orgId, "PART_OF", p);
    }
    if (project.url) {
      const linkId = track(
        builder.upsert({
          type: "link",
          subtype: /github\.com/i.test(project.url) ? "github" : "portfolio",
          name: project.url,
          attributes: { url: project.url },
          provenance: p,
          documentDate: ctx.documentDate,
        }),
      );
      builder.relate(id, linkId, "HAS_LINK", p);
    }
  }

  // ─── Experience (work and internships) ─────────────────────────────────────
  for (const exp of extraction.experience) {
    const p = prov(exp.confidence, exp.evidence, "experience");
    // Named by role and organization together: two different internships at
    // two different companies must not collapse onto one "Intern" entity.
    const displayName = exp.organization ? `${exp.role} at ${exp.organization}` : exp.role;
    const id = track(
      builder.upsert({
        type: "experience",
        subtype: exp.kind as EntitySubtype,
        name: displayName,
        attributes: attrs({
          title: exp.role,
          organization: exp.organization,
          location: exp.location,
          highlights: exp.highlights,
          dates: toDateRange(exp.startDate, exp.endDate, exp.current),
        }),
        provenance: p,
        documentDate: ctx.documentDate,
      }),
    );
    if (!id) continue;

    const roleId = track(
      builder.upsert({ type: "role", name: exp.role, provenance: p, documentDate: ctx.documentDate }),
    );
    builder.relate(id, roleId, "HAS_ROLE", p);

    if (exp.organization) {
      const orgId = track(
        builder.upsert({
          type: "organization",
          subtype: "company",
          name: exp.organization,
          provenance: p,
          documentDate: ctx.documentDate,
        }),
      );
      builder.relate(id, orgId, "WORKED_AT", p);
    }

    linkNames(builder, exp.technologies, "technology", id, "USES_TECHNOLOGY", p, ctx.documentDate)
      .forEach(track);
    linkNames(builder, exp.skills, "skill", id, "DEMONSTRATES_SKILL", p, ctx.documentDate)
      .forEach(track);
  }

  // ─── Education ─────────────────────────────────────────────────────────────
  for (const edu of extraction.education) {
    const p = prov(edu.confidence, edu.evidence, "education");
    const displayName = edu.organization ? `${edu.degree} — ${edu.organization}` : edu.degree;
    const id = track(
      builder.upsert({
        type: "education",
        name: displayName,
        attributes: attrs({
          title: edu.degree,
          field: edu.field,
          organization: edu.organization,
          grade: edu.grade,
          dates: toDateRange(edu.startDate, edu.endDate),
        }),
        provenance: p,
        documentDate: ctx.documentDate,
      }),
    );
    if (!id) continue;

    if (edu.organization) {
      const orgId = track(
        builder.upsert({
          type: "organization",
          subtype: "university",
          name: edu.organization,
          provenance: p,
          documentDate: ctx.documentDate,
        }),
      );
      builder.relate(id, orgId, "STUDIED_AT", p);
    }
  }

  // ─── Certifications ────────────────────────────────────────────────────────
  for (const cert of extraction.certifications) {
    const p = prov(cert.confidence, cert.evidence, "certifications");
    const id = track(
      builder.upsert({
        type: "certification",
        name: cert.name,
        attributes: attrs({
          issuer: cert.issuer,
          credentialId: cert.credentialId,
          url: cert.credentialUrl,
          dates: toDateRange(cert.issueDate, cert.expiryDate),
        }),
        provenance: p,
        documentDate: ctx.documentDate,
      }),
    );
    if (!id) continue;

    if (cert.issuer) {
      const orgId = track(
        builder.upsert({
          type: "organization",
          subtype: "issuer",
          name: cert.issuer,
          provenance: p,
          documentDate: ctx.documentDate,
        }),
      );
      builder.relate(id, orgId, "ISSUED_BY", p);
    }
    // A certification both validates a skill and is evidence the person has
    // it — the two edges answer different questions ("what proves this skill?"
    // versus "what skills does this credential cover?").
    for (const skillId of linkNames(
      builder, cert.skills, "skill", id, "VALIDATES_SKILL", p, ctx.documentDate,
    )) {
      track(skillId);
      builder.relate(id, skillId, "DEMONSTRATES_SKILL", p);
    }

    if (cert.credentialUrl) {
      const linkId = track(
        builder.upsert({
          type: "link",
          subtype: "credential",
          name: cert.credentialUrl,
          attributes: { url: cert.credentialUrl },
          provenance: p,
          documentDate: ctx.documentDate,
        }),
      );
      builder.relate(id, linkId, "HAS_LINK", p);
    }
  }

  // ─── Achievements ──────────────────────────────────────────────────────────
  for (const ach of extraction.achievements) {
    const p = prov(ach.confidence, ach.evidence, "achievements");
    const id = track(
      builder.upsert({
        type: "achievement",
        name: ach.name,
        attributes: attrs({
          description: ach.description,
          awardedBy: ach.awardedBy,
          dates: toDateRange(ach.date),
        }),
        provenance: p,
        documentDate: ctx.documentDate,
      }),
    );
    if (!id) continue;

    if (ach.awardedBy) {
      const orgId = track(
        builder.upsert({
          type: "organization",
          name: ach.awardedBy,
          provenance: p,
          documentDate: ctx.documentDate,
        }),
      );
      builder.relate(id, orgId, "AWARDED_BY", p);
    }
  }

  // ─── Links ─────────────────────────────────────────────────────────────────
  for (const link of extraction.links) {
    track(
      builder.upsert({
        type: "link",
        subtype: link.kind as EntitySubtype,
        name: link.url,
        attributes: attrs({ url: link.url, description: link.label }),
        // Links have no evidence field of their own — they are literal strings
        // lifted from the text, so the document itself is the quote.
        provenance: prov(80, link.url),
        documentDate: ctx.documentDate,
      }),
    );
  }

  const conflicts = builder.detectedConflicts.slice(conflictsBefore).map((c) => ({
    entityId: c.entityId,
    attribute: c.conflict.attribute,
    resolvedTo: c.conflict.resolvedTo,
    reason: c.conflict.reason,
  }));

  return { entityIds: [...touched], conflicts };
}
