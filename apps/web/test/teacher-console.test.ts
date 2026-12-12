/**
 * Teacher console: who may open it (permission keys), that a teacher only ever sees their
 * own classes, and that every empty state is reported as "no data" rather than as zero.
 * Runs as the app role inside withTenant (RLS); the owner client only builds fixtures and cleans up.
 */
import { createAdminClient, prisma, withTenant } from "@ssos/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import ar from "../messages/ar.json";
import en from "../messages/en.json";
import sq from "../messages/sq.json";
import { loadViewer, type Viewer } from "../lib/access";
import { briefIsHome, canOpenTeacherConsole, loadClassView, loadDailyBrief, registerState, schoolDay } from "../lib/teacher";

const owner = createAdminClient();

interface School {
  id: string;
  slug: string;
  people: Record<"teacher" | "student" | "parent" | "advisor" | "admin", string>;
}
let tirane: School;
let abuDhabi: School;
/** A current-year Tirane section the demo teacher teaches, with students. */
let mine: { id: string; studentIds: string[]; enrollmentIds: string[] };
/** A Tirane section the demo teacher does not teach. */
let notMineId: string;

const createdSlots: string[] = [];
const createdScores: string[] = [];
const createdAttendance: string[] = [];
let modelConfigId: string;

async function person(tenantId: string, email: string): Promise<string> {
  return (await owner.person.findFirstOrThrow({ where: { tenantId, userAccount: { email } }, select: { id: true } })).id;
}

async function school(slug: string, tag: string): Promise<School> {
  const t = await owner.tenant.findUniqueOrThrow({ where: { slug } });
  const p = (r: string) => person(t.id, `${r}.${tag}@demo.ssos.test`);
  return { id: t.id, slug, people: { teacher: await p("teacher"), student: await p("student"), parent: await p("parent"), advisor: await p("advisor"), admin: await p("admin") } };
}

const viewerOf = (s: School, personId: string) => withTenant(s.id, (tx) => loadViewer(tx, personId));
const brief = (s: School, v: Viewer, now: Date) => withTenant(s.id, (tx) => loadDailyBrief(tx, v, { tenantId: s.id, now }));

/** A Wednesday, mid-morning in both demo time zones. */
const NOW = new Date("2026-12-09T09:00:00Z");
const DAY = new Date("2026-12-09T00:00:00Z");
const WEDNESDAY = 3;

beforeAll(async () => {
  tirane = await school("liceu-demo-tirane", "tirane");
  abuDhabi = await school("demo-school-abu-dhabi", "abudhabi");
  const section = await owner.classSection.findFirstOrThrow({
    where: {
      tenantId: tirane.id,
      course: { academicYear: { isCurrent: true } },
      teacherAssignments: { some: { teacherPersonId: tirane.people.teacher } },
      enrollments: { some: { status: "active" } },
    },
    select: { id: true, enrollments: { where: { status: "active" }, select: { id: true, studentPersonId: true }, orderBy: { id: "asc" } } },
    orderBy: { code: "asc" },
  });
  mine = { id: section.id, studentIds: section.enrollments.map((e) => e.studentPersonId), enrollmentIds: section.enrollments.map((e) => e.id) };
  notMineId = (
    await owner.classSection.findFirstOrThrow({
      where: {
        tenantId: tirane.id,
        teacherAssignments: { none: { teacherPersonId: tirane.people.teacher } },
        course: { academicYear: { isCurrent: true }, teacherAssignments: { none: { teacherPersonId: tirane.people.teacher, classSectionId: null } } },
      },
      select: { id: true },
    })
  ).id;
  const cfg = await owner.riskModelConfig.findFirst({ where: { tenantId: tirane.id, isActive: true }, select: { id: true } });
  modelConfigId = cfg?.id ?? (await owner.riskModelConfig.create({ data: { tenantId: tirane.id, version: 9001, weights: {}, bandThresholds: { moderate: 30, high: 55, critical: 75 }, isActive: false }, select: { id: true } })).id;
});

afterEach(async () => {
  await owner.attendanceEvent.deleteMany({ where: { id: { in: createdAttendance } } });
  await owner.timetableSlot.deleteMany({ where: { id: { in: createdSlots } } });
  await owner.riskScore.deleteMany({ where: { id: { in: createdScores } } });
  createdAttendance.length = createdSlots.length = createdScores.length = 0;
});

