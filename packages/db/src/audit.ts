/**
 * The audit trail: ONE helper every user-facing tenant mutation calls, inside the
 * mutation's own transaction, so the audit row commits or rolls back with the change.
 *
 * It is separate from `event`: an event is the domain timeline (what happened to a
 * student, consumed by the engine and its jobs); an audit row is the accountability
 * record (who changed what, from where, in which request, before -> after). A mutation
 * that writes an event still writes exactly one, and one audit row beside it.
 *
 * audit_log is append-only for every role (docs/adr/0002-audit-log-append-only.md).
 */
import { isIP } from "node:net";

import { Prisma, type PrismaClient } from "@prisma/client";

import type { Db } from "./success-common";

/** Where the change came from. Both fields are optional: a test or script has neither. */
export interface AuditRequest {
  /** Client address. Stored only when it parses as IPv4/IPv6; anything else becomes null. */
  ip?: string | null;
  /** Request correlation id (x-request-id, or one minted for the action). */
  requestId?: string | null;
}

/**
 * Who caused the change. "user" is a person acting through the app; "job" is a background
 * job or a recompute it runs; "system" is a script, seed or migration. A job has no person,
 * so its actor stays null and this column is what tells it apart from a request.
 */
export type AuditSource = "user" | "job" | "system";

/** Where a mutation came from: the kind of caller, plus the request context when there is one. */
export interface AuditOrigin {
  source: AuditSource;
  request?: AuditRequest | null;
  /** The person whose request caused the work (a user-triggered recompute); null for a job. */
  actorPersonId?: string | null;
  actorUserId?: string | null;
}

export interface AuditEntry {
  tenantId: string;
  actorPersonId?: string | null;
  actorUserId?: string | null;
  /** Default "user" (a person's request). */
  source?: AuditSource;
  /** Dotted verb, e.g. "action_card.approved", "join_claim.submitted". */
  action: string;
  entityType: string;
  entityId?: string | null;
  /** State before the change; null when the entity did not exist. */
  before: Prisma.InputJsonValue | null;
  /** State after the change. */
  after: Prisma.InputJsonValue | null;
  request?: AuditRequest | null;
}

const REQUEST_ID_MAX = 128;

/** A well-formed client address, or null (an unparseable header never fails the mutation). */
export function auditIp(raw: string | null | undefined): string | null {
  const ip = raw?.trim();
  return ip && isIP(ip) ? ip : null;
}

/** A printable request id, at most 128 characters, or null. */
export function auditRequestId(raw: string | null | undefined): string | null {
  const id = raw?.trim();
  return id && /^[\x21-\x7e]+$/.test(id) ? id.slice(0, REQUEST_ID_MAX) : null;
}

const json = (v: Prisma.InputJsonValue | null) => (v === null ? Prisma.DbNull : v);

/**
 * Write one audit row in the caller's transaction. Pass the same `tx` the mutation uses
 * (withTenant's on the app role, so RLS checks the tenant). Returns the row id.
 */
export async function recordAudit(tx: Db | PrismaClient, entry: AuditEntry): Promise<string> {
  const row = await tx.auditLog.create({
    data: {
      tenantId: entry.tenantId,
      actorPersonId: entry.actorPersonId ?? null,
      actorUserId: entry.actorUserId ?? null,
      source: entry.source ?? "user",
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      before: json(entry.before),
      after: json(entry.after),
      ip: auditIp(entry.request?.ip),
      requestId: auditRequestId(entry.request?.requestId),
    },
    select: { id: true },
  });
  return row.id;
}
