/**
 * S1.1 part 2b — the service writers leave one audit row per change, with a real before/after,
 * the actor and the request context (docs/adr/0002-audit-log-append-only.md).
 *
 * One before/after case per family: attendance, gradebook, risk-model config (and the recompute
 * it triggers, which must say source "user"), alerts, interventions, goals.
 * Each case runs in an owner transaction that is rolled back, audit rows included.
 */
import { randomUUID } from "node:crypto";

import { Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { acknowledgeAlert, dismissAlert, evaluateRiskAlerts, resolveAlert } from "../src/alerts";
import { issueAttendanceQr, markAttendanceFromGrid, markAttendanceFromQr } from "../src/attendance";
import { createGoal, setGoalStatus } from "../src/goals";
import { recordGradeEntry } from "../src/gradebook";
import { addInterventionTask, closeIntervention, createIntervention, setInterventionTaskStatus, startIntervention } from "../src/interventions";
import { prismaOutboxStore } from "../src/outbox-store";
import { writeRiskModelConfig } from "../src/risk-model";
import { runSetupWizard } from "../src/setup-wizard";
import { createTimetableSlot } from "../src/timetable";
import { importTimetableCsv } from "../src/timetable-import";
import { ownerClient, Rollback, TENANT_A } from "./helpers";

type Tx = Prisma.TransactionClient;
const NOW = new Date("2026-12-10T12:00:00Z");
const KEY = Buffer.alloc(32, 7);

let owner: PrismaClient;
beforeAll(() => {
  owner = ownerClient();
});
afterAll(async () => {
  await owner.$disconnect();
});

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

const req = () => ({ ip: "203.0.113.7", requestId: `test-${randomUUID()}` });
// created_at is the transaction's start, so inside one test transaction row order is not
// observable: look rows up by action instead.
const auditsFor = (tx: Tx, requestId: string) => tx.auditLog.findMany({ where: { tenantId: TENANT_A, requestId } });
type Row = Awaited<ReturnType<typeof auditsFor>>[number];
const one = (rows: Row[], action: string): Row => {
  const hit = rows.filter((r) => r.action === action);
  expect(hit, action).toHaveLength(1);
  return hit[0]!;
};
const personWithRole = async (tx: Tx, key: string) =>
  (await tx.roleAssignment.findFirstOrThrow({ where: { tenantId: TENANT_A, status: "active", role: { key } }, select: { personId: true }, orderBy: { personId: "asc" } })).personId;

async function math10(tx: Tx) {
  const s = await tx.classSection.findFirstOrThrow({
    where: { tenantId: TENANT_A, course: { code: "MATH-10" } },
    select: {
      id: true,
      teacherAssignments: { select: { id: true, teacherPersonId: true } },
      enrollments: { where: { status: "active" }, select: { id: true, studentPersonId: true }, orderBy: { studentPersonId: "asc" } },
    },
  });
  return { id: s.id, taId: s.teacherAssignments[0]!.id, teacher: s.teacherAssignments[0]!.teacherPersonId, enrollments: s.enrollments };
}

describe("audit: attendance", () => {
  it("a grid writes one attendance.recorded row per mark; a QR scan writes one with the student as actor", async () => {
    await rolledBack(async (tx) => {
      const s = await math10(tx);
      const slot = await createTimetableSlot(tx, { tenantId: TENANT_A, classSectionId: s.id, teacherAssignmentId: s.taId, dayOfWeek: 1, startsAt: "08:00", endsAt: "08:45" });
      const [first, ...rest] = s.enrollments;
      const r = req();
      const marks = await markAttendanceFromGrid(tx, s.id, "2026-10-05", rest.map((e) => ({ studentPersonId: e.studentPersonId, status: "absent" as const })), {
        tenantId: TENANT_A,
        timetableSlotId: slot.id,
        recordedByPersonId: s.teacher,
        request: r,
      });
      const rows = await auditsFor(tx, r.requestId);
      expect(rows).toHaveLength(marks.length);
      expect(rows.map((x) => x.entityId).sort()).toEqual(marks.map((m) => m.id).sort());
      const row0 = rows.find((x) => x.entityId === marks[0]!.id)!;
      expect(row0).toMatchObject({ action: "attendance.recorded", entityType: "attendance_event", actorPersonId: s.teacher, source: "user", ip: "203.0.113.7", before: null });
      expect(row0.after).toMatchObject({ studentPersonId: rest[0]!.studentPersonId, status: "absent", method: "grid", date: "2026-10-05", timetableSlotId: slot.id });

      const { token } = await issueAttendanceQr(tx, slot.id, "2026-10-05", { tenantId: TENANT_A, key: KEY, now: Date.UTC(2026, 9, 5, 8, 5) });
      const q = req();
      const mark = await markAttendanceFromQr(tx, token, first!.studentPersonId, { tenantId: TENANT_A, key: KEY, now: Date.UTC(2026, 9, 5, 8, 6), request: q });
      const qr = await auditsFor(tx, q.requestId);
      expect(qr).toHaveLength(1);
      expect(qr[0]).toMatchObject({ action: "attendance.recorded", entityId: mark.id, actorPersonId: first!.studentPersonId, before: null });
      expect(qr[0]!.after).toMatchObject({ status: "present", method: "qr" });
    });
  });
});

describe("audit: gradebook", () => {
  it("recordGradeEntry writes grade_entry.created with the mark to 2 dp and no before", async () => {
    await rolledBack(async (tx) => {
      const s = await math10(tx);
      const enr = await tx.enrollment.findUniqueOrThrow({
        where: { id: s.enrollments[0]!.id },
        select: { classSection: { select: { course: { select: { academicYearId: true, assessmentCategories: { take: 1, select: { id: true } } } } } } },
      });
      const term = await tx.term.findFirstOrThrow({ where: { tenantId: TENANT_A, academicYearId: enr.classSection.course.academicYearId }, orderBy: { startsOn: "asc" } });
      const r = req();
      const g = await recordGradeEntry(tx, {
        tenantId: TENANT_A,
        enrollmentId: s.enrollments[0]!.id,
        assessmentCategoryId: enr.classSection.course.assessmentCategories[0]!.id,
        termId: term.id,
        rawMark: 7.5,
        gradedByPersonId: s.teacher,
        request: r,
      });
      const rows = await auditsFor(tx, r.requestId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: "grade_entry.created", entityType: "grade_entry", entityId: g.id, actorPersonId: s.teacher, source: "user", before: null });
      expect(rows[0]!.after).toMatchObject({ rawMark: "7.50", studentPersonId: s.enrollments[0]!.studentPersonId, termId: term.id });
    });
  });
});

