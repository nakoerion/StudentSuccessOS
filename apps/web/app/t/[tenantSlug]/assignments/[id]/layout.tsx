import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { getAssignment } from "../../../../../lib/assignments";
import { requireTenant } from "../../../../../lib/session";

/**
 * Visibility is checked here, above the detail skeleton: an assignment from another school,
 * another class, or a malformed id is a real 404, never a skeleton first.
 */
export default async function AssignmentLayout({ children, params }: { children: ReactNode; params: Promise<{ tenantSlug: string; id: string }> }) {
  const { tenantSlug, id } = await params;
  const { viewer, db } = await requireTenant(tenantSlug);
  if (!(await db((tx) => getAssignment(tx, viewer, id)))) notFound();
  return children;
}
