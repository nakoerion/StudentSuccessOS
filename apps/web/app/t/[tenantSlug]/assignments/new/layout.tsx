import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { canManageAssignments } from "../../../../../lib/assignments";
import { requireTenant } from "../../../../../lib/session";

/** Only those who may set assignments reach the form; everyone else gets a real 404. */
export default async function NewAssignmentLayout({ children, params }: { children: ReactNode; params: Promise<{ tenantSlug: string }> }) {
  const { viewer } = await requireTenant((await params).tenantSlug);
  if (!canManageAssignments(viewer)) notFound();
  return children;
}