describe("audit: risk-model config", () => {
  it("the config change is audited before -> after, and the recompute it triggers says source user, same actor and request", async () => {
    await rolledBack(async (tx) => {
      const admin = await personWithRole(tx, "admin");
      const prev = await tx.riskModelConfig.findFirstOrThrow({ where: { tenantId: TENANT_A, isActive: true } });
      // Give one student an attendance record (all absent) so the recompute has someone to score.
      const s = await math10(tx);
      const e0 = s.enrollments[0]!;
      await tx.attendanceEvent.createMany({
        data: [0, 1, 2, 3, 4].map((i) => ({ tenantId: TENANT_A, enrollmentId: e0.id, studentPersonId: e0.studentPersonId, date: new Date(Date.UTC(2026, 10, 2 + i)), status: "absent" as const })),
      });
      const r = req();
      // Low cut-offs put scored students in "critical", so the recompute proposes cards / opens alerts.
      const out = await writeRiskModelConfig(tx, { tenantId: TENANT_A, weights: { gradeLevel: 1, attendanceLevel: 1 }, bandThresholds: { moderate: 1, high: 2, critical: 3 }, actorPersonId: admin, request: r });
      const rows = await auditsFor(tx, r.requestId);
      const config = rows.filter((x) => x.action === "risk_model_config.activated");
      expect(config).toHaveLength(1);
      expect(config[0]).toMatchObject({ entityId: out.config.id, actorPersonId: admin, source: "user" });
      expect(config[0]!.before).toMatchObject({ id: prev.id, version: prev.version });
      expect(config[0]!.after).toMatchObject({ version: prev.version + 1, bandThresholds: { moderate: 1, high: 2, critical: 3 } });
      const engine = rows.filter((x) => x.action !== "risk_model_config.activated");
      expect(engine.length).toBeGreaterThan(0);
      for (const row of engine) expect(row).toMatchObject({ source: "user", actorPersonId: admin, ip: "203.0.113.7" });
    });
  });
});

