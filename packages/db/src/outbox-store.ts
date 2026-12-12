/**
 * Postgres implementation of the @ssos/comms OutboxStore port, scoped to the tenant of
 * the transaction it is given (use inside `withTenant`, so RLS confines every read and
 * write). Claims are compare-and-set on (state, attempts); the outbox_state_guard
 * trigger independently refuses any illegal lifecycle move.
 */
import type { Channel, OutboxPatch, OutboxRecipient, OutboxRow, OutboxStore } from "@ssos/comms";
import type { ChannelBinding, Outbox, Prisma } from "@prisma/client";

import { type AuditOrigin, recordAudit } from "./audit";
import type { TenantTx } from "./with-tenant";

type Row = Outbox & { channelBinding: ChannelBinding | null };

function asVariables(json: Prisma.JsonValue): Record<string, unknown> {
  return json !== null && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
}

function recipientOf(binding: ChannelBinding | null): OutboxRecipient | null {
  return binding ? { externalId: binding.externalId, optInState: binding.optInState, meta: asVariables(binding.meta) } : null;
}

const OUTBOX_AUDIT_SELECT = {
  tenantId: true,
  state: true,
  attempts: true,
  nextAttemptAt: true,
  lastError: true,
  providerMessageId: true,
  sentAt: true,
  deliveredAt: true,
} satisfies Prisma.OutboxSelect;

function outboxState(r: Prisma.OutboxGetPayload<{ select: typeof OUTBOX_AUDIT_SELECT }>): Prisma.InputJsonObject {
  return {
    state: r.state,
    attempts: r.attempts,
    nextAttemptAt: r.nextAttemptAt.toISOString(),
    lastError: r.lastError,
    providerMessageId: r.providerMessageId,
    sentAt: r.sentAt?.toISOString() ?? null,
    deliveredAt: r.deliveredAt?.toISOString() ?? null,
  };
}

/**
 * `origin` says who moved the row, for the audit trail. Default: source "job" (the dispatcher
 * and the provider webhook run with no person behind them).
 */
export function prismaOutboxStore(tx: TenantTx, origin: AuditOrigin = { source: "job" }): OutboxStore {
  const auditActor = {
    source: origin.source,
    actorPersonId: origin.actorPersonId ?? null,
    actorUserId: origin.actorUserId ?? null,
    request: origin.request ?? null,
  };
  /** Rows addressed to a person rather than a binding use that person's binding on the channel. */
  async function toRow(r: Row): Promise<OutboxRow> {
    let binding = r.channelBinding;
    if (!binding && r.recipientPersonId) {
      const bindings = await tx.channelBinding.findMany({
        where: { personId: r.recipientPersonId, channel: r.channel },
        orderBy: { createdAt: "asc" },
      });
      binding = bindings.find((b) => b.optInState === "opted_in") ?? bindings[0] ?? null;
    }
    return {
      id: r.id,
      channel: r.channel,
      template: r.template,
      locale: r.locale,
      payload: asVariables(r.payload),
      state: r.state,
      attempts: r.attempts,
      maxAttempts: r.maxAttempts,
      nextAttemptAt: r.nextAttemptAt,
      idempotencyKey: r.idempotencyKey,
      recipient: recipientOf(binding),
    };
  }

  return {
    async due(now, limit) {
      const rows = await tx.outbox.findMany({
        where: { state: { in: ["queued", "failed"] }, nextAttemptAt: { lte: now } },
        include: { channelBinding: true },
        orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
        take: limit,
      });
      return Promise.all(rows.map(toRow));
    },

    async transition(id, expected, patch: OutboxPatch) {
      const prev = await tx.outbox.findFirst({ where: { id, state: expected.state, attempts: expected.attempts }, select: OUTBOX_AUDIT_SELECT });
      if (!prev) return false;
      const { count } = await tx.outbox.updateMany({
        where: { id, state: expected.state, attempts: expected.attempts },
        data: {
          state: patch.state,
          ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
          ...(patch.nextAttemptAt ? { nextAttemptAt: patch.nextAttemptAt } : {}),
          ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
          ...(patch.providerMessageId ? { providerMessageId: patch.providerMessageId } : {}),
          ...(patch.sentAt ? { sentAt: patch.sentAt } : {}),
          ...(patch.deliveredAt ? { deliveredAt: patch.deliveredAt } : {}),
        },
      });
      if (count !== 1) return false;
      const next = await tx.outbox.findUniqueOrThrow({ where: { id }, select: OUTBOX_AUDIT_SELECT });
      await recordAudit(tx, {
        ...auditActor,
        tenantId: prev.tenantId,
        action: `outbox.${patch.state}`,
        entityType: "outbox",
        entityId: id,
        before: outboxState(prev),
        after: outboxState(next),
      });
      return true;
    },

    async findByProviderMessageId(channel: Channel, providerMessageId: string) {
      const row = await tx.outbox.findFirst({ where: { channel, providerMessageId }, include: { channelBinding: true } });
      return row ? toRow(row) : null;
    },

    async optOut(channel: Channel, externalId: string, at: Date) {
      const where = { channel, externalId, optInState: { not: "opted_out" as const } };
      const bindings = await tx.channelBinding.findMany({ where, select: { id: true, tenantId: true, personId: true, optInState: true, optedOutAt: true } });
      let count = 0;
      // One audit row per binding that actually changed (a repeat opt-out changes nothing and writes nothing).
      for (const b of bindings) {
        const r = await tx.channelBinding.updateMany({ where: { ...where, id: b.id }, data: { optInState: "opted_out", optedOutAt: at } });
        if (r.count !== 1) continue;
        count++;
        await recordAudit(tx, {
          ...auditActor,
          tenantId: b.tenantId,
          action: "channel_binding.opted_out",
          entityType: "channel_binding",
          entityId: b.id,
          before: { channel, personId: b.personId, optInState: b.optInState, optedOutAt: b.optedOutAt?.toISOString() ?? null },
          after: { channel, personId: b.personId, optInState: "opted_out", optedOutAt: at.toISOString() },
        });
      }
      return count;
    },
  };
}
