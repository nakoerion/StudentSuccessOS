/**
 * Assignments, first part: a teacher sets work for a class, its students see and open it.
 * Runs as the app role inside withTenant (RLS); the owner client only finds fixtures and cleans up.
 */
import { createAdminClient, prisma, type TenantTx, withTenant } from "@ssos/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { loadViewer, type Viewer } from "../lib/access";
import {
  AssignmentError,
  canManageAssignments,
  canOpenAssignments,
  createAssignment,
  getAssignment,
  listAssignments,
  listTeachableSections,
  zonedLocalToUtc,
} from "../lib/assignments";

const owner = createAdminClient();
const DAY = 24 * 3600 * 1000;

interface School {
  id: string;
  teacher: { personId: string; userId: string };
  student: { personId: string; userId: string };
  parent: { personId: string; userId: string };
  advisor: { personId: string; userId: string };
}
let tirane: School;
let abuDhabi: School;
/** A section the Tirane demo teacher teaches and the Tirane demo student sits in. */
let sharedSectionId: string;
/** A Tirane section the demo teacher does NOT teach. */
let otherSectionId: string;
/** A Tirane student not enrolled in the shared section. */
let outsider: { personId: string };
const created: string[] = [];

async function login(tenantId: string, email: string) {
  const p = await owner.person.findFirstOrThrow({ where: { tenantId, userAccount: { email } }, select: { id: true, userAccountId: true } });
  return { personId: p.id, userId: p.userAccountId! };
}

async function school(slug: string, tag: string): Promise<School> {
  const t = await owner.tenant.findUniqueOrThrow({ where: { slug } });
  return {
    id: t.id,
    teacher: await login(t.id, `teacher.${tag}@demo.ssos.test`),
    student: await login(t.id, `student.${tag}@demo.ssos.test`),
    parent: await login(t.id, `parent.${tag}@demo.ssos.test`),
    advisor: await login(t.id, `advisor.${tag}@demo.ssos.test`),
  };
}

const as = <T,>(s: School, who: { userId?: string }, fn: (tx: TenantTx) => Promise<T>) => withTenant(s.id, fn, { userId: who.userId ?? null });
const viewer = (s: School, personId: string) => withTenant(s.id, (tx) => loadViewer(tx, personId));

async function setAssignment(s: School, v: Viewer, classSectionId: string, over: Partial<{ title: string; dueAt: Date; instructions: string }> = {}) {
  const res = await as(s, tirane.teacher, (tx) =>
    createAssignment(tx, {
      tenantId: s.id,
      viewer: v,
      actorUserId: null,
      classSectionId,
      title: over.title ?? "Test: fractions worksheet",
      instructions: over.instructions ?? "Questions 1-10.",
      dueAt: over.dueAt ?? new Date(Date.now() + 5 * DAY),
    }),
  );
  created.push(res.id);
  return res.id;
}

beforeAll(async () => {
  tirane = await school("liceu-demo-tirane", "tirane");
  abuDhabi = await school("demo-school-abu-dhabi", "abudhabi");
  const shared = await owner.classSection.findFirstOrThrow({
    where: {
      tenantId: tirane.id,
      course: { academicYear: { isCurrent: true } },
      teacherAssignments: { some: { teacherPersonId: tirane.teacher.personId } },
      enrollments: { some: { studentPersonId: tirane.student.personId, status: "active" } },
    },
    orderBy: { code: "desc" },
  });
  sharedSectionId = shared.id;
  const other = await owner.classSection.findFirstOrThrow({
    where: { tenantId: tirane.id, course: { academicYear: { isCurrent: true } }, teacherAssignments: { none: { teacherPersonId: tirane.teacher.personId } } },
  });
  otherSectionId = other.id;
  const out = await owner.roleAssignment.findFirstOrThrow({
    where: { tenantId: tirane.id, role: { key: "student" }, person: { enrollments: { none: { classSectionId: sharedSectionId } } } },
    select: { personId: true },
  });
  outsider = { personId: out.personId };
});

afterEach(async () => {
  if (created.length === 0) return;
  await owner.event.deleteMany({ where: { entityType: "assignment", entityId: { in: created } } });
  await owner.assignment.deleteMany({ where: { id: { in: created } } });
  created.length = 0;
});

afterAll(async () => {
  await owner.$disconnect();
  await prisma.$disconnect();
});