describe("audit: alerts", () => {
  it("acknowledge, resolve and dismiss each write one row with the state before and after", async () => {
    await rolledBack(async (tx) => {
      const admin = await personWithRole(tx, "admin");
      const student = (await math10(tx)).enrollments[0]!.studentPersonId;
      const config = await tx.riskModelConfig.findFirstOrThrow({ where: { tenantId: TENANT_A, isActive: true } });
      const open = async () => {
        const row = await tx.riskScore.create({ data: { tenantId: TENANT_A, studentPersonId: student, modelConfigId: config.id, modelVersion: config.version, score: new Prisma.Decimal(90), band: "critical", computedAt: NOW } });
        const ev = await evaluateRiskAlerts(tx, { tenantId: TENANT_A, riskScore: { id: row.id, studentPersonId: student, score: 90, band: "critical", modelVersion: config.version }, now: NOW });
        return ev.opened[0]!;
      };
      const r = req();
      const a1 = await open();
      await dismissAlert(tx, { tenantId: TENANT_A, alertId: a1, personId: admin, note: "false positive", now: NOW, request: r });
      const a2 = await open();
      await acknowledgeAlert(tx, { tenantId: TENANT_A, alertId: a2, personId: admin, now: NOW, request: r });
      await resolveAlert(tx, { tenantId: TENANT_A, alertId: a2, personId: admin, now: NOW, request: r });
      const rows = await auditsFor(tx, r.requestId);
      expect(rows).toHaveLength(3);
      for (const row of rows) expect(row).toMatchObject({ actorPersonId: admin, source: "user", entityType: "alert" });
      const dismissed = one(rows, "alert.dismissed");
      expect(dismissed.entityId).toBe(a1);
      expect(dismissed.before).toMatchObject({ state: "open" });
      expect(dismissed.after).toMatchObject({ state: "dismissed", note: "false positive" });
      const acked = one(rows, "alert.acknowledged");
      expect(acked.entityId).toBe(a2);
      expect(acked.before).toMatchObject({ state: "open" });
      expect(acked.after).toMatchObject({ state: "acknowledged", dueAt: null, acknowledgement: { personId: admin } });
      const resolved = one(rows, "alert.resolved");
      expect(resolved.entityId).toBe(a2);
      expect(resolved.before).toMatchObject({ state: "acknowledged" });
      expect(resolved.after).toMatchObject({ state: "resolved" });
    });
  });
});

