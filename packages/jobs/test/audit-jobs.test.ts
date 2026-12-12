/**
 * S1.1 part 2 — the pg-boss handlers leave audit rows (docs/adr/0002-audit-log-append-only.md).
 *
 * Every handler runs against the real database inside an owner transaction that is rolled
 * back, exactly as the queue would run it: source "job", no actor person, no request. For each
 * write the job makes there is ONE audit row and ONE event (invariant 5 unchanged); the derived
 * risk_score is written and NOT audited (ADR 0002, decision on derived recomputes).
 */
import { createAdminClient, createGoal, type Prisma, type PrismaClient } from "@ssos/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type DomainEvent, studentQueueFor } from "../src/events";
import { createHandlers, type JobDeps, setRelayCursor } from "../src/handlers";

type Tx = Prisma.TransactionClient;
const AS_OF = new Date("2026-12-10T12:00:00Z");
const MIN = 60_000;

let owner: PrismaClient;
let tenantA: string;
beforeAll(async () => {
  owner = createAdminClient();
  tenantA = (await owner.tenant.findFirstOrThrow({ where: { slug: "liceu-demo-tirane" } })).id;
});
afterAll(async () => {
  await owner.$disconnect();
});

class Rollback extends Error {}
async function rolledBack<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  let out: T | undefined;
  await owner
    .$transaction(
      async (tx) => {
        out = await fn(tx);
        throw new Rollback();
      },
      { timeout: 180_000, maxWait: 30_000 },
    )
    .catch((e: unknown) => {
      if (!(e instanceof Rollback)) throw e;
    });
  return out as T;
}

function deps(db: JobDeps["db"], now: Date = AS_OF): JobDeps {
  return {
    db,
    publish: async (_topic: DomainEvent) => undefined,
    send: async () => undefined,
    now: () => now,
  };
}

/** Grade-10 cohort of tenant A: the first student gets falling grades and poor attendance. */
async function cohortWithData(tx: Tx) {
  const term = await tx.term.findFirstOrThrow({ where: { tenantId: tenantA, startsOn: { lte: AS_OF }, endsOn: { gte: AS_OF } } });
  const enr = await tx.enrollment.findMany({
    where: { tenantId: tenantA, status: "active", classSection: { course: { grade: "10", academicYearId: term.academicYearId } } },
    select: { id: true, studentPersonId: true, classSection: { select: { course: { select: { gradeScale: true, assessmentCategories: { take: 1, orderBy: { name: "asc" } } } } } } },
    orderBy: [{ studentPersonId: "asc" }, { id: "asc" }],
  });
  const first = new Map<string, (typeof enr)[number]>();
  for (const e of enr) if (!first.has(e.studentPersonId)) first.set(e.studentPersonId, e);
  const rows = [...first.values()];
  const grade = (e: (typeof rows)[number], pcts: number[]) =>
    tx.gradeEntry.createMany({
      data: pcts.map((p, i) => ({
        tenantId: tenantA,
        enrollmentId: e.id,
        assessmentCategoryId: e.classSection.course.assessmentCategories[0]!.id,
        termId: term.id,
        gradeScaleId: e.classSection.course.gradeScale!.id,
        rawMark: e.classSection.course.gradeScale!.maxValue.mul(p).div(100).toDecimalPlaces(2),
        gradedAt: new Date(Date.UTC(2026, 10, 1 + i, 9)),
      })),
    });
  await grade(rows[0]!, [80, 70, 50, 40]);
  await grade(rows[1]!, [90, 90]);
  await tx.attendanceEvent.createMany({
    data: (["present", "absent", "absent", "late"] as const).map((status, i) => ({
      tenantId: tenantA,
      enrollmentId: rows[0]!.id,
      studentPersonId: rows[0]!.studentPersonId,
      date: new Date(Date.UTC(2026, 10, 16 + i)),
      status,
    })),
  });
  return rows.map((r) => r.studentPersonId);
}

const advisorPersonId = async (tx: Tx) =>
  (await tx.roleAssignment.findFirstOrThrow({ where: { tenantId: tenantA, status: "active", role: { key: "advisor" } }, select: { personId: true }, orderBy: { personId: "asc" } })).personId;