describe("assignments: role access", () => {
  it("teacher and admin may set; student may only read; parent and advisor cannot open the page", async () => {
    const t = await viewer(tirane, tirane.teacher.personId);
    const s = await viewer(tirane, tirane.student.personId);
    const p = await viewer(tirane, tirane.parent.personId);
    const a = await viewer(tirane, tirane.advisor.personId);
    expect([canManageAssignments(t), canOpenAssignments(t)]).toEqual([true, true]);
    expect([canManageAssignments(s), canOpenAssignments(s)]).toEqual([false, true]);
    expect(canOpenAssignments(p)).toBe(false);
    expect(canOpenAssignments(a)).toBe(false);
  });

  it("a teacher sets work for their class; an enrolled student lists it with its due date and opens it; one event", async () => {
    const t = await viewer(tirane, tirane.teacher.personId);
    const due = new Date(Date.now() + 4 * DAY);
    const id = await setAssignment(tirane, t, sharedSectionId, { dueAt: due });

    const s = await viewer(tirane, tirane.student.personId);
    const list = await as(tirane, tirane.student, (tx) => listAssignments(tx, s));
    expect(list).toContainEqual(expect.objectContaining({ id, title: "Test: fractions worksheet", dueAt: due, sectionId: sharedSectionId }));
    const opened = await as(tirane, tirane.student, (tx) => getAssignment(tx, s, id));
    expect(opened).toMatchObject({ id, instructions: "Questions 1-10.", dueAt: due });
    expect(opened?.setBy).toBeTruthy();
    // The teacher sees it too.
    expect((await as(tirane, tirane.teacher, (tx) => listAssignments(tx, t))).map((a) => a.id)).toContain(id);

    const events = await owner.event.findMany({ where: { entityType: "assignment", entityId: id } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "assignment.created", tenantId: tirane.id, actorPersonId: tirane.teacher.personId });
  });

  it("a student not in the class neither lists nor opens it", async () => {
    const t = await viewer(tirane, tirane.teacher.personId);
    const id = await setAssignment(tirane, t, sharedSectionId);
    const o = await viewer(tirane, outsider.personId);
    expect((await as(tirane, {}, (tx) => listAssignments(tx, o))).map((a) => a.id)).not.toContain(id);
    expect(await as(tirane, {}, (tx) => getAssignment(tx, o, id))).toBeNull();
  });

  it("a teacher cannot set work for a class they do not teach; a student cannot set work at all", async () => {
    const t = await viewer(tirane, tirane.teacher.personId);
    expect((await as(tirane, tirane.teacher, (tx) => listTeachableSections(tx, t))).map((x) => x.id)).not.toContain(otherSectionId);
    await expect(setAssignment(tirane, t, otherSectionId)).rejects.toMatchObject({ code: "section_not_found" });
    const s = await viewer(tirane, tirane.student.personId);
    await expect(setAssignment(tirane, s, sharedSectionId)).rejects.toMatchObject({ code: "forbidden" });
    expect(await owner.assignment.count({ where: { tenantId: tirane.id, title: "Test: fractions worksheet" } })).toBe(0);
  });

  it("validates title and due date", async () => {
    const t = await viewer(tirane, tirane.teacher.personId);
    await expect(setAssignment(tirane, t, sharedSectionId, { title: "   " })).rejects.toMatchObject({ code: "title_required" });
    await expect(setAssignment(tirane, t, sharedSectionId, { dueAt: new Date(Date.now() - DAY) })).rejects.toBeInstanceOf(AssignmentError);
    await expect(setAssignment(tirane, t, sharedSectionId, { dueAt: new Date("nope") })).rejects.toMatchObject({ code: "due_invalid" });
  });
});

describe("assignments: tenant isolation", () => {
  it("another school's staff and students cannot see, open or write into it", async () => {
    const t = await viewer(tirane, tirane.teacher.personId);
    const id = await setAssignment(tirane, t, sharedSectionId);

    const adT = await viewer(abuDhabi, abuDhabi.teacher.personId);
    const adS = await viewer(abuDhabi, abuDhabi.student.personId);
    expect((await as(abuDhabi, abuDhabi.teacher, (tx) => listAssignments(tx, adT))).map((a) => a.id)).not.toContain(id);
    expect(await as(abuDhabi, abuDhabi.student, (tx) => getAssignment(tx, adS, id))).toBeNull();
    // RLS itself: the row does not exist from the other tenant, even unfiltered.
    expect(await as(abuDhabi, abuDhabi.teacher, (tx) => tx.assignment.findUnique({ where: { id } }))).toBeNull();
    expect(await as(abuDhabi, abuDhabi.teacher, (tx) => tx.assignment.updateMany({ where: { id }, data: { title: "hijacked" } }))).toEqual({ count: 0 });

    // A Tirane section id is not a section from Abu Dhabi.
    await expect(
      as(abuDhabi, abuDhabi.teacher, (tx) =>
        createAssignment(tx, { tenantId: abuDhabi.id, viewer: adT, actorUserId: null, classSectionId: sharedSectionId, title: "x", dueAt: new Date(Date.now() + DAY) }),
      ),
    ).rejects.toMatchObject({ code: "section_not_found" });
    // Writing a row stamped with the other tenant's id is refused by the policy.
    await expect(
      as(abuDhabi, abuDhabi.teacher, (tx) => tx.assignment.create({ data: { tenantId: tirane.id, classSectionId: sharedSectionId, title: "forged" } })),
    ).rejects.toThrow();
    expect(await owner.assignment.count({ where: { title: { in: ["hijacked", "forged"] } } })).toBe(0);
  });

  it("the seeded demo puts upcoming assignments in front of the demo student in both schools", async () => {
    for (const s of [tirane, abuDhabi]) {
      const v = await viewer(s, s.student.personId);
      const list = await as(s, s.student, (tx) => listAssignments(tx, v));
      expect(list.length).toBeGreaterThanOrEqual(3);
      expect(list.every((a) => a.dueAt !== null)).toBe(true);
    }
  });
});

describe("due date entry", () => {
  it("reads the form's wall-clock time in the school's time zone", () => {
    expect(zonedLocalToUtc("2026-12-04T23:59", "Europe/Tirane")?.toISOString()).toBe("2026-12-04T22:59:00.000Z");
    expect(zonedLocalToUtc("2026-07-04T23:59", "Europe/Tirane")?.toISOString()).toBe("2026-07-04T21:59:00.000Z");
    expect(zonedLocalToUtc("2026-12-04T23:59", "Asia/Dubai")?.toISOString()).toBe("2026-12-04T19:59:00.000Z");
    expect(zonedLocalToUtc("2026-02-30T10:00", "Asia/Dubai")).toBeNull();
    expect(zonedLocalToUtc("", "Asia/Dubai")).toBeNull();
  });
});
