/**
 * Teacher console: the daily brief (today's lessons, registers not yet taken, students in
 * one's classes whose risk band is elevated) and the class view (roster with each student's
 * latest risk band and attendance rate in that class).
 *
 * Every function takes a TenantTx from withTenant, so RLS bounds it to one school. A viewer
 * only ever sees the sections they teach (a teacher_assignment on the section, or on the whole
 * course) — `tenant.manage` does not widen this: the console is "my classes", not the school.
 * No assignment or submission data here: that slice is not built yet.
 */
import { attendanceRate, type Prisma, type TenantTx } from "@ssos/db";

import type { Viewer } from "./access";
import { tenantTimeZone } from "./assignments";
import type { Band } from "./success-view";

/** Bands the brief surfaces. Moderate is watched in the inbox, not flagged on a teacher's morning. */
export const ELEVATED_BANDS: readonly Band[] = ["high", "critical"];

/** The console lists the viewer's own classes: needs roster access and teaching rights (permission keys, not role names). */
export function canOpenTeacherConsole(viewer: Viewer): boolean {
  return viewer.permissions.has("roster.read") && viewer.permissions.has("assignment.manage");
}

/** Whether the overview should hand this viewer straight to the brief (teachers, not school admins). */
export function briefIsHome(viewer: Viewer): boolean {
  return canOpenTeacherConsole(viewer) && !viewer.permissions.has("tenant.manage");
}

function mySectionsWhere(viewer: Viewer): Prisma.ClassSectionWhereInput {
  if (!canOpenTeacherConsole(viewer)) return { id: { in: [] } };
  return {
    course: { academicYear: { isCurrent: true } },
    OR: [
      { teacherAssignments: { some: { teacherPersonId: viewer.personId } } },
      { course: { teacherAssignments: { some: { teacherPersonId: viewer.personId, classSectionId: null } } } },
    ],
  };
}

export interface MyClass {
  id: string;
  name: string;
  code: string;
  courseName: string;
  studentCount: number;
}

