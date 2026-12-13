/**
 * S1.1 — every user-facing change leaves an audit row (docs/adr/0002-audit-log-append-only.md).
 *
 * Part 1 ENUMERATES the mutation entry points straight from the source tree — every exported
 * function of a "use server" file, every exported write method of a route handler, every
 * pg-boss worker — and fails when one is in none of the three lists below. A new mutation
 * therefore cannot appear without someone deciding, in this file, how it is audited.
 *
 *   AUDITED          writes its audit row through recordAudit, in the mutation's transaction;
 *   NOT_YET_AUDITED  a tenant writer still to be routed (next PR) — this list must shrink to empty;
 *   NO_TENANT_WRITE  writes no tenant row at all (cookies, sign-in/out, a call to sso-ai).
 *
 * Part 2 proves the AUDITED user-facing paths behaviourally against the database: one audit row
 * per change, with before/after, actor, ip and request id, beside exactly one event where the
 * mutation has one. (decideActionCard is proven in packages/db/test/audit-log.test.ts.)
 */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { createAdminClient, prisma, withTenant } from "@ssos/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { auditRequestFrom } from "../lib/audit-request";
import { acceptInvitationCode, claimRoleWithJoinCode } from "../lib/join";
import { decideClaim } from "../lib/join-claims";

// ─── Part 1: the enumeration ─────────────────────────────────────────────────

const WEB = fileURLToPath(new URL("..", import.meta.url));
const JOBS_REGISTER = fileURLToPath(new URL("../../../packages/jobs/src/register.ts", import.meta.url));

const AUDITED: Record<string, string> = {
  "action:app/t/[tenantSlug]/success-actions.ts#decideCardAction": "decideActionCard -> recordAudit (action_card.approved|edited|dismissed)",
  "action:app/t/[tenantSlug]/people/claims/actions.ts#decideClaimAction": "decideClaim -> recordAudit (join_claim.approved|rejected)",
  "action:app/join/actions.ts#submitCodeAction": "acceptInvitationCode -> recordAudit (invitation.accepted)",
  "action:app/join/actions.ts#claimRoleAction": "claimRoleWithJoinCode -> recordAudit (join_claim.submitted)",
  "action:app/t/[tenantSlug]/assignments/new/actions.ts#createAssignmentAction": "createAssignment -> recordAudit (assignment.created)",
  "action:app/t/[tenantSlug]/consent/actions.ts#setConsentAction": "setConsent -> recordAudit (consent.granted|withdrawn); proven in packages/db/test/consent.test.ts",

  // pg-boss jobs: each handler routes every write it makes through the service function that
  // audits it, as source "job" — no actor person, and the row itself says the engine changed it.
  "job:studentQueueFor(DOMAIN_EVENTS)": "onStudentEvent: risk_score is derived (not audited); action_card.proposed/.expired, alert.opened/.resolved, goal_progress.recorded, goal.achieved/.missed",
  "job:QUEUES.recomputeTenant": "recomputeTenant: action_card.expired, action_card.proposed, alert.opened/.resolved, goal_progress.recorded, goal.achieved/.missed",
  "job:QUEUES.escalateAlerts": "escalateAlerts -> escalateDueAlerts: alert.escalated / alert.sla_expired",
  "job:QUEUES.goalNudges": "goalNudges -> sendWeeklyGoalNudges: nudge.sent",
};

/**
 * Tenant writers not yet routed through recordAudit. Part 2 emptied this list: every entry
 * point is either in AUDITED or in NO_TENANT_WRITE, and a new one fails the test below.
 */
const NOT_YET_AUDITED: Record<string, string> = {};

/** Entry points that write no tenant row. */
const NO_TENANT_WRITE: Record<string, string> = {
  "action:app/actions.ts#setLocaleAction": "cookie only",
  "action:app/actions.ts#setThemeAction": "cookie only",
  "action:app/actions.ts#signOutAction": "ends the auth session; no database row",
  "action:app/sign-in/actions.ts#signInAction": "auth; may stamp the global user_account (no tenant)",
  "action:app/t/[tenantSlug]/tutor/actions.ts#sendTutorTurn": "calls sso-ai, which writes its own schema",
  "route:app/api/auth/[...auth]/route.ts#GET": "auth session; may provision the global user_account (no tenant)",
  "route:app/api/auth/[...auth]/route.ts#POST": "auth callback / sign-out; no tenant row",
  // Jobs that write no tenant data of their own: the relay cursor is infrastructure (every event
  // it publishes was audited where it was written) and the nightly run only enqueues one
  // recompute-tenant job per school and pushes seat counts to sso-ai.
  "job:QUEUES.relay": "relayDomainEvents: reads event rows and moves ssos_jobs.relay_cursor (not business data)",
  "job:QUEUES.nightly": "nightly: enqueues recomputeTenant jobs and pushes seat counts; the recompute it schedules is audited",
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" || name.startsWith(".") ? [] : walk(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

function exportedFunctions(src: string): string[] {
  const names = new Set<string>();
  for (const m of src.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)) names.add(m[1]!);
  for (const m of src.matchAll(/export\s+const\s+(\w+)\s*=/g)) names.add(m[1]!);
  for (const m of src.matchAll(/export\s+const\s*\{([^}]+)\}\s*=/g)) for (const n of m[1]!.split(",")) names.add(n.trim().split(/\s*:\s*/).pop()!);
  return [...names];
}

