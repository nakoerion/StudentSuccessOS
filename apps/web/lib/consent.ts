/**
 * Consent views (S1.2). The gate: a consent subject (permission `consent.subject`, seeded for
 * students) sees the consent screen in place of every school page until the platform purpose
 * is granted — by themself at or above the pack's consent age, or by a guardian below it.
 */
import { type ConsentPurpose, consentState, type ConsentSubject, consentSubject, type PurposeState, type TenantTx } from "@ssos/db";

import type { Viewer } from "./access";

export interface SubjectConsent {
  subject: ConsentSubject;
  state: Record<ConsentPurpose, PurposeState>;
}

export async function loadSubjectConsent(tx: TenantTx, tenantId: string, personId: string): Promise<SubjectConsent> {
  return { subject: await consentSubject(tx, tenantId, personId), state: await consentState(tx, tenantId, personId) };
}

/** The viewer's own consent when they are a consent subject whose platform purpose is off, else null. */
export async function pendingConsentGate(tx: TenantTx, tenantId: string, viewer: Viewer): Promise<SubjectConsent | null> {
  if (!viewer.permissions.has("consent.subject")) return null;
  const own = await loadSubjectConsent(tx, tenantId, viewer.personId);
  return own.state.platform.granted ? null : own;
}

export const canOpenConsent = (viewer: Viewer) => viewer.permissions.has("consent.subject") || viewer.permissions.has("guardianship.read_own");

/** The guardian's linked children (RLS bounds it to this school). */
export async function loadChildrenConsent(tx: TenantTx, tenantId: string, guardianPersonId: string): Promise<SubjectConsent[]> {
  const links = await tx.guardianship.findMany({ where: { guardianPersonId }, select: { studentPersonId: true }, orderBy: { createdAt: "asc" } });
  const out: SubjectConsent[] = [];
  for (const l of links) out.push(await loadSubjectConsent(tx, tenantId, l.studentPersonId));
  return out;
}
