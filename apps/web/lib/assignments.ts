/**
 * Assignments, first part: a teacher sets an assignment for a class they teach (title,
 * instructions, due date) and the students enrolled in that class see it and open it.
 *
 * Every function takes a TenantTx from withTenant, so RLS bounds it to one school; the
 * role rules (who may set, who may see which class) are enforced here, by permission key
 * and by the teaching / enrolment rows — never by role name or country.
 * Not yet here: submissions, drafts, and the per-assignment tutor policy (ai_policy keeps its
 * column default until the tutor is wired to it).
 */
import { type AuditRequest, type Prisma, recordAudit, type TenantTx } from "@ssos/db";

import type { Viewer } from "./access";

export const TITLE_MAX = 200;
export const INSTRUCTIONS_MAX = 5000;

/** Set assignments: seeded for teacher and admin. */
export function canManageAssignments(viewer: Viewer): boolean {
  return viewer.permissions.has("assignment.manage");
}

/** See one's own class assignments: seeded for student. */
export function canReadOwnAssignments(viewer: Viewer): boolean {
  return viewer.permissions.has("assignment.read_own");
}

export function canOpenAssignments(viewer: Viewer): boolean {
  return canManageAssignments(viewer) || canReadOwnAssignments(viewer);
}

export interface TeachableSection {
  id: string;
  name: string;
  code: string;
}

/**
 * Sections in the current year the viewer may set work for: the ones they teach (a
 * teacher_assignment on the section, or on the whole course), or every section with
 * `tenant.manage`.
 */
function teachableWhere(viewer: Viewer): Prisma.ClassSectionWhereInput {
  const inYear: Prisma.ClassSectionWhereInput = { course: { academicYear: { isCurrent: true } } };
  if (!canManageAssignments(viewer)) return { id: { in: [] } };
  if (viewer.permissions.has("tenant.manage")) return inYear;
  return {
    ...inYear,
    OR: [
      { teacherAssignments: { some: { teacherPersonId: viewer.personId } } },
      { course: { teacherAssignments: { some: { teacherPersonId: viewer.personId, classSectionId: null } } } },
    ],
  };
}