function entryPoints(): string[] {
  const out: string[] = [];
  for (const file of walk(join(WEB, "app"))) {
    const rel = relative(WEB, file).split("\\").join("/");
    const src = readFileSync(file, "utf8");
    if (/^\s*["']use server["']/.test(src)) for (const fn of exportedFunctions(src)) out.push(`action:${rel}#${fn}`);
    if (/\/route\.tsx?$/.test(rel)) {
      for (const fn of exportedFunctions(src)) if (/^(GET|POST|PUT|PATCH|DELETE)$/.test(fn)) out.push(`route:${rel}#${fn}`);
    }
  }
  const jobs = readFileSync(JOBS_REGISTER, "utf8");
  for (const m of jobs.matchAll(/boss\.work\(\s*([^,]+?)\s*,/g)) {
    // The per-topic worker registers one queue per domain event through studentQueueFor.
    out.push(`job:${m[1] === "queue" ? "studentQueueFor(DOMAIN_EVENTS)" : m[1]}`);
  }
  return out.sort();
}

function functionBody(src: string, name: string): string {
  const start = src.search(new RegExp(`export\\s+async\\s+function\\s+${name}\\b`));
  if (start < 0) return "";
  const next = src.slice(start + 1).search(/\nexport\s/);
  return next < 0 ? src.slice(start) : src.slice(start, start + 1 + next);
}

describe("audit coverage: every mutation entry point is accounted for", () => {
  const found = entryPoints();

  it("finds the known entry points (the scanner works)", () => {
    expect(found.length).toBeGreaterThanOrEqual(Object.keys(AUDITED).length + 5);
    for (const key of Object.keys(AUDITED)) expect(found, key).toContain(key);
  });

  it("no entry point is unclassified, and no list names one that no longer exists", () => {
    const lists = { ...AUDITED, ...NOT_YET_AUDITED, ...NO_TENANT_WRITE };
    const unclassified = found.filter((k) => !(k in lists));
    expect(unclassified, "new mutation entry point: route it through recordAudit and add it to AUDITED").toEqual([]);
    const stale = Object.keys(lists).filter((k) => !found.includes(k));
    expect(stale, "listed entry point no longer exists: remove it").toEqual([]);
    const both = Object.keys(AUDITED).filter((k) => k in NOT_YET_AUDITED || k in NO_TENANT_WRITE);
    expect(both).toEqual([]);
  });

  it("every AUDITED server action passes this request's address and id to its service", () => {
    for (const key of Object.keys(AUDITED).filter((k) => k.startsWith("action:"))) {
      const [, path, fn] = /^action:(.+)#(\w+)$/.exec(key)!;
      const body = functionBody(readFileSync(join(WEB, path!), "utf8"), fn!);
      expect(body, key).toMatch(/auditRequest\(\)/);
    }
  });

  it("nothing is left waiting to be audited: the not-yet-audited list is empty", () => {
    expect(Object.keys(NOT_YET_AUDITED)).toEqual([]);
  });
});

describe("audit coverage: request context", () => {
  it("takes the first x-forwarded-for hop and the incoming request id; mints one otherwise", () => {
    const h = new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1", "x-request-id": "abc-1" });
    expect(auditRequestFrom(h)).toEqual({ ip: "203.0.113.9", requestId: "abc-1" });
    const bare = auditRequestFrom(new Headers({ "x-real-ip": "198.51.100.1" }));
    expect(bare.ip).toBe("198.51.100.1");
    expect(bare.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

// ─── Part 2: the audited user-facing paths, against the database ────────────

const owner = createAdminClient();
let joiner: { userId: string; name: string; email: string };
let tirane: { id: string; adminPersonId: string; adminUserId: string };

async function cleanup() {
  await owner.invitation.updateMany({ where: { code: { in: ["INV-TIR-001", "INV-AUH-001"] } }, data: { acceptedAt: null, personId: null } });
  const people = await owner.person.findMany({ where: { userAccountId: joiner.userId }, select: { id: true } });
  await owner.event.deleteMany({ where: { subjectPersonId: { in: people.map((p) => p.id) } } });
  // Audit rows stay: they are append-only (the next db:seed rebuilds the demo tenants).
  await owner.person.deleteMany({ where: { userAccountId: joiner.userId } });
}

const auditsFor = (requestId: string) => owner.auditLog.findMany({ where: { requestId }, orderBy: { createdAt: "asc" } });

beforeAll(async () => {
  const account = await owner.userAccount.findUniqueOrThrow({ where: { email: "join@demo.ssos.test" } });
  joiner = { userId: account.id, name: "Audit Claimant", email: account.email };
  const t = await owner.tenant.findUniqueOrThrow({ where: { slug: "liceu-demo-tirane" } });
  const admin = await owner.person.findFirstOrThrow({ where: { tenantId: t.id, userAccount: { email: "admin.tirane@demo.ssos.test" } } });
  tirane = { id: t.id, adminPersonId: admin.id, adminUserId: admin.userAccountId! };
  await cleanup();
});
afterEach(cleanup);
afterAll(async () => {
  await owner.$disconnect();
  await prisma.$disconnect();
});

describe("audit coverage: the four user-facing writers write one audit row per change", () => {
  it("claimRoleAction path: a join-code claim writes join_claim.submitted; a repeat that changes nothing writes none", async () => {
    const requestId = `test-${randomUUID()}`;
    const request = { ip: "203.0.113.50", requestId };
    await expect(claimRoleWithJoinCode(joiner, "TIR-4821", "student", undefined, request)).resolves.toMatchObject({ ok: true });
    await expect(claimRoleWithJoinCode(joiner, "TIR-4821", "student", undefined, request)).resolves.toMatchObject({ ok: true });
    const rows = await auditsFor(requestId);
    expect(rows).toHaveLength(1);
    const ra = await owner.roleAssignment.findFirstOrThrow({ where: { tenantId: tirane.id, person: { userAccountId: joiner.userId } } });
    expect(rows[0]).toMatchObject({
      tenantId: tirane.id,
      action: "join_claim.submitted",
      entityType: "role_assignment",
      entityId: ra.id,
      actorUserId: joiner.userId,
      actorPersonId: ra.personId,
      ip: "203.0.113.50",
    });
    expect(rows[0]!.before).toMatchObject({ roleAssignmentStatus: null, personId: null });
    expect(rows[0]!.after).toMatchObject({ roleAssignmentStatus: "pending", role: "student", displayName: "Audit Claimant" });
  });

  it("decideClaimAction path: approval writes exactly one event and exactly one audit row, same transaction", async () => {
    await claimRoleWithJoinCode(joiner, "TIR-4821", "student");
    const claim = await owner.roleAssignment.findFirstOrThrow({ where: { tenantId: tirane.id, person: { userAccountId: joiner.userId }, status: "pending" } });
    const requestId = `test-${randomUUID()}`;
    await withTenant(
      tirane.id,
      (tx) =>
        decideClaim(tx, {
          tenantId: tirane.id,
          claimId: claim.id,
          decision: "approve",
          deciderPersonId: tirane.adminPersonId,
          actorUserId: tirane.adminUserId,
          request: { ip: "2001:db8::7", requestId },
        }),
      { userId: tirane.adminUserId },
    );
    const events = await owner.event.findMany({ where: { entityType: "role_assignment", entityId: claim.id } });
    expect(events.map((e) => e.type)).toEqual(["join_claim.approved"]);
    const rows = await auditsFor(requestId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "join_claim.approved", entityId: claim.id, actorPersonId: tirane.adminPersonId, actorUserId: tirane.adminUserId, ip: "2001:db8::7" });
    expect(rows[0]!.before).toMatchObject({ status: "pending" });
    expect(rows[0]!.after).toMatchObject({ status: "active", role: "student" });
    // A repeat approval changes nothing and writes nothing.
    await withTenant(
      tirane.id,
      (tx) => decideClaim(tx, { tenantId: tirane.id, claimId: claim.id, decision: "approve", deciderPersonId: tirane.adminPersonId, actorUserId: tirane.adminUserId, request: { requestId } }),
      { userId: tirane.adminUserId },
    );
    expect(await auditsFor(requestId)).toHaveLength(1);
  });

  it("submitCodeAction path: accepting an invitation writes invitation.accepted with before/after", async () => {
    const invitation = await owner.invitation.findFirstOrThrow({ where: { code: "INV-TIR-001" } });
    const requestId = `test-${randomUUID()}`;
    await expect(acceptInvitationCode(joiner, "INV-TIR-001", undefined, { ip: "garbage", requestId })).resolves.toMatchObject({ ok: true, status: "active" });
    const rows = await auditsFor(requestId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenantId: tirane.id, action: "invitation.accepted", entityType: "invitation", entityId: invitation.id, actorUserId: joiner.userId, ip: null });
    expect(rows[0]!.before).toMatchObject({ acceptedAt: null, roleAssignmentStatus: null });
    expect(rows[0]!.after).toMatchObject({ roleAssignmentStatus: "active" });
    expect((rows[0]!.after as { acceptedAt: string }).acceptedAt).toMatch(/^\d{4}-/);
  });
});
