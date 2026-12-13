/**
 * S1.2 — consent at first login (docs/adr/0003-consent-at-first-login.md), on the app role
 * (ssos_app, RLS) inside withTenant. Every case rolls back, its audit rows included.
 * All people here are synthetic, created inside the rolled-back transaction.
 */
import { randomUUID } from "node:crypto";

import type { Prisma, PrismaClient } from "@prisma/client";
import { getCountryPack } from "@ssos/country-packs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConsentError, consentState, consentThreshold, requireConsent, setConsent } from "../src/consent";
import { withTenant } from "../src/with-tenant";
import { appClient, Rollback, TENANT_A, TENANT_B } from "./helpers";

type Tx = Prisma.TransactionClient;
const NOW = new Date("2026-12-13T12:00:00Z");

let app: PrismaClient;
beforeAll(() => {
  app = appClient();
});
afterAll(async () => {
  await app.$disconnect();
});

async function rolledBack(tenantId: string, fn: (tx: Tx) => Promise<void>): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await fn(tx);
    throw new Rollback();
  }, { client: app, timeoutMs: 120_000 }).catch((e: unknown) => {
    if (!(e instanceof Rollback)) throw e;
  });
}

/** A synthetic child born `years` before NOW (birthday today) and one guardian linked to them. */
async function family(tx: Tx, tenantId: string, years: number) {
  const mk = (given: string, dob: Date | null) =>
    tx.person.create({ data: { tenantId, givenName: given, familyName: "Testfamily", displayName: `${given} Testfamily`, dateOfBirth: dob }, select: { id: true } });
  const child = await mk("Child", new Date(Date.UTC(NOW.getUTCFullYear() - years, NOW.getUTCMonth(), NOW.getUTCDate())));
  const guardian = await mk("Guardian", null);
  await tx.guardianship.create({ data: { tenantId, guardianPersonId: guardian.id, studentPersonId: child.id, relationship: "guardian", isPrimary: true } });
  return { child: child.id, guardian: guardian.id };
}

const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof ConsentError ? e.code : String(e)));

describe.each([
  ["AL", TENANT_A],
  ["AE", TENANT_B],
] as const)("consent threshold from the %s pack", (country, tenantId) => {
  const rule = getCountryPack(country).consentAges.dataProcessing;

  it("reads minAge and its needsConfirmation flag from the pack", async () => {
    await rolledBack(tenantId, async (tx) => {
      const t = await consentThreshold(tx, tenantId);
      expect(t.minAge).toBe(rule.minAge);
      expect(t.minAge).toBe(16); // owner decision: guardian consent below 16 in both packs
      expect(t.needsConfirmation).toEqual(rule.needsConfirmation);
      expect(t.needsConfirmation).not.toBeNull();
    });
  });

  it("one year below: the child cannot grant, the guardian can (guardian_consent)", async () => {
    await rolledBack(tenantId, async (tx) => {
      const f = await family(tx, tenantId, rule.minAge - 1);
      const base = { tenantId, subjectPersonId: f.child, purpose: "ai_tutoring", grant: true, now: NOW };
      expect(await code(setConsent(tx, { ...base, actorPersonId: f.child }))).toBe("below_threshold");
      expect((await consentState(tx, tenantId, f.child)).ai_tutoring.granted).toBe(false);
      const r = await setConsent(tx, { ...base, actorPersonId: f.guardian });
      expect(r).toEqual({ granted: true, changed: true, legalBasis: "guardian_consent" });
      expect(await code(setConsent(tx, { ...base, actorPersonId: randomUUID() }))).toBe("not_guardian");
    });
  });

  it("on the birthday: the child decides (consent), the guardian no longer can", async () => {
    await rolledBack(tenantId, async (tx) => {
      const f = await family(tx, tenantId, rule.minAge);
      const base = { tenantId, subjectPersonId: f.child, purpose: "platform", grant: true, now: NOW };
      expect(await code(setConsent(tx, { ...base, actorPersonId: f.guardian }))).toBe("subject_decides");
      expect(await setConsent(tx, { ...base, actorPersonId: f.child })).toEqual({ granted: true, changed: true, legalBasis: "consent" });
    });
  });
});