const auditsOf = (tx: Tx, entityIds: string[]) =>
  tx.auditLog.findMany({ where: { tenantId: tenantA, entityId: { in: entityIds } }, orderBy: [{ action: "asc" }, { id: "asc" }] });
const eventsOf = (tx: Tx, entityIds: string[]) => tx.event.findMany({ where: { tenantId: tenantA, entityId: { in: entityIds } }, select: { entityId: true, type: true } });

/** A job's audit row: no actor, no request — the row itself says a job made the change. */
const JOB_ROW = { source: "job", actorPersonId: null, actorUserId: null, ip: null, requestId: null } as const;

describe("audit: a student topic leaves one audit row per write, beside exactly one event", () => {
  it("card proposed, two alerts opened, one goal sample: all source job, no actor, and risk_score not audited", async () => {
    const r = await rolledBack(async (tx) => {
      const students = await cohortWithData(tx);
      await createGoal(tx, { tenantId: tenantA, studentPersonId: students[0]!, actorPersonId: await advisorPersonId(tx), title: "Lower risk", metric: "risk_score", target: 80, baseline: 90, deadline: "2027-03-01", now: AS_OF });
      const res = await createHandlers(deps(tx)).onStudentEvent("student.graded", { tenantId: tenantA, studentPersonId: students[0] });
      const cards = await tx.actionCard.findMany({ where: { tenantId: tenantA }, select: { id: true } });
      const alerts = await tx.alert.findMany({ where: { tenantId: tenantA }, select: { id: true } });
      const samples = await tx.goalProgress.findMany({ where: { tenantId: tenantA }, select: { id: true } });
      const ids = [...cards, ...alerts, ...samples].map((x) => x.id);
      return {
        res,
        student: students[0]!,
        cards: cards.map((c) => c.id),
        alerts: alerts.map((a) => a.id),
        samples: samples.map((s) => s.id),
        audits: await auditsOf(tx, ids),
        events: await eventsOf(tx, ids),
        riskScoreAudits: await tx.auditLog.count({ where: { tenantId: tenantA, entityType: "risk_score" } }),
        riskScores: await tx.riskScore.count({ where: { tenantId: tenantA } }),
        after: await tx.auditLog.count({ where: { tenantId: tenantA } }),
      };
    });
    expect(r.res).toMatchObject({ status: "scored", score: 75, proposal: { status: "proposed", track: "support" } });
    // One row per write, each naming what changed.
    expect(r.audits.map((a) => a.action)).toEqual(["action_card.proposed", "alert.opened", "alert.opened", "goal_progress.recorded"]);
    for (const row of r.audits) expect(row).toMatchObject(JOB_ROW);
    const card = r.audits.find((a) => a.action === "action_card.proposed")!;
    expect(card).toMatchObject({ entityType: "action_card", entityId: r.cards[0], before: null });
    expect(card.after).toMatchObject({ status: "proposed", cardType: "track_transition", track: "support", fromTrack: null, score: 75, band: "critical" });
    const opened = r.audits.filter((a) => a.action === "alert.opened");
    expect(opened.map((a) => (a.after as { ruleKey: string }).ruleKey).sort()).toEqual(["risk_critical", "risk_high"]);
    expect(opened[0]!.after).toMatchObject({ state: "open", assigneeRole: "teacher", escalationLevel: 0, subjectPersonId: r.student });
    expect(opened[0]!.before).toBeNull();
    const sample = r.audits.find((a) => a.action === "goal_progress.recorded")!;
    expect(sample).toMatchObject({ entityType: "goal_progress", entityId: r.samples[0] });
    expect(sample.before).toMatchObject({ value: null, progressPct: null });
    expect(sample.after).toMatchObject({ metric: "risk_score", value: 75, progressPct: 100 });
    // Invariant 5: still exactly one event per mutation, and one audit row beside it.
    for (const id of [...r.cards, ...r.alerts]) {
      expect(r.events.filter((e) => e.entityId === id)).toHaveLength(1);
      expect(r.audits.filter((a) => a.entityId === id)).toHaveLength(1);
    }
    // A goal sample's event belongs to the goal (one), and the sample has one audit row.
    expect(r.events).toHaveLength(3); // one card + two alerts; the goal sample's event belongs to the goal
    expect(r.audits.filter((a) => a.entityId === r.samples[0])).toHaveLength(1);
    // The derived risk_score is written, never audited (ADR 0002).
    expect(r.riskScores).toBe(1);
    expect(r.riskScoreAudits).toBe(0);
  });
});

