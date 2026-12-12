-- S1.1 part 2: an audit row says WHO kind of caller made the change.
-- See docs/adr/0002-audit-log-append-only.md.
--
-- A job has no actor person or auth user (it runs as ssos_owner with no request), so
-- actor_person_id and actor_user_id alone cannot tell a scheduled recompute from a script.
-- `source` records the kind of caller; existing rows are requests, hence the default.
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'user';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_log_source_check') THEN
    ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_source_check" CHECK ("source" IN ('user', 'job', 'system'));
  END IF;
END $$;