describe("audit: interventions", () => {
  it("create, start, add task, task status and close each write one row with before/after", async () => {
    await rolledBack(async (tx) => {
      const advisor = await personWithRole(tx, "advisor");
      const student = (await math10(tx)).enrollments[0]!.studentPersonId;
      const base = { tenantId: TENANT_A, actorPersonId: advisor, now: NOW };
      const r = req();
      const { intervention } = await createIntervention(tx, { ...base, studentPersonId: student, templateKey: "mentoring", request: r });
      await startIntervention(tx, { ...base, interventionId: intervention.id, request: r });
      const task = await addInterventionTask(tx, { ...base, interventionId: intervention.id, title: "Check in on Friday", request: r });
      await setInterventionTaskStatus(tx, { ...base, taskId: task.id, status: "done", request: r });
      await closeIntervention(tx, { ...base, interventionId: intervention.id, status: "cancelled", request: r });
      const rows = await auditsFor(tx, r.requestId);
      expect(rows).toHaveLength(5);
      for (const row of rows) expect(row).toMatchObject({ actorPersonId: advisor, source: "user" });
      const created = one(rows, "intervention.created");
      expect(created).toMatchObject({ entityId: intervention.id, before: null });
      expect(created.after).toMatchObject({ status: "planned", templateKey: "mentoring", studentPersonId: student });
      const started = one(rows, "intervention.started");
      expect(started.before).toMatchObject({ status: "planned", startedOn: null });
      expect(started.after).toMatchObject({ status: "active", startedOn: "2026-12-10" });
      expect(one(rows, "intervention_task.created")).toMatchObject({ entityId: task.id, before: null });
      const taskDone = one(rows, "intervention_task.updated");
      expect(taskDone.before).toMatchObject({ status: "todo", completedAt: null });
      expect(taskDone.after).toMatchObject({ status: "done", completedAt: NOW.toISOString() });
      const cancelled = one(rows, "intervention.cancelled");
      expect(cancelled.before).toMatchObject({ status: "active", endedOn: null });
      expect(cancelled.after).toMatchObject({ status: "cancelled", endedOn: "2026-12-10" });
    });
  });
});

describe("audit: goals", () => {
  it("createGoal writes goal.created (no before); setGoalStatus writes draft -> active", async () => {
    await rolledBack(async (tx) => {
      const teacher = await personWithRole(tx, "teacher");
      const student = (await math10(tx)).enrollments[0]!.studentPersonId;
      const r = req();
      const goal = await createGoal(tx, { tenantId: TENANT_A, studentPersonId: student, actorPersonId: teacher, title: "Lower my risk", metric: "risk_score", target: 1, baseline: 50, deadline: "2027-01-20", status: "draft", now: NOW, request: r });
      await setGoalStatus(tx, { tenantId: TENANT_A, goalId: goal.id, status: "active", actorPersonId: teacher, now: NOW, request: r });
      const rows = await auditsFor(tx, r.requestId);
      expect(rows).toHaveLength(2);
      const created = one(rows, "goal.created");
      expect(created).toMatchObject({ entityId: goal.id, actorPersonId: teacher, source: "user", before: null });
      expect(created.after).toMatchObject({ title: "Lower my risk", metric: "risk_score", target: "1", status: "draft" });
      const activated = one(rows, "goal.activated");
      expect(activated.entityId).toBe(goal.id);
      expect(activated.before).toEqual({ status: "draft" });
      expect(activated.after).toEqual({ status: "active" });
    });
  });
});

describe("audit: setup wizard", () => {
  it("a rerun writes exactly one setup_wizard.run row, source system, with the totals before and after", async () => {
    await rolledBack(async (tx) => {
      const r = req();
      const out = await runSetupWizard(tx, { tenantId: TENANT_A, origin: { source: "system", request: r } });
      const rows = await auditsFor(tx, r.requestId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: "setup_wizard.run", entityType: "academic_year", entityId: out.academicYearId, source: "system", actorPersonId: null });
      // The demo year exists already: before is the year as it stood, after adds what this run created.
      expect(rows[0]!.before).toMatchObject({ academicYearName: out.academicYearName, totals: { course: out.totals.course - out.created.course } });
      expect(rows[0]!.after).toMatchObject({ academicYearName: out.academicYearName, packCode: out.packCode, created: out.created, totals: out.totals });
    });
  });
});