describe("audit: the tenant recompute audits the cards it expires and proposes", () => {
  it("a stale card is expired with before/after, new proposals are audited, all source job", async () => {
    const r = await rolledBack(async (tx) => {
      await cohortWithData(tx);
      const anyStudent = (await tx.enrollment.findFirstOrThrow({ where: { tenantId: tenantA, status: "active" }, orderBy: { id: "desc" } })).studentPersonId;
      const stale = await tx.actionCard.create({
        data: { tenantId: tenantA, type: "intervention", subjectPersonId: anyStudent, confidence: "0.5", proposedPayload: {}, assigneeRole: "advisor", expiresAt: new Date("2026-11-01T00:00:00Z") },
      });
      const res = await createHandlers(deps(tx)).recomputeTenant({ tenantId: tenantA });
      const cards = await tx.actionCard.findMany({ where: { tenantId: tenantA }, select: { id: true } });
      const ids = cards.map((c) => c.id);
      return { res, staleId: stale.id, audits: await auditsOf(tx, ids), events: await eventsOf(tx, ids), ids };
    });
    expect(r.res).toMatchObject({ status: "recomputed", expiredCards: 1, proposals: { proposed: 2 } });
    expect(r.audits.filter((a) => a.action === "action_card.proposed")).toHaveLength(2);
    const expired = r.audits.find((a) => a.action === "action_card.expired")!;
    expect(expired).toMatchObject({ entityId: r.staleId, entityType: "action_card", ...JOB_ROW });
    expect(expired.before).toMatchObject({ status: "proposed" });
    expect(expired.after).toMatchObject({ status: "expired", reason: "expired_undecided" });
    for (const id of r.ids) {
      expect(r.events.filter((e) => e.entityId === id)).toHaveLength(1);
      expect(r.audits.filter((a) => a.entityId === id)).toHaveLength(1);
    }
  });
});

describe("audit: the escalation job audits each rung it moves", () => {
  it("alert.escalated carries the from/to rung, role and the new due date; the breach is its own row", async () => {
    const r = await rolledBack(async (tx) => {
      const students = await cohortWithData(tx);
      await createHandlers(deps(tx)).onStudentEvent("student.graded", { tenantId: tenantA, studentPersonId: students[0] });
      const crit = await tx.alert.findFirstOrThrow({ where: { tenantId: tenantA, rule: { key: "risk_critical" } } });
      const due0 = crit.dueAt!.getTime();
      await createHandlers(deps(tx, new Date(due0))).escalateAlerts();
      await createHandlers(deps(tx, new Date(due0 + 1440 * MIN))).escalateAlerts();
      const lastRung = await createHandlers(deps(tx, new Date(due0 + (1440 + 2880) * MIN))).escalateAlerts();
      return {
        crit,
        due0,
        lastRung: lastRung.steps.filter((s) => s.alertId === crit.id),
        audits: await tx.auditLog.findMany({ where: { tenantId: tenantA, entityType: "alert", entityId: crit.id }, orderBy: { createdAt: "asc" } }),
        events: (await eventsOf(tx, [crit.id])).map((e) => e.type).sort(),
      };
    });
    expect(r.lastRung.map((s) => `${s.action}:${s.fromRole}->${s.toRole}`)).toEqual(["sla_expired:parent->parent"]);
    const escalatedRows = r.audits.filter((a) => a.action === "alert.escalated");
    expect(escalatedRows).toHaveLength(2);
    for (const row of escalatedRows) expect(row).toMatchObject(JOB_ROW);
    const first = escalatedRows.find((a) => (a.before as { state: string }).state === "open")!;
    expect(first.before).toMatchObject({ state: "open", escalationLevel: 0, assigneeRole: "teacher", dueAt: new Date(r.due0).toISOString() });
    expect(first.after).toMatchObject({ state: "escalated", escalationLevel: 1, assigneeRole: "advisor", dueAt: new Date(r.due0 + 1440 * MIN).toISOString() });
    const second = escalatedRows.find((a) => (a.before as { escalationLevel: number }).escalationLevel === 1)!;
    expect(second.after).toMatchObject({ state: "escalated", escalationLevel: 2, assigneeRole: "parent" });
    const breach = r.audits.find((a) => a.action === "alert.sla_expired")!;
    expect(breach.before).toMatchObject({ escalationLevel: 2, assigneeRole: "parent" });
    expect(breach.after).toMatchObject({ dueAt: null, ruleKey: "risk_critical" });
    // opened, escalated, escalated, sla_expired — one audit row each.
    expect(r.audits.map((a) => a.action)).toEqual(["alert.opened", "alert.escalated", "alert.escalated", "alert.sla_expired"]);
    expect(r.events).toEqual(["alert.escalated", "alert.escalated", "alert.opened", "alert.sla_expired"]);
  });
});

