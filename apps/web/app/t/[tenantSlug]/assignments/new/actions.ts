"use server";

import { redirect } from "next/navigation";

import { AssignmentError, type AssignmentErrorCode, canManageAssignments, createAssignment, tenantTimeZone, zonedLocalToUtc } from "../../../../../lib/assignments";
import { auditRequest } from "../../../../../lib/audit-request";
import { requireTenant } from "../../../../../lib/session";

export type NewAssignmentState = { error: AssignmentErrorCode | "unexpected" | null; values?: Record<string, string> };

/**
 * Set an assignment. The permission and the section are re-checked in the service (inside
 * withTenant, so RLS bounds the section to this school); on success, open the new assignment.
 * The service writes one event and one audit row (with this request's address and id).
 */
export async function createAssignmentAction(tenantSlug: string, _prev: NewAssignmentState, form: FormData): Promise<NewAssignmentState> {
  const values = {
    classSectionId: String(form.get("classSectionId") ?? ""),
    title: String(form.get("title") ?? ""),
    instructions: String(form.get("instructions") ?? ""),
    dueAt: String(form.get("dueAt") ?? ""),
  };
  const { user, membership, viewer, db } = await requireTenant(tenantSlug);
  if (!canManageAssignments(viewer)) return { error: "forbidden", values };
  const request = await auditRequest();
  let id: string;
  try {
    id = await db(async (tx) => {
      const tz = await tenantTimeZone(tx, membership.tenantId);
      const dueAt = zonedLocalToUtc(values.dueAt, tz);
      if (!dueAt) throw new AssignmentError("due_invalid");
      const created = await createAssignment(tx, {
        tenantId: membership.tenantId,
        viewer,
        actorUserId: user.id,
        classSectionId: values.classSectionId,
        title: values.title,
        instructions: values.instructions,
        dueAt,
        request,
      });
      return created.id;
    });
  } catch (err) {
    if (err instanceof AssignmentError) return { error: err.code, values };
    console.error("createAssignmentAction failed", err);
    return { error: "unexpected", values };
  }
  redirect(`/t/${tenantSlug}/assignments/${id}`);
}