afterAll(async () => {
  await owner.riskModelConfig.deleteMany({ where: { tenantId: tirane.id, version: 9001 } });
  await owner.$disconnect();
  await prisma.$disconnect();
});

async function slot(classSectionId: string, dayOfWeek: number, start = "08:00", end = "08:45") {
  const s = await owner.timetableSlot.create({
    data: { tenantId: tirane.id, classSectionId, dayOfWeek, startsAt: new Date(`1970-01-01T${start}:00Z`), endsAt: new Date(`1970-01-01T${end}:00Z`), room: "B12" },
    select: { id: true },
  });
  createdSlots.push(s.id);
  return s.id;
}

async function score(studentPersonId: string, band: "low" | "moderate" | "high" | "critical", value: number, computedAt = NOW) {
  const r = await owner.riskScore.create({
    data: { tenantId: tirane.id, studentPersonId, modelConfigId, modelVersion: 1, score: value, band, computedAt },
    select: { id: true },
  });
  createdScores.push(r.id);
}

async function mark(i: number, timetableSlotId: string | null, status: "present" | "absent" | "late" | "excused", date = DAY) {
  const a = await owner.attendanceEvent.create({
    data: { tenantId: tirane.id, enrollmentId: mine.enrollmentIds[i]!, studentPersonId: mine.studentIds[i]!, timetableSlotId, date, status },
    select: { id: true },
  });
  createdAttendance.push(a.id);
}

describe("teacher console role guard", () => {
  it("opens for teachers (and admins), and is the home page only for teachers", async () => {
    for (const s of [tirane, abuDhabi]) {
      const v = Object.fromEntries(await Promise.all(Object.entries(s.people).map(async ([r, id]) => [r, await viewerOf(s, id)] as const)));
      expect(canOpenTeacherConsole(v.teacher!)).toBe(true);
      expect(canOpenTeacherConsole(v.admin!)).toBe(true);
      for (const r of ["student", "parent", "advisor"]) expect(canOpenTeacherConsole(v[r]!)).toBe(false);
      expect(briefIsHome(v.teacher!)).toBe(true);
      expect(briefIsHome(v.admin!)).toBe(false);
    }
  });

  it("gives a non-teacher an empty brief and no class, even for a class with students", async () => {
    for (const r of ["student", "parent", "advisor"] as const) {
      const v = await viewerOf(tirane, tirane.people[r]);
      expect((await brief(tirane, v, NOW)).classes).toEqual([]);
      expect(await withTenant(tirane.id, (tx) => loadClassView(tx, v, mine.id))).toBeNull();
    }
  });

  it("shows a teacher their own class and 404s (null) another class, another school's class, and junk ids", async () => {
    const v = await viewerOf(tirane, tirane.people.teacher);
    const view = await withTenant(tirane.id, (tx) => loadClassView(tx, v, mine.id));
    expect(view?.roster.map((r) => r.id).sort()).toEqual([...mine.studentIds].sort());
    expect(await withTenant(tirane.id, (tx) => loadClassView(tx, v, notMineId))).toBeNull();
    expect(await withTenant(tirane.id, (tx) => loadClassView(tx, v, "not-a-uuid"))).toBeNull();
    // The Abu Dhabi teacher, inside Abu Dhabi, cannot reach a Tirane class (RLS + teaching scope).
    const other = await viewerOf(abuDhabi, abuDhabi.people.teacher);
    expect(await withTenant(abuDhabi.id, (tx) => loadClassView(tx, other, mine.id))).toBeNull();
  });

  it("does not widen an admin's console to every class in the school", async () => {
    const admin = await viewerOf(tirane, tirane.people.admin);
    expect(await withTenant(tirane.id, (tx) => loadClassView(tx, admin, notMineId))).toBeNull();
  });
});

