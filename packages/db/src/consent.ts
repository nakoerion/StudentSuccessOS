/**
 * S1.2 — consent at first login (spec Step 1 "Consent", criteria 1.4 and 1.6).
 * Decisions: docs/adr/0003-consent-at-first-login.md.
 *
 * A consent is person x purpose x legal basis x timestamp. Who may decide for a subject comes
 * from the tenant's country pack (`consentAges.dataProcessing.minAge`), never from code: at or
 * above it the subject decides for themself ("consent"); below it — or with no date of birth —
 * only a linked guardian can ("guardian_consent") and the subject's own grant is refused.
 *
 * Every real grant or withdrawal writes one `event` row and one `audit_log` row in the same
 * transaction. A repeat grant (already granted) or repeat withdrawal changes nothing and
 * writes nothing.
 */
import type { PrismaClient } from "@prisma/client";
import { getCountryPack, isCountryCode, type NeedsConfirmation } from "@ssos/country-packs";

import { type AuditRequest, recordAudit } from "./audit";
import { type Db, inTx, isUuid } from "./success-common";

export const CONSENT_PURPOSES = ["platform", "ai_tutoring", "ai_analysis", "messaging", "university_sharing"] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];
export const isConsentPurpose = (v: unknown): v is ConsentPurpose => typeof v === "string" && (CONSENT_PURPOSES as readonly string[]).includes(v);
export type LegalBasis = "consent" | "guardian_consent";

export type ConsentErrorCode = "invalid_purpose" | "unknown_person" | "below_threshold" | "not_guardian" | "subject_decides" | "consent_required";

export class ConsentError extends Error {
  readonly code: ConsentErrorCode;
  constructor(code: ConsentErrorCode, message: string) {
    super(message);
    this.name = "ConsentError";
    this.code = code;
  }
}

export interface ConsentThreshold {
  minAge: number;
  /** Set while the pack still flags the age as unconfirmed — the UI must show it. */
  needsConfirmation: NeedsConfirmation | null;
}

/** The tenant's data-consent age, from its country pack. */
export async function consentThreshold(db: PrismaClient | Db, tenantId: string): Promise<ConsentThreshold> {
  const t = await db.tenant.findUnique({ where: { id: tenantId }, select: { countryPack: { select: { code: true } } } });
  const code = t?.countryPack.code;
  if (!isCountryCode(code)) throw new Error(`tenant ${tenantId} has no known country pack`);
  const rule = getCountryPack(code).consentAges.dataProcessing;
  return { minAge: rule.minAge, needsConfirmation: rule.needsConfirmation ?? null };
}

/** Whole years between a date of birth and `now` (UTC calendar). */
export function ageOn(dateOfBirth: Date, now: Date): number {
  let age = now.getUTCFullYear() - dateOfBirth.getUTCFullYear();
  const m = now.getUTCMonth() - dateOfBirth.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < dateOfBirth.getUTCDate())) age -= 1;
  return age;
}

export interface ConsentSubject {
  personId: string;
  displayName: string;
  /** null when the school has no date of birth: treated as below the threshold. */
  age: number | null;
  selfConsents: boolean;
  threshold: ConsentThreshold;
  guardians: { personId: string; displayName: string }[];
}

export async function consentSubject(db: PrismaClient | Db, tenantId: string, subjectPersonId: string, now = new Date()): Promise<ConsentSubject> {
  const p = isUuid(subjectPersonId)
    ? await db.person.findFirst({
        where: { tenantId, id: subjectPersonId },
        select: { id: true, displayName: true, dateOfBirth: true, guardedBy: { select: { guardian: { select: { id: true, displayName: true } } }, orderBy: { isPrimary: "desc" } } },
      })
    : null;
  if (!p) throw new ConsentError("unknown_person", `person ${subjectPersonId} not found in tenant`);
  const threshold = await consentThreshold(db, tenantId);
  const age = p.dateOfBirth ? ageOn(p.dateOfBirth, now) : null;
  return {
    personId: p.id,
    displayName: p.displayName,
    age,
    selfConsents: age !== null && age >= threshold.minAge,
    threshold,
    guardians: p.guardedBy.map((g) => ({ personId: g.guardian.id, displayName: g.guardian.displayName })),
  };
}

export interface PurposeState {
  granted: boolean;
  grantedAt: Date | null;
  legalBasis: LegalBasis | null;
  grantedByPersonId: string | null;
}

/** Current state of every purpose for one subject (a purpose with no active grant is off). */
export async function consentState(db: PrismaClient | Db, tenantId: string, subjectPersonId: string): Promise<Record<ConsentPurpose, PurposeState>> {
  const rows = await db.consent.findMany({
    where: { tenantId, subjectPersonId, purpose: { in: [...CONSENT_PURPOSES] }, grantedAt: { not: null }, revokedAt: null },
    select: { purpose: true, grantedAt: true, legalBasis: true, grantedByPersonId: true },
  });
  const out = {} as Record<ConsentPurpose, PurposeState>;
  for (const purpose of CONSENT_PURPOSES) {
    const r = rows.find((x) => x.purpose === purpose);
    out[purpose] = r
      ? { granted: true, grantedAt: r.grantedAt, legalBasis: r.legalBasis as LegalBasis, grantedByPersonId: r.grantedByPersonId }
      : { granted: false, grantedAt: null, legalBasis: null, grantedByPersonId: null };
  }
  return out;
}