export async function listTeachableSections(tx: TenantTx, viewer: Viewer): Promise<TeachableSection[]> {
  return tx.classSection.findMany({
    where: teachableWhere(viewer),
    select: { id: true, name: true, code: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
}

/** Which assignments a viewer may see: their teaching sections, or their own enrolments (published only). */
function visibleWhere(viewer: Viewer): Prisma.AssignmentWhereInput {
  const or: Prisma.AssignmentWhereInput[] = [];
  if (canManageAssignments(viewer)) or.push({ classSection: teachableWhere(viewer) });
  if (canReadOwnAssignments(viewer)) {
    or.push({
      publishedAt: { not: null },
      classSection: { enrollments: { some: { studentPersonId: viewer.personId, status: "active" } } },
    });
  }
  return or.length ? { OR: or } : { id: { in: [] } };
}

export interface AssignmentSummary {
  id: string;
  title: string;
  dueAt: Date | null;
  sectionId: string;
  sectionName: string;
}

export interface AssignmentDetail extends AssignmentSummary {
  instructions: string | null;
  setBy: string | null;
  createdAt: Date;
}

const summarySelect = {
  id: true,
  title: true,
  dueAt: true,
  classSection: { select: { id: true, name: true } },
} satisfies Prisma.AssignmentSelect;

/** Soonest due first; assignments without a due date last. */
export async function listAssignments(tx: TenantTx, viewer: Viewer): Promise<AssignmentSummary[]> {
  const rows = await tx.assignment.findMany({
    where: visibleWhere(viewer),
    select: summarySelect,
    orderBy: [{ dueAt: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map((r) => ({ id: r.id, title: r.title, dueAt: r.dueAt, sectionId: r.classSection.id, sectionName: r.classSection.name }));
}

/** One assignment, or null when it does not exist in this school or the viewer may not see it. */
export async function getAssignment(tx: TenantTx, viewer: Viewer, id: string): Promise<AssignmentDetail | null> {
  if (!UUID_RE.test(id)) return null;
  const r = await tx.assignment.findFirst({
    where: { AND: [{ id }, visibleWhere(viewer)] },
    select: { ...summarySelect, instructions: true, createdAt: true, createdBy: { select: { displayName: true } } },
  });
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    dueAt: r.dueAt,
    sectionId: r.classSection.id,
    sectionName: r.classSection.name,
    instructions: r.instructions,
    setBy: r.createdBy?.displayName ?? null,
    createdAt: r.createdAt,
  };
}

export type AssignmentErrorCode = "forbidden" | "section_not_found" | "title_required" | "title_too_long" | "instructions_too_long" | "due_invalid" | "due_in_past";

export class AssignmentError extends Error {
  constructor(readonly code: AssignmentErrorCode) {
    super(code);
  }
}

export interface CreateAssignmentInput {
  tenantId: string;
  viewer: Viewer;
  actorUserId: string | null;
  classSectionId: string;
  title: string;
  instructions?: string | null;
  dueAt: Date;
  /** Client address and request id for the audit row. */
  request?: AuditRequest | null;
  now?: Date;
}

/**
 * Create and publish an assignment for one class. The section must be one the viewer
 * teaches (or any, with tenant.manage). Writes exactly one `event` row in the same transaction.
 */
export async function createAssignment(tx: TenantTx, input: CreateAssignmentInput): Promise<{ id: string }> {
  if (!canManageAssignments(input.viewer)) throw new AssignmentError("forbidden");
  const title = input.title.trim();
  if (!title) throw new AssignmentError("title_required");
  if (title.length > TITLE_MAX) throw new AssignmentError("title_too_long");
  const instructions = input.instructions?.trim() || null;
  if (instructions && instructions.length > INSTRUCTIONS_MAX) throw new AssignmentError("instructions_too_long");
  if (!(input.dueAt instanceof Date) || Number.isNaN(input.dueAt.getTime())) throw new AssignmentError("due_invalid");
  const now = input.now ?? new Date();
  if (input.dueAt.getTime() <= now.getTime()) throw new AssignmentError("due_in_past");
  if (!UUID_RE.test(input.classSectionId)) throw new AssignmentError("section_not_found");

  const section = await tx.classSection.findFirst({ where: { AND: [{ id: input.classSectionId }, teachableWhere(input.viewer)] }, select: { id: true } });
  if (!section) throw new AssignmentError("section_not_found");

  const created = await tx.assignment.create({
    data: {
      tenantId: input.tenantId,
      classSectionId: section.id,
      createdByPersonId: input.viewer.personId,
      title,
      instructions,
      dueAt: input.dueAt,
      publishedAt: now,
    },
    select: { id: true },
  });
  await tx.event.create({
    data: {
      tenantId: input.tenantId,
      actorPersonId: input.viewer.personId,
      actorUserId: input.actorUserId,
      type: "assignment.created",
      entityType: "assignment",
      entityId: created.id,
      payload: { classSectionId: section.id, dueAt: input.dueAt.toISOString() },
    },
  });
  await recordAudit(tx, {
    tenantId: input.tenantId,
    actorPersonId: input.viewer.personId,
    actorUserId: input.actorUserId,
    action: "assignment.created",
    entityType: "assignment",
    entityId: created.id,
    before: null,
    after: { classSectionId: section.id, title, dueAt: input.dueAt.toISOString(), publishedAt: now.toISOString(), hasInstructions: instructions !== null },
    request: input.request,
  });
  return created;
}

export async function tenantTimeZone(tx: TenantTx, tenantId: string): Promise<string> {
  const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
  return t?.timezone ?? "UTC";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Offset (ms) of `timeZone` from UTC at the instant `utcMs`. */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return wall - Math.floor(utcMs / 1000) * 1000;
}

/**
 * A `<input type="datetime-local">` value ("2026-12-04T23:59") read as wall-clock time in
 * the school's time zone. Null when malformed or not a real calendar date.
 */
export function zonedLocalToUtc(local: string, timeZone: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(wall);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) return null;
  let utc = wall - zoneOffsetMs(wall, timeZone);
  const second = zoneOffsetMs(utc, timeZone);
  if (wall - second !== utc) utc = wall - second;
  return new Date(utc);
}
