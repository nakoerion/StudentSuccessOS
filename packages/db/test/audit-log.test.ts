/**
 * S1.1 — the audit trail (docs/adr/0002-audit-log-append-only.md).
 *
 *  - recordAudit writes actor, action, entity, before/after, ip, request id and tenant_id in
 *    the caller's transaction (rolls back with it);
 *  - decideActionCard writes exactly one event AND exactly one audit row per decision;
 *  - audit_log is append-only: UPDATE/DELETE/TRUNCATE fail for ssos_app (no grant) and for
 *    ssos_owner (trigger); a row leaves only with its tenant (cascade).
 *
 * Every write runs in a transaction that is rolled back, so the database stays as seeded.
 */
import { randomUUID } from "node:crypto";

import { Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { decideActionCard } from "../src/action-cards";
import { auditIp, auditRequestId, recordAudit } from "../src/audit";
import { withTenant } from "../src/with-tenant";
import { appClient, ownerClient, Rollback, TENANT_A } from "./helpers";

type Tx = Prisma.TransactionClient;

let owner: PrismaClient;
let app: PrismaClient;
beforeAll(() => {
  owner = ownerClient();
  app = appClient();
});
afterAll(async () => {
  await owner.$disconnect();
  await app.$disconnect();
});

async function rolledBack<T>(client: "owner" | "app", fn: (tx: Tx) => Promise<T>): Promise<T> {
  let out: T | undefined;
  const body = async (tx: Tx) => {
    out = await fn(tx);
    throw new Rollback();
  };
  const p = client === "owner" ? owner.$transaction(body, { timeout: 60_000 }) : withTenant(TENANT_A, body, { client: app, timeoutMs: 60_000 });
  await p.catch((e: unknown) => {
    if (!(e instanceof Rollback)) throw e;
  });
  return out as T;
}

/** Any audit row of tenant A (the seed writes one per tenant). */
async function someAuditRow(): Promise<string> {
  const row = await owner.auditLog.findFirstOrThrow({ where: { tenantId: TENANT_A }, select: { id: true } });
  return row.id;
}

describe("audit: recordAudit", () => {
  it("writes every field in the caller's transaction (app role, RLS); a bad ip header becomes null", async () => {
    const actorUserId = randomUUID();
    const r = await rolledBack("app", async (tx) => {
      const actor = await tx.person.findFirstOrThrow({ select: { id: true } });
      const good = await recordAudit(tx, {
        tenantId: TENANT_A,
        actorPersonId: actor.id,
        actorUserId,
        action: "probe.changed",
        entityType: "probe",
        entityId: actor.id,
        before: { status: "a" },
        after: { status: "b" },
        request: { ip: "203.0.113.7", requestId: "req-123" },
      });
      const bad = await recordAudit(tx, {
        tenantId: TENANT_A,
        action: "probe.created",
        entityType: "probe",
        before: null,
        after: { n: 1 },
        request: { ip: "not-an-ip; DROP TABLE", requestId: "bad id with spaces" },
      });
      return { actor: actor.id, rows: await tx.auditLog.findMany({ where: { id: { in: [good, bad] } }, orderBy: { action: "asc" } }) };
    });
    const [changed, created] = r.rows;
    expect(changed).toMatchObject({
      tenantId: TENANT_A,
      actorPersonId: r.actor,
      actorUserId,
      action: "probe.changed",
      entityType: "probe",
      entityId: r.actor,
      before: { status: "a" },
      after: { status: "b" },
      ip: "203.0.113.7",
      requestId: "req-123",
    });
    expect(created).toMatchObject({ before: null, after: { n: 1 }, ip: null, requestId: null, actorPersonId: null });
    // Rolled back with the transaction.
    expect(await owner.auditLog.count({ where: { action: { startsWith: "probe." } } })).toBe(0);
  });

  it("normalises request fields", () => {
    expect(auditIp(" 2001:db8::1 ")).toBe("2001:db8::1");
    expect(auditIp("10.0.0.1, 10.0.0.2")).toBeNull();
    expect(auditIp(undefined)).toBeNull();
    expect(auditRequestId("x".repeat(300))).toHaveLength(128);
    expect(auditRequestId("")).toBeNull();
  });

  it("cannot write another tenant's audit row (app role, RLS)", async () => {
    const other = (await owner.tenant.findFirstOrThrow({ where: { id: { not: TENANT_A } }, select: { id: true } })).id;
    await expect(
      rolledBack("app", (tx) => recordAudit(tx, { tenantId: other, action: "probe.x", entityType: "probe", before: null, after: null })),
    ).rejects.toThrow(/row-level security/);
  });
});

describe("audit: decideActionCard writes one event and one audit row", () => {
  it("approve and dismiss: one event each, one audit row each, same transaction, with before/after and request", async () => {
    const r = await rolledBack("app", async (tx) => {
      const advisor = (await tx.roleAssignment.findFirstOrThrow({ where: { status: "active", role: { key: "advisor" } }, select: { personId: true }, orderBy: { personId: "asc" } })).personId;
      const students = await tx.person.findMany({ where: { externalRef: { in: ["S-005", "S-006"] } }, orderBy: { externalRef: "asc" } });
      const mk = (student: string) =>
        tx.actionCard.create({
          data: { tenantId: TENANT_A, type: "track_transition", subjectPersonId: student, confidence: "0.7", proposedPayload: { track: "support", currentTrackAssignmentId: null, reviewAfterDays: 42 }, assigneeRole: "advisor" },
        });
      const [c1, c2] = [await mk(students[0]!.id), await mk(students[1]!.id)];
      const request = { ip: "198.51.100.20", requestId: "req-card" };
      const now = new Date("2026-11-09T08:30:00Z");
      await decideActionCard(tx, { tenantId: TENANT_A, actionCardId: c1.id, decision: "approve", deciderPersonId: advisor, actorUserId: null, note: "ok", request, now });
      await decideActionCard(tx, { tenantId: TENANT_A, actionCardId: c2.id, decision: "dismiss", deciderPersonId: advisor, request, now });
      const ids = [c1.id, c2.id];
      return {
        advisor,
        c1: c1.id,
        events: await tx.event.findMany({ where: { entityType: "action_card", entityId: { in: ids } }, orderBy: { type: "asc" } }),
        audits: await tx.auditLog.findMany({ where: { entityType: "action_card", entityId: { in: ids } }, orderBy: { action: "asc" } }),
      };
    });
    expect(r.events.map((e) => e.type)).toEqual(["action_card.approved", "action_card.dismissed"]);
    expect(r.audits.map((a) => a.action)).toEqual(["action_card.approved", "action_card.dismissed"]);
    const approved = r.audits[0]!;
    expect(approved).toMatchObject({ tenantId: TENANT_A, actorPersonId: r.advisor, entityId: r.c1, ip: "198.51.100.20", requestId: "req-card" });
    expect(approved.before).toMatchObject({ status: "proposed", track: null, proposedTrack: "support" });
    expect(approved.after).toMatchObject({ status: "approved", track: "support", effectiveDate: "2026-11-09", note: "ok" });
    expect(r.audits[1]!.after).toMatchObject({ status: "dismissed" });
  });

  it("a decision that fails writes neither an event nor an audit row", async () => {
    const r = await rolledBack("app", async (tx) => {
      const teacher = (await tx.roleAssignment.findFirstOrThrow({ where: { status: "active", role: { key: "teacher" } }, select: { personId: true } })).personId;
      const student = (await tx.person.findFirstOrThrow({ where: { externalRef: "S-007" } })).id;
      const card = await tx.actionCard.create({
        data: { tenantId: TENANT_A, type: "track_transition", subjectPersonId: student, confidence: "0.7", proposedPayload: { track: "support", currentTrackAssignmentId: null, reviewAfterDays: 42 }, assigneeRole: "advisor" },
      });
      // A teacher may not decide an advisor's card: refused, and nothing is written.
      const err = await decideActionCard(tx, { tenantId: TENANT_A, actionCardId: card.id, decision: "approve", deciderPersonId: teacher }).catch((e: unknown) => e);
      return {
        err,
        events: await tx.event.count({ where: { entityId: card.id } }),
        audits: await tx.auditLog.count({ where: { entityId: card.id } }),
      };
    });
    expect(r.err).toBeInstanceOf(Error);
    expect(r).toMatchObject({ events: 0, audits: 0 });
  });
});

describe("audit: audit_log is append-only", () => {
  it("ssos_app: INSERT works; UPDATE and DELETE are not granted", async () => {
    const id = await someAuditRow();
    for (const sql of [`UPDATE "audit_log" SET action = 'tampered' WHERE id = '${id}'`, `DELETE FROM "audit_log" WHERE id = '${id}'`, `TRUNCATE "audit_log"`]) {
      await expect(withTenant(TENANT_A, (tx) => tx.$executeRawUnsafe(sql), { client: app })).rejects.toThrow(/permission denied/);
    }
    await expect(withTenant(TENANT_A, (tx) => tx.auditLog.updateMany({ data: { action: "tampered" } }), { client: app })).rejects.toThrow(/permission denied/);
    await expect(withTenant(TENANT_A, (tx) => tx.auditLog.deleteMany({}), { client: app })).rejects.toThrow(/permission denied/);
    expect(await owner.auditLog.count({ where: { action: "tampered" } })).toBe(0);
    expect(await owner.auditLog.count({ where: { id } })).toBe(1);
  });

  it("ssos_owner (bypasses RLS, owns the table): UPDATE, DELETE and TRUNCATE raise", async () => {
    const id = await someAuditRow();
    const before = await owner.auditLog.findUniqueOrThrow({ where: { id } });
    await expect(owner.auditLog.update({ where: { id }, data: { action: "tampered" } })).rejects.toThrow(/append-only: UPDATE/);
    await expect(owner.auditLog.delete({ where: { id } })).rejects.toThrow(/append-only: DELETE/);
    await expect(owner.$executeRawUnsafe(`UPDATE "audit_log" SET after = '{}'::jsonb`)).rejects.toThrow(/append-only: UPDATE/);
    await expect(owner.$executeRawUnsafe(`DELETE FROM "audit_log" WHERE tenant_id = '${TENANT_A}'`)).rejects.toThrow(/append-only: DELETE/);
    await expect(owner.$executeRawUnsafe(`TRUNCATE "audit_log" CASCADE`)).rejects.toThrow(/append-only: TRUNCATE/);
    expect(await owner.auditLog.findUniqueOrThrow({ where: { id } })).toEqual(before);
  });

  it("a row leaves only with its tenant: deleting the tenant cascades past the trigger", async () => {
    const r = await rolledBack("owner", async (tx) => {
      const pack = await tx.tenant.findUniqueOrThrow({ where: { id: TENANT_A }, select: { countryPackId: true } });
      const t = await tx.tenant.create({
        data: { slug: `audit-probe-${randomUUID().slice(0, 8)}`, name: "Audit probe", countryPackId: pack.countryPackId, defaultLocale: "en", timezone: "UTC", joinCode: `AUD-${randomUUID().slice(0, 8)}` },
      });
      await recordAudit(tx, { tenantId: t.id, action: "probe.created", entityType: "probe", before: null, after: { ok: true } });
      const direct = await tx.$executeRawUnsafe(`SAVEPOINT s1`).then(() =>
        tx.$executeRawUnsafe(`DELETE FROM "audit_log" WHERE tenant_id = '${t.id}'`).then(
          () => "deleted",
          (e: unknown) => String(e),
        ),
      );
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT s1`);
      await tx.tenant.delete({ where: { id: t.id } });
      return { direct, left: await tx.auditLog.count({ where: { tenantId: t.id } }) };
    });
    expect(r.direct).toMatch(/append-only: DELETE/);
    expect(r.left).toBe(0);
  });
});
