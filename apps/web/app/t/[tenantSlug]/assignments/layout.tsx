import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { canOpenAssignments } from "../../../../lib/assignments";
import { requireTenant } from "../../../../lib/session";

/**
 * The authorisation boundary sits here, above every loading skeleton under /assignments:
 * anyone who can neither set nor receive assignments gets a real 404 before anything streams.
 */
export default async function AssignmentsLayout({ children, params }: { children: ReactNode; params: Promise<{ tenantSlug: string }> }) {
  const { viewer } = await requireTenant((await params).tenantSlug);
  if (!canOpenAssignments(viewer)) notFound();
  return children;
}