describe("daily brief", () => {
  it("reports no lessons, no registers and no risk data as empty, not as zero", async () => {
    const v = await viewerOf(tirane, tirane.people.teacher);
    const b = await brief(tirane, v, NOW);
    expect(b.day).toBe("2026-12-09");
    expect(b.classes.length).toBeGreaterThan(0);
    expect(b.lessons).toEqual([]);
    expect(b.pendingRegisters).toEqual([]);
    expect(b.elevated).toEqual([]);
    // A plain seed has no risk scores: the page must say "no risk scores yet" (scored === 0),
    // which is a different state from "nobody is high or critical".
    expect(b.students).toBeGreaterThan(0);
    expect(b.scored).toBe(0);
  });

  it("lists today's lessons in time order and the registers not yet taken", async () => {
    const v = await viewerOf(tirane, tirane.people.teacher);
    const late = await slot(mine.id, WEDNESDAY, "10:00", "10:45");
    const early = await slot(mine.id, WEDNESDAY, "08:00", "08:45");
    await slot(mine.id, WEDNESDAY + 1); // Thursday: not today
    await slot(notMineId, WEDNESDAY); // not the teacher's class
    await mark(0, early, "present");

    const b = await brief(tirane, v, NOW);
    expect(b.lessons.map((l) => [l.slotId, l.startsAt, l.endsAt])).toEqual([
      [early, "08:00", "08:45"],
      [late, "10:00", "10:45"],
    ]);
    const enrolled = mine.studentIds.length;
    expect(b.lessons[0]).toMatchObject({ recorded: 1, enrolled, register: enrolled === 1 ? "taken" : "partial" });
    expect(b.lessons[1]).toMatchObject({ recorded: 0, register: "not_taken" });
    expect(b.pendingRegisters.map((l) => l.slotId)).toContain(late);
  });

  it("flags only high and critical students from their latest score, worst first", async () => {
    const v = await viewerOf(tirane, tirane.people.teacher);
    const [a, b, c] = mine.studentIds;
    await score(a!, "critical", 80, new Date(NOW.getTime() - 86_400_000));
    await score(a!, "low", 10); // latest wins: no longer elevated
    if (b) await score(b, "high", 60);
    if (c) await score(c, "moderate", 40);
    const r = await brief(tirane, v, NOW);
    expect(r.elevated.map((s) => s.id)).toEqual(b ? [b] : []);
    expect(r.elevated[0]?.classes.map((x) => x.id) ?? [mine.id]).toContain(mine.id);
    expect(r.scored).toBeGreaterThanOrEqual(c ? 3 : 1);
  });

  it("uses the school's own calendar day and ISO weekday", () => {
    // 23:30 UTC on Tuesday is already Wednesday 03:30 in Dubai; 22:30 UTC is still Tuesday 23:30 in Tirane (UTC+1 in winter).
    expect(schoolDay(new Date("2026-12-08T23:30:00Z"), "Asia/Dubai")).toEqual({ date: new Date("2026-12-09T00:00:00Z"), isoWeekday: 3 });
    expect(schoolDay(new Date("2026-12-08T22:30:00Z"), "Europe/Tirane")).toEqual({ date: new Date("2026-12-08T00:00:00Z"), isoWeekday: 2 });
    expect(schoolDay(new Date("2026-12-13T12:00:00Z"), "UTC").isoWeekday).toBe(7);
    expect([registerState(0, 0), registerState(0, 5), registerState(2, 5), registerState(5, 5)]).toEqual(["no_students", "not_taken", "partial", "taken"]);
  });
});

describe("class view", () => {
  it("shows unscored students and students with no attendance as no data, and rates the rest", async () => {
    const v = await viewerOf(tirane, tirane.people.teacher);
    const [a] = mine.studentIds;
    await score(a!, "high", 62);
    await mark(0, null, "present", new Date("2026-12-01T00:00:00Z"));
    await mark(0, null, "late", new Date("2026-12-02T00:00:00Z"));
    await mark(0, null, "absent", new Date("2026-12-03T00:00:00Z"));
    await mark(0, null, "excused", new Date("2026-12-04T00:00:00Z"));
    const view = (await withTenant(tirane.id, (tx) => loadClassView(tx, v, mine.id)))!;
    const row = view.roster.find((r) => r.id === a)!;
    expect(row).toMatchObject({ band: "high", score: 62, attendanceRate: 50, attendanceRecorded: 4 });
    for (const other of view.roster.filter((r) => r.id !== a)) {
      expect(other.attendanceRate).toBeNull();
      expect(other.attendanceRecorded).toBe(0);
      if (!other.band) expect(other.score).toBeNull();
    }
  });

  it("has every teacher-console message in sq/en/ar", () => {
    const keys = (o: unknown, p = ""): string[] => (o && typeof o === "object" ? Object.entries(o).flatMap(([k, x]) => keys(x, `${p}${k}.`)) : [p]);
    expect(keys(sq.teacher)).toEqual(keys(en.teacher));
    expect(keys(ar.teacher)).toEqual(keys(en.teacher));
    for (const m of [en, sq, ar]) expect(m.nav.brief).toBeTruthy();
  });
});