describe("withdrawal", () => {
  it("each real change writes one event and one audit row; repeats write nothing; a re-grant is a new row", async () => {
    await rolledBack(TENANT_A, async (tx) => {
      const f = await family(tx, TENANT_A, 14);
      const requestId = `test-${randomUUID()}`;
      const set = (grant: boolean) =>
        setConsent(tx, { tenantId: TENANT_A, subjectPersonId: f.child, purpose: "messaging", grant, actorPersonId: f.guardian, request: { ip: "203.0.113.9", requestId }, now: NOW });
      const counts = async () => ({
        events: await tx.event.count({ where: { tenantId: TENANT_A, subjectPersonId: f.child, entityType: "consent" } }),
        audits: await tx.auditLog.count({ where: { tenantId: TENANT_A, requestId } }),
        rows: await tx.consent.count({ where: { tenantId: TENANT_A, subjectPersonId: f.child, purpose: "messaging" } }),
      });

      expect((await set(true)).changed).toBe(true);
      expect((await set(true)).changed).toBe(false); // repeat grant
      expect(await counts()).toEqual({ events: 1, audits: 1, rows: 1 });

      expect((await set(false)).changed).toBe(true);
      expect((await consentState(tx, TENANT_A, f.child)).messaging.granted).toBe(false);
      expect((await set(false)).changed).toBe(false); // repeat withdrawal
      expect(await counts()).toEqual({ events: 2, audits: 2, rows: 1 });

      const audit = await tx.auditLog.findFirstOrThrow({ where: { tenantId: TENANT_A, requestId, action: "consent.withdrawn" } });
      expect(audit).toMatchObject({ actorPersonId: f.guardian, source: "user", ip: "203.0.113.9" });
      expect(audit.before).toMatchObject({ purpose: "messaging", granted: true, legalBasis: "guardian_consent" });
      expect(audit.after).toMatchObject({ granted: false, legalBasis: "guardian_consent", threshold: { minAge: 16, needsConfirmation: true } });

      expect((await set(true)).changed).toBe(true); // re-grant after withdrawal
      expect(await counts()).toEqual({ events: 3, audits: 3, rows: 2 });
      expect(await tx.consent.count({ where: { tenantId: TENANT_A, subjectPersonId: f.child, purpose: "messaging", revokedAt: null } })).toBe(1);
    });
  });
});

describe("requireConsent guard", () => {
  it("refuses AI and messaging work until platform and the work's purpose are granted, and again after withdrawal", async () => {
    await rolledBack(TENANT_B, async (tx) => {
      const f = await family(tx, TENANT_B, 17);
      const guard = (work: "ai_tutoring" | "ai_analysis" | "messaging") => code(requireConsent(tx, { tenantId: TENANT_B, subjectPersonId: f.child, work }));
      const set = (purpose: string, grant: boolean) => setConsent(tx, { tenantId: TENANT_B, subjectPersonId: f.child, purpose, grant, actorPersonId: f.child, now: NOW });

      expect(await guard("ai_tutoring")).toBe("consent_required");
      await set("ai_tutoring", true);
      expect(await guard("ai_tutoring")).toBe("consent_required"); // platform still off
      await set("platform", true);
      expect(await guard("ai_tutoring")).toBe("ok");
      expect(await guard("messaging")).toBe("consent_required");
      expect(await guard("ai_analysis")).toBe("consent_required");
      await set("ai_tutoring", false);
      expect(await guard("ai_tutoring")).toBe("consent_required");
      // Another tenant's grants are invisible under RLS.
      expect(await code(requireConsent(tx, { tenantId: TENANT_A, subjectPersonId: f.child, work: "ai_tutoring" }))).toBe("consent_required");
    });
  });
});