export async function listMyClasses(tx: TenantTx, viewer: Viewer): Promise<MyClass[]> {
  const rows = await tx.classSection.findMany({
    where: mySectionsWhere(viewer),
    select: { id: true, name: true, code: true, course: { select: { name: true } }, _count: { select: { enrollments: { where: { status: "active" } } } } },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  return rows.map((r) => ({ id: r.id, name: r.name, code: r.code, courseName: r.course.name, studentCount: r._count.enrollments }));
}

/** The school's calendar day at `now`: the DATE value (UTC midnight) and its ISO weekday (1 = Monday). */
export function schoolDay(now: Date, timeZone: string): { date: Date; isoWeekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const date = new Date(Date.UTC(n("year"), n("month") - 1, n("day")));
  const dow = date.getUTCDay();
  return { date, isoWeekday: dow === 0 ? 7 : dow };
}

/** A TIME column value -> "HH:MM". */
export function clockTime(t: Date): string {
  return t.toISOString().slice(11, 16);
}

export type RegisterState = "taken" | "partial" | "not_taken" | "no_students";

export function registerState(recorded: number, enrolled: number): RegisterState {
  if (enrolled === 0) return "no_students";
  if (recorded === 0) return "not_taken";
  return recorded >= enrolled ? "taken" : "partial";
}

export interface BriefLesson {
  slotId: string;
  classId: string;
  className: string;
  courseName: string;
  room: string | null;
  startsAt: string;
  endsAt: string;
  enrolled: number;
  recorded: number;
  register: RegisterState;
}

export interface ElevatedStudent {
  id: string;
  name: string;
  band: Band;
  score: number;
  classes: { id: string; name: string }[];
}

export interface DailyBrief {
  /** "YYYY-MM-DD" in the school's time zone. */
  day: string;
  classes: MyClass[];
  lessons: BriefLesson[];
  /** Lessons today whose register is not (fully) taken. */
  pendingRegisters: BriefLesson[];
  elevated: ElevatedStudent[];
  /** Students in the viewer's classes, and how many of them have any risk score at all. */
  students: number;
  scored: number;
}

interface LatestRisk {
  band: Band;
  score: number;
}

/** Latest risk score per student (history is kept; latest = max computed_at). Students never scored are absent. */
async function latestRisk(tx: TenantTx, studentIds: string[]): Promise<Map<string, LatestRisk>> {
  if (studentIds.length === 0) return new Map();
  const rows = await tx.riskScore.findMany({
    where: { studentPersonId: { in: studentIds } },
    orderBy: [{ studentPersonId: "asc" }, { computedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    distinct: ["studentPersonId"],
    select: { studentPersonId: true, band: true, score: true },
  });
  return new Map(rows.map((r) => [r.studentPersonId, { band: r.band as Band, score: Number(r.score) }]));
}

export async function loadDailyBrief(tx: TenantTx, viewer: Viewer, args: { tenantId: string; now?: Date }): Promise<DailyBrief> {
  const classes = await listMyClasses(tx, viewer);
  const { date, isoWeekday } = schoolDay(args.now ?? new Date(), await tenantTimeZone(tx, args.tenantId));
  const day = date.toISOString().slice(0, 10);
  const classIds = classes.map((c) => c.id);
  if (classIds.length === 0) return { day, classes, lessons: [], pendingRegisters: [], elevated: [], students: 0, scored: 0 };
  const byId = new Map(classes.map((c) => [c.id, c]));

  const slots = await tx.timetableSlot.findMany({
    where: {
      classSectionId: { in: classIds },
      dayOfWeek: isoWeekday,
      AND: [
        { OR: [{ termId: null }, { term: { startsOn: { lte: date }, endsOn: { gte: date } } }] },
        // A slot taught by a named teacher belongs to that teacher; an unattributed slot to every teacher of the class.
        { OR: [{ teacherAssignmentId: null }, { teacherAssignment: { teacherPersonId: viewer.personId } }] },
      ],
    },
    select: { id: true, classSectionId: true, room: true, startsAt: true, endsAt: true },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
  });
  const recordedBySlot = new Map<string, number>();
  if (slots.length > 0) {
    const counts = await tx.attendanceEvent.groupBy({
      by: ["timetableSlotId"],
      where: { date, timetableSlotId: { in: slots.map((s) => s.id) } },
      _count: { _all: true },
    });
    for (const c of counts) if (c.timetableSlotId) recordedBySlot.set(c.timetableSlotId, c._count._all);
  }
  const lessons: BriefLesson[] = slots.map((s) => {
    const cls = byId.get(s.classSectionId)!;
    const recorded = recordedBySlot.get(s.id) ?? 0;
    return {
      slotId: s.id,
      classId: cls.id,
      className: cls.name,
      courseName: cls.courseName,
      room: s.room,
      startsAt: clockTime(s.startsAt),
      endsAt: clockTime(s.endsAt),
      enrolled: cls.studentCount,
      recorded,
      register: registerState(recorded, cls.studentCount),
    };
  });

  const enrollments = await tx.enrollment.findMany({
    where: { classSectionId: { in: classIds }, status: "active" },
    select: { studentPersonId: true, classSectionId: true, student: { select: { displayName: true } } },
  });
  const students = new Map<string, { name: string; classes: { id: string; name: string }[] }>();
  for (const e of enrollments) {
    const s = students.get(e.studentPersonId) ?? { name: e.student.displayName, classes: [] };
    s.classes.push({ id: e.classSectionId, name: byId.get(e.classSectionId)!.name });
    students.set(e.studentPersonId, s);
  }
  const risk = await latestRisk(tx, [...students.keys()]);
  const elevated: ElevatedStudent[] = [];
  for (const [id, r] of risk) {
    if (!ELEVATED_BANDS.includes(r.band)) continue;
    const s = students.get(id)!;
    elevated.push({ id, name: s.name, band: r.band, score: r.score, classes: s.classes.sort((a, b) => a.name.localeCompare(b.name)) });
  }
  elevated.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  return {
    day,
    classes,
    lessons,
    pendingRegisters: lessons.filter((l) => l.register === "not_taken" || l.register === "partial"),
    elevated,
    students: students.size,
    scored: risk.size,
  };
}

export interface ClassRosterRow {
  id: string;
  name: string;
  externalRef: string | null;
  /** null = never scored (shown as "not scored yet", never as low). */
  band: Band | null;
  score: number | null;
  /** 0..100 for this class, same formula as the attendance_rate view; null = nothing recorded. */
  attendanceRate: number | null;
  attendanceRecorded: number;
}

export interface ClassView {
  id: string;
  name: string;
  code: string;
  courseName: string;
  roster: ClassRosterRow[];
}

/** One of the viewer's own classes with its roster, or null when it is not theirs (the page 404s). */
export async function loadClassView(tx: TenantTx, viewer: Viewer, classId: string): Promise<ClassView | null> {
  if (!UUID_RE.test(classId)) return null;
  const cls = await tx.classSection.findFirst({
    where: { AND: [{ id: classId }, mySectionsWhere(viewer)] },
    select: { id: true, name: true, code: true, course: { select: { name: true } } },
  });
  if (!cls) return null;
  const enrollments = await tx.enrollment.findMany({
    where: { classSectionId: cls.id, status: "active" },
    select: { id: true, studentPersonId: true, student: { select: { displayName: true, externalRef: true, familyName: true, givenName: true } } },
    orderBy: [{ student: { familyName: "asc" } }, { student: { givenName: "asc" } }, { id: "asc" }],
  });
  const risk = await latestRisk(tx, enrollments.map((e) => e.studentPersonId));
  const counts = enrollments.length
    ? await tx.attendanceEvent.groupBy({ by: ["enrollmentId", "status"], where: { enrollmentId: { in: enrollments.map((e) => e.id) } }, _count: { _all: true } })
    : [];
  const tally = new Map<string, { present: number; late: number; absent: number; excused: number }>();
  for (const c of counts) {
    const t = tally.get(c.enrollmentId) ?? { present: 0, late: 0, absent: 0, excused: 0 };
    t[c.status] += c._count._all;
    tally.set(c.enrollmentId, t);
  }
  return {
    id: cls.id,
    name: cls.name,
    code: cls.code,
    courseName: cls.course.name,
    roster: enrollments.map((e) => {
      const r = risk.get(e.studentPersonId);
      const t = tally.get(e.id) ?? { present: 0, late: 0, absent: 0, excused: 0 };
      return {
        id: e.studentPersonId,
        name: e.student.displayName,
        externalRef: e.student.externalRef,
        band: r?.band ?? null,
        score: r?.score ?? null,
        attendanceRate: attendanceRate(t),
        attendanceRecorded: t.present + t.late + t.absent + t.excused,
      };
    }),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
