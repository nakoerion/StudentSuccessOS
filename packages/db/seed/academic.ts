/**
 * Minimal academic-record seed (slice 1 of the academic record: schema only).
 * Just enough rows to prove the new tables and their RLS work:
 *   - global: a few demo `concept` / `concept_edge` rows per country pack
 * Per-tenant academic years, terms, subjects, courses, sections, enrollments,
 * teacher assignments and assessment categories come from the setup wizard
 * (src/setup-wizard.ts), which seed/index.ts runs for every demo tenant.
 *
 * Everything country-specific is read from @ssos/country-packs data — no code
 * branches on the country.
 */
import type { Prisma } from "@prisma/client";
import type { CountryPack } from "@ssos/country-packs";

import { seedId } from "./deterministic";

type Tx = Prisma.TransactionClient;

/**
 * Concepts come from the country pack (`pack.concepts`, with sq/en/ar names); the demo
 * edges below link the pack's demo concept keys. `code` is prefixed with the pack code
 * at seed time.
 */
export const DEMO_CONCEPT_EDGES = [
  { source: "MATH.ALG.LIN", target: "MATH.ALG.QUAD", edgeType: "prerequisite" },
  { source: "MATH.ALG.LIN", target: "MATH.FUN.BASICS", edgeType: "prerequisite" },
  { source: "MATH.FUN.BASICS", target: "PHYS.MECH.KIN", edgeType: "related" },
] as const;

export async function seedConcepts(tx: Tx, countryPackId: string, pack: CountryPack): Promise<void> {
  const packCode = pack.code;
  const ids: Record<string, string> = {};
  for (const c of pack.concepts ?? []) {
    const code = `${packCode}.${c.key}`;
    const values = {
      name: c.names.en,
      names: c.names,
      subjectKey: c.subjectKey,
      description: "Demo curriculum code (placeholder until pack curriculum data lands).",
    };
    const row = await tx.concept.upsert({
      where: { countryPackId_code: { countryPackId, code } },
      create: { id: seedId("concept", packCode, c.key), countryPackId, code, ...values },
      update: values,
    });
    ids[c.key] = row.id;
  }
  for (const e of DEMO_CONCEPT_EDGES) {
    const sourceConceptId = ids[e.source];
    const targetConceptId = ids[e.target];
    if (!sourceConceptId || !targetConceptId) continue; // pack does not carry both ends
    await tx.conceptEdge.upsert({
      where: {
        sourceConceptId_targetConceptId_edgeType: { sourceConceptId, targetConceptId, edgeType: e.edgeType },
      },
      create: {
        id: seedId("concept_edge", packCode, e.source, e.target, e.edgeType),
        sourceConceptId,
        targetConceptId,
        edgeType: e.edgeType,
      },
      update: {},
    });
  }
}
