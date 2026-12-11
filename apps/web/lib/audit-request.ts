/**
 * The request half of an audit row: client address and request id, read from the incoming
 * request's headers in a server action. Validation (well-formed IP, printable id) happens
 * in recordAudit, so a strange header can never fail the mutation.
 */
import { randomUUID } from "node:crypto";

import type { AuditRequest } from "@ssos/db";
import { headers } from "next/headers";

/** First hop of x-forwarded-for (the client as the edge proxy saw it), else x-real-ip. */
export function auditRequestFrom(h: Pick<Headers, "get">): AuditRequest {
  const forwarded = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return {
    ip: forwarded || h.get("x-real-ip")?.trim() || null,
    requestId: h.get("x-request-id")?.trim() || h.get("x-vercel-id")?.trim() || randomUUID(),
  };
}

export async function auditRequest(): Promise<AuditRequest> {
  return auditRequestFrom(await headers());
}