export interface SetConsentInput {
  tenantId: string;
  subjectPersonId: string;
  purpose: string;
  /** true = grant, false = withdraw. */
  grant: boolean;
  /** The subject themself, or one of their guardians. */
  actorPersonId: string;
  actorUserId?: string | null;
  request?: AuditRequest | null;
  now?: Date;
}

export interface SetConsentResult {
  granted: boolean;
  /** False for a repeat grant or withdrawal: nothing was written. */
  changed: boolean;
  legalBasis: LegalBasis;
}

/** Grant or withdraw one purpose for one subject. One event + one audit row per real change. */
export function setConsent(db: PrismaClient | Db, input: SetConsentInput): Promise<SetConsentResult> {
  return inTx(db, async (tx) => {
    const { tenantId } = input;
    const now = input.now ?? new Date();
    if (!isConsentPurpose(input.purpose)) throw new ConsentError("invalid_purpose", `purpose must be one of ${CONSENT_PURPOSES.join(", ")}`);
    const purpose = input.purpose;
    const subject = await consentSubject(tx, tenantId, input.subjectPersonId, now);
    let legalBasis: LegalBasis;
    if (input.actorPersonId === subject.personId) {
      if (!subject.selfConsents) throw new ConsentError("below_threshold", `below the data-consent age ${subject.threshold.minAge}: a guardian decides`);
      legalBasis = "consent";
    } else {
      if (!subject.guardians.some((g) => g.personId === input.actorPersonId)) throw new ConsentError("not_guardian", "only the subject or a linked guardian may decide");
      if (subject.selfConsents) throw new ConsentError("subject_decides", `at or above the data-consent age ${subject.threshold.minAge} the subject decides`);
      legalBasis = "guardian_consent";
    }

    // Serialise decisions about one subject; the partial unique index is the backstop.
    await tx.$queryRaw`SELECT id FROM person WHERE tenant_id = ${tenantId}::uuid AND id = ${subject.personId}::uuid FOR UPDATE`;
    const active = await tx.consent.findFirst({ where: { tenantId, subjectPersonId: subject.personId, purpose, grantedAt: { not: null }, revokedAt: null } });
    if (input.grant === Boolean(active)) return { granted: input.grant, changed: false, legalBasis: (active?.legalBasis as LegalBasis | undefined) ?? legalBasis };

    const threshold = { minAge: subject.threshold.minAge, needsConfirmation: subject.threshold.needsConfirmation !== null };
    let entityId: string;
    let before: { granted: boolean; grantedAt?: string; legalBasis?: string; grantedByPersonId?: string | null } = { granted: false };
    if (input.grant) {
      const row = await tx.consent.create({ data: { tenantId, subjectPersonId: subject.personId, grantedByPersonId: input.actorPersonId, purpose, legalBasis, grantedAt: now }, select: { id: true } });
      entityId = row.id;
    } else {
      entityId = active!.id;
      before = { granted: true, grantedAt: active!.grantedAt!.toISOString(), legalBasis: active!.legalBasis, grantedByPersonId: active!.grantedByPersonId };
      await tx.consent.update({ where: { id: active!.id }, data: { revokedAt: now } });
    }
    const type = input.grant ? "consent.granted" : "consent.withdrawn";
    const after = { granted: input.grant, purpose, legalBasis, at: now.toISOString(), byPersonId: input.actorPersonId, subjectAge: subject.age, threshold };
    await tx.event.create({
      data: { tenantId, type, actorPersonId: input.actorPersonId, actorUserId: input.actorUserId ?? null, subjectPersonId: subject.personId, entityType: "consent", entityId, payload: after },
    });
    await recordAudit(tx, {
      tenantId,
      actorPersonId: input.actorPersonId,
      actorUserId: input.actorUserId ?? null,
      action: type,
      entityType: "consent",
      entityId,
      before: { purpose, ...before },
      after,
      request: input.request,
    });
    return { granted: input.grant, changed: true, legalBasis };
  });
}

/** Work that may only run on a person's data with a granted purpose. */
export const CONSENT_GATED_WORK = ["ai_tutoring", "ai_analysis", "messaging"] as const satisfies readonly ConsentPurpose[];
export type ConsentGatedWork = (typeof CONSENT_GATED_WORK)[number];

/**
 * The guard. Refuses AI or messaging work about a person unless both the platform purpose
 * and the work's own purpose are granted right now. Throws ConsentError("consent_required").
 */
export async function requireConsent(db: PrismaClient | Db, input: { tenantId: string; subjectPersonId: string; work: ConsentGatedWork }): Promise<void> {
  if (!(CONSENT_GATED_WORK as readonly string[]).includes(input.work)) throw new ConsentError("invalid_purpose", `not consent-gated work: ${String(input.work)}`);
  if (!isUuid(input.subjectPersonId)) throw new ConsentError("consent_required", "unknown subject");
  const needed: ConsentPurpose[] = ["platform", input.work];
  const n = await db.consent.count({ where: { tenantId: input.tenantId, subjectPersonId: input.subjectPersonId, purpose: { in: needed }, grantedAt: { not: null }, revokedAt: null } });
  if (n < needed.length) throw new ConsentError("consent_required", `${input.work} needs a granted platform and ${input.work} consent`);
}