describe("audit: the nudge job audits one nudge per goal per week", () => {
  it("nudge.sent is written once per goal per ISO week and never again on a rerun", async () => {
    const r = await rolledBack(async (tx) => {
      const students = await cohortWithData(tx);
      const advisor = await advisorPersonId(tx);
      for (const s of students.slice(0, 3)) await createGoal(tx, { tenantId: tenantA, studentPersonId: s, actorPersonId: advisor, title: "Attend", metric: "attendance_rate", target: 95, baseline: 70, deadline: "2027-03-01", now: AS_OF });
      const monday = new Date(Date.UTC(2026, 11, 7, 6));
      const first = await createHandlers(deps(tx, monday)).goalNudges();
      const second = await createHandlers(deps(tx, new Date(Date.UTC(2026, 11, 9, 6)))).goalNudges();
      const nudges = await tx.nudge.findMany({ where: { tenantId: tenantA }, select: { id: true, goalId: true, weekStart: true } });
      return { first, second, nudges, audits: await auditsOf(tx, nudges.map((n) => n.id)), events: await eventsOf(tx, nudges.map((n) => n.id)) };
    });
    expect(r.first).toMatchObject({ sent: 3, alreadyNudged: 0 });
    expect(r.second).toMatchObject({ sent: 0, alreadyNudged: 3 });
    expect(r.audits).toHaveLength(3);
    for (const row of r.audits) expect(row).toMatchObject({ action: "nudge.sent", entityType: "nudge", ...JOB_ROW });
    expect(new Set(r.audits.map((a) => a.entityId))).toEqual(new Set(r.nudges.map((n) => n.id)));
    expect(r.audits[0]!.after).toMatchObject({ weekStart: "2026-12-07", channel: "in_app", messageKey: "success.nudge.goalWeekly" });
    for (const n of r.nudges) {
      expect(r.events.filter((e) => e.entityId === n.id)).toHaveLength(1);
      expect(r.audits.filter((a) => a.entityId === n.id)).toHaveLength(1);
    }
  });
});

