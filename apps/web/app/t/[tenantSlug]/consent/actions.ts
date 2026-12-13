"use server";

import { ConsentError, setConsent } from "@ssos/db";
import { revalidatePath } from "next/cache";

import { auditRequest } from "../../../../lib/audit-request";
import { requireTenant } from "../../../../lib/session";

/**
 * Grant or withdraw one purpose for one subject. The service decides who may (the subject at
 * or above the pack's consent age, else a linked guardian) and writes one event + one audit
 * row per real change; the form only names subject, purpose and decision.
 */
export async function setConsentAction(form: FormData): Promise<void> {
  const tenantSlug = String(form.get("tenantSlug") ?? "");
  const { user, membership, viewer, db } = await requireTenant(tenantSlug);
  if (!viewer.permissions.has("consent.manage_own")) return;
  const request = await auditRequest();
  try {
    await db((tx) =>
      setConsent(tx, {
        tenantId: membership.tenantId,
        subjectPersonId: String(form.get("subjectId") ?? ""),
        purpose: String(form.get("purpose") ?? ""),
        grant: form.get("decision") === "grant",
        actorPersonId: membership.personId,
        actorUserId: user.id,
        request,
      }),
    );
  } catch (err) {
    if (!(err instanceof ConsentError)) throw err;
  }
  revalidatePath(`/t/${tenantSlug}`, "layout");
}
