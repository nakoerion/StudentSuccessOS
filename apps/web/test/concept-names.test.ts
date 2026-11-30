/**
 * Concept names on the mastery screen follow the viewer's locale: an Albanian or Arabic
 * screen must never show the English concept name, and a missing translation falls back to
 * English rather than a blank. Reads the seeded demo schools through withTenant (RLS).
 */
import { conceptName } from "@ssos/country-packs";
import { createAdminClient, withTenant } from "@ssos/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadConceptNames } from "../lib/ai/mastery";

const owner = createAdminClient();
const SLUGS = ["liceu-demo-tirane", "demo-school-abu-dhabi"] as const;
let tenants: { id: string; slug: string; codes: string[]; english: Record<string, string> }[] = [];

beforeAll(async () => {
  tenants = await Promise.all(
    SLUGS.map(async (slug) => {
      const t = await owner.tenant.findUniqueOrThrow({ where: { slug }, select: { id: true, countryPackId: true } });
      const concepts = await owner.concept.findMany({ where: { countryPackId: t.countryPackId }, select: { code: true, name: true } });
      return { id: t.id, slug, codes: concepts.map((c) => c.code), english: Object.fromEntries(concepts.map((c) => [c.code, c.name])) };
    }),
  );
});
afterAll(() => owner.$disconnect());

describe("mastery concept names follow the locale", () => {
  it.each(["sq", "ar"] as const)("no concept renders in English when the locale is %s", async (locale) => {
    for (const t of tenants) {
      expect(t.codes.length, `${t.slug} has seeded concepts`).toBeGreaterThan(0);
      const names = await withTenant(t.id, (tx) => loadConceptNames(tx, t.id, t.codes, locale));
      for (const code of t.codes) {
        expect(names[code], `${t.slug} ${code} in ${locale}`).toBeTruthy();
        expect(names[code], `${t.slug} ${code} renders English in ${locale}`).not.toBe(t.english[code]);
        expect(names[code]).not.toBe(code);
      }
    }
  });

  it("English screens get the English name", async () => {
    const t = tenants[0]!;
    const names = await withTenant(t.id, (tx) => loadConceptNames(tx, t.id, t.codes, "en"));
    expect(names).toEqual(t.english);
  });

  it("a missing translation falls back to English, an unknown code to the code — never a blank", async () => {
    const t = tenants[0]!;
    expect(conceptName({ en: "Kinematics" }, "ar", "X")).toBe("Kinematics");
    expect(conceptName({}, "ar", "Kinematics")).toBe("Kinematics");
    const names = await withTenant(t.id, (tx) => loadConceptNames(tx, t.id, ["NO.SUCH.CONCEPT"], "sq"));
    expect(names).toEqual({ "NO.SUCH.CONCEPT": "NO.SUCH.CONCEPT" });
  });
});
