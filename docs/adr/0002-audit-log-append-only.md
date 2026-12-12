# ADR 0002 — audit_log is append-only: grants for the app, a trigger for everyone

Status: proposed · Date: 2026-12-11

## Context
S1.1 asks for an immutable audit row for every user-facing change. `audit_log` existed since the
first migration but nothing wrote it, and `ssos_app` held SELECT, INSERT, UPDATE, DELETE on it
like any read_write table. `ssos_owner` owns the table and bypasses RLS, so privileges alone can
never stop it: a table owner can always grant itself back whatever is revoked.

`event` and `audit_log` answer different questions. `event` is the domain timeline the success
engine and its jobs consume (one row per mutation, already enforced). `audit_log` is the
accountability record: who acted, on what, from which address and request, state before -> after.
They stay separate tables and a mutation writes exactly one of each.

## Decision
1. **One writer.** `recordAudit(tx, entry)` in `packages/db/src/audit.ts` writes actor (person and
   auth user), action, entity, `before`/`after` JSON, `ip` (inet, null when the header does not
   parse), `request_id` and `tenant_id`. It takes the mutation's own transaction, so the audit row
   commits or rolls back with the change. The four user-facing tenant writers call it:
   `decideCardAction`, `decideClaimAction`, `submitCodeAction` (invitation acceptance) and
   `claimRoleAction`. Jobs and the remaining entry points follow in the next PR; until then they are
   named in `apps/web/test/audit-coverage.test.ts`, which fails on any new unlisted mutation.
2. **App role: grants.** `rls/tables.ts` marks `AuditLog` `access: "append_only"`, so the generated
   RLS migration grants `ssos_app` only SELECT, INSERT. UPDATE/DELETE fail with "permission denied"
   before any trigger runs. The tenant policy is the same single template as every other table.
3. **Every role: a trigger.** `audit_log_append_only()` (migration `20261211000000`) raises on
   UPDATE, DELETE and TRUNCATE — for the owner too. The single exception is a DELETE whose tenant
   row no longer exists: that is the `ON DELETE CASCADE` from deleting the whole tenant (tenant
   erasure, and the demo seed's rebuild). An audit row therefore never changes, and leaves only
   together with its school.
4. **Actor by value.** The `(tenant_id, actor_person_id) -> person` foreign key is dropped. With
   NO ACTION it would block deleting a person who ever acted; with SET NULL it would rewrite the
   audit row. The id is kept as a plain value so the record outlives the person.
5. **`updated_at` stays.** Every table in the schema carries `created_at`/`updated_at` and tooling
   and reviews rely on that uniformity. On this table it is harmless: with UPDATE impossible it is
   always equal to `created_at`. Dropping it would buy nothing and make this one table the exception.

## Consequences
- Tests can no longer clean up audit rows; rows written by tests on the demo tenants stay until the
  next `pnpm db:seed`, which deletes and rebuilds those tenants (allowed by the cascade exception).
- A schema change to `audit_log` (ALTER TABLE) is still possible for the owner; that is a migration,
  reviewed in a PR, not a data edit.
- Correcting a wrong audit row means appending a new row, never editing the old one.
- No viewer yet: the rows are readable by the tenant's app role (RLS) and by the owner.

## Amendment — S1.1 part 2 (jobs and services)
Part 2 routed every remaining tenant writer through `recordAudit`; the not-yet-audited list in
`apps/web/test/audit-coverage.test.ts` is empty. What it decided:
1. **`audit_log.source` (`user|job|system`, migration `20261212000000`).** Jobs write
   `source: "job"` and no actor: a job has no person behind it, and the column, not a null actor,
   is what tells it apart from a request. A recompute a person's request triggers (a risk-model
   config change) carries that request's origin and says `source: "user"`. Scripts and the seed
   write `"system"`. The outbox store defaults to `"job"` (the dispatcher and provider webhooks).
2. **`relay_cursor` is unaudited.** It is infrastructure: the relay only moves its cursor, and every
   event it publishes was audited where it was written.
3. **Tenantless `user_account` provisioning is unaudited.** Sign-in may create or stamp the global
   account, which belongs to no tenant; `audit_log` is tenant-owned. The first tenant write that
   follows (a claim or invitation acceptance) is audited.
4. **A setup-wizard run is one row** (`setup_wizard.run`, entity the academic year, source
   `"system"` by default), not one per entity it creates. `before` is the year's totals before the
   run (null when the run created the year), `after` the totals plus what this run created. A
   rerun that creates nothing still writes its one row.
5. **A timetable CSV import is one row per slot created** (`timetable_slot.created`, before null),
   never one per cell, and none for a rejected row. A single `createTimetableSlot` writes the same row.
6. **Outbox moves are audited per change**: `outbox.<state>` for each successful
   `transition` (before/after: state, attempts, timestamps, last error) and
   `channel_binding.opted_out` for each binding an opt-out actually changes. A lost
   compare-and-set or a repeat opt-out changes nothing and writes nothing.