describe("audit: goal progress and achievement are audited with the value that moved", () => {
  it("goal_progress.recorded then goal.achieved, each naming the value and the status change", async () => {
    const r = await rolledBack(async (tx) => {
      const students = await cohortWithData(tx);
      const goal = await createGoal(tx, { tenantId: tenantA, studentPersonId: students[0]!, actorPersonId: await advisorPersonId(tx), title: "Lower risk", metric: "risk_score", target: 80, baseline: 90, deadline: "2027-03-01", now: AS_OF });
      await createHandlers(deps(tx)).onStudentEvent("student.graded", { tenantId: tenantA, studentPersonId: students[0] });
      const samples = await tx.goalProgress.findMany({ where: { tenantId: tenantA, goalId: goal.id }, select: { id: true } });
      return {
        goal,
        sampleId: samples[0]!.id,
        // The job's rows only: createGoal's own goal.created row is the advisor's (source "user").
        goalAudits: await tx.auditLog.findMany({ where: { tenantId: tenantA, entityType: "goal", entityId: goal.id, source: "job" }, orderBy: { createdAt: "asc" } }),
        sampleAudits: await auditsOf(tx, [samples[0]!.id]),
        final: await tx.goal.findUniqueOrThrow({ where: { id: goal.id }, select: { status: true } }),
      };
    });
    expect(r.final.status).toBe("achieved");
    expect(r.sampleAudits).toHaveLength(1);
    expect(r.sampleAudits[0]).toMatchObject({ action: "goal_progress.recorded", ...JOB_ROW });
    expect(r.sampleAudits[0]!.after).toMatchObject({ value: 75, progressPct: 100, target: 80 });
    expect(r.goalAudits.map((a) => a.action)).toEqual(["goal.achieved"]);
    expect(r.goalAudits[0]!.before).toMatchObject({ status: "active" });
    expect(r.goalAudits[0]!.after).toMatchObject({ status: "achieved", value: 75, progressPct: 100 });
  });
});

describe("audit: a row a job writes is append-only for the owner too", () => {
  it("ssos_owner (what every job runs as) cannot UPDATE or DELETE the audit row it just wrote", async () => {
    const r = await rolledBack(async (tx) => {
      const students = await cohortWithData(tx);
      await createHandlers(deps(tx)).onStudentEvent("student.graded", { tenantId: tenantA, studentPersonId: students[0] });
      const row = await tx.auditLog.findFirstOrThrow({ where: { tenantId: tenantA, source: "job" }, select: { id: true } });
      const attempt = async (sql: string) => {
        await tx.$executeRawUnsafe("SAVEPOINT audit_probe");
        const outcome = await tx.$executeRawUnsafe(sql).then(
          () => "allowed",
          (e: unknown) => String(e),
        );
        await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT audit_probe");
        return outcome;
      };
      return {
        id: row.id,
        update: await attempt(`UPDATE "audit_log" SET action = 'tampered' WHERE id = '${row.id}'`),
        del: await attempt(`DELETE FROM "audit_log" WHERE id = '${row.id}'`),
        stillThere: await tx.auditLog.count({ where: { id: row.id } }),
      };
    });
    expect(r.update).toMatch(/append-only: UPDATE/);
    expect(r.del).toMatch(/append-only: DELETE/);
    expect(r.stillThere).toBe(1);
  });
});

describe("audit: the job entry points the ADR leaves unaudited", () => {
  it("the relay publishes the events and moves its cursor, but writes no audit row (not business data)", async () => {
    const r = await rolledBack(async (tx) => {
      const student = (await tx.person.findFirstOrThrow({ where: { tenantId: tenantA, externalRef: "S-001" } })).id;
      await setRelayCursor(tx, new Date("2019-12-31T00:00:00Z"));
      const ev = await tx.event.create({ data: { tenantId: tenantA, type: "grade_entry.created", subjectPersonId: student, createdAt: new Date("2020-01-01T00:00:01Z") }, select: { id: true } });
      const before = await tx.auditLog.count({ where: { tenantId: tenantA } });
      const published: string[] = [];
      const res = await createHandlers({ ...deps(tx, AS_OF), relaySettleSeconds: 0, publish: async (_t: DomainEvent, _d: unknown, o: { id: string }) => void published.push(o.id) }).relayDomainEvents();
      return { ev, before, res, published, after: await tx.auditLog.count({ where: { tenantId: tenantA } }) };
    });
    expect(r.res.published).toBeGreaterThanOrEqual(1);
    expect(r.published).toContain(r.ev.id);
    expect(r.after).toBe(r.before);
    expect(["student.graded", "attendance.marked", "submission.late", "note.created"].map((t) => studentQueueFor(t as DomainEvent))).toHaveLength(4);
  });
});