describe("audit: timetable", () => {
  it("createTimetableSlot writes one timetable_slot.created; a CSV import writes one row per slot created, none for rejected rows", async () => {
    await rolledBack(async (tx) => {
      const s = await math10(tx);
      const r = req();
      const slot = await createTimetableSlot(tx, { tenantId: TENANT_A, classSectionId: s.id, teacherAssignmentId: s.taId, dayOfWeek: 6, startsAt: "08:00", endsAt: "08:45", origin: { source: "user", actorPersonId: s.teacher, request: r } });
      const single = await auditsFor(tx, r.requestId);
      expect(single).toHaveLength(1);
      expect(single[0]).toMatchObject({ action: "timetable_slot.created", entityType: "timetable_slot", entityId: slot.id, actorPersonId: s.teacher, source: "user", ip: "203.0.113.7", before: null });
      expect(single[0]!.after).toMatchObject({ classSectionId: s.id, dayOfWeek: 6, startsAt: "08:00", endsAt: "08:45" });

      const sec = await tx.classSection.findUniqueOrThrow({ where: { id: s.id }, select: { code: true } });
      const csv = ["day,start,end,course,section,room", `6,10:00,10:45,MATH-10,${sec.code},R1`, `6,11:00,11:45,MATH-10,${sec.code},R1`, `6,10:00,10:45,MATH-10,${sec.code},R1`, "9,10:00,10:45,MATH-10,X,R1"].join("\n");
      const q = req();
      const report = await importTimetableCsv(tx, csv, { tenantId: TENANT_A, origin: { source: "user", actorPersonId: s.teacher, request: q } });
      expect(report.accepted).toHaveLength(2);
      expect(report.rejected).toHaveLength(2);
      const rows = await auditsFor(tx, q.requestId);
      expect(rows).toHaveLength(2);
      expect(rows.map((x) => x.entityId).sort()).toEqual(report.accepted.map((a) => a.slotId).sort());
      for (const row of rows) expect(row).toMatchObject({ action: "timetable_slot.created", actorPersonId: s.teacher, before: null });
    });
  });
});

describe("audit: outbox", () => {
  it("transition writes outbox.<state> with the state before and after; optOut writes one row per binding it changes", async () => {
    await rolledBack(async (tx) => {
      const person = (await math10(tx)).enrollments[0]!.studentPersonId;
      const ext = `+3556900${Math.floor(Math.random() * 1e5)}`;
      const binding = await tx.channelBinding.create({ data: { tenantId: TENANT_A, personId: person, channel: "whatsapp", externalId: ext, optInState: "opted_in", optedInAt: NOW } });
      const ob = await tx.outbox.create({
        data: { tenantId: TENANT_A, channel: "whatsapp", channelBindingId: binding.id, template: "alert.critical", locale: "sq", payload: {}, idempotencyKey: `audit-${randomUUID()}`, nextAttemptAt: NOW },
      });
      const r = req();
      const store = prismaOutboxStore(tx, { source: "job", request: r });
      expect(await store.transition(ob.id, { state: "queued", attempts: 0 }, { state: "sending", attempts: 1 })).toBe(true);
      // A lost compare-and-set changes nothing and writes nothing.
      expect(await store.transition(ob.id, { state: "queued", attempts: 0 }, { state: "sending", attempts: 1 })).toBe(false);
      expect(await store.optOut("whatsapp", ext, NOW)).toBe(1);
      expect(await store.optOut("whatsapp", ext, NOW)).toBe(0);
      const rows = await auditsFor(tx, r.requestId);
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toMatchObject({ source: "job", actorPersonId: null });
      const sending = one(rows, "outbox.sending");
      expect(sending).toMatchObject({ entityType: "outbox", entityId: ob.id });
      expect(sending.before).toMatchObject({ state: "queued", attempts: 0 });
      expect(sending.after).toMatchObject({ state: "sending", attempts: 1 });
      const optedOut = one(rows, "channel_binding.opted_out");
      expect(optedOut).toMatchObject({ entityType: "channel_binding", entityId: binding.id });
      expect(optedOut.before).toMatchObject({ optInState: "opted_in", optedOutAt: null });
      expect(optedOut.after).toMatchObject({ optInState: "opted_out", optedOutAt: NOW.toISOString() });
    });
  });
});
