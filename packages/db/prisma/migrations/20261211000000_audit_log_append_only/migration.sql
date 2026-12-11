-- S1.1: audit_log becomes the immutable record of user-facing changes.
-- See docs/adr/0002-audit-log-append-only.md.

-- Shape: before/after state, client address and request id replace the unused `data`
-- column (only the demo seed's own "tenant.seeded" row ever used it; the seed rewrites it).
ALTER TABLE "audit_log" DROP COLUMN IF EXISTS "data";
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "before" JSONB;
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "after" JSONB;
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "ip" INET;
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "request_id" TEXT;
CREATE INDEX IF NOT EXISTS "audit_log_tenant_id_created_at_idx" ON "audit_log"("tenant_id", "created_at");

-- The actor is recorded by value: a foreign key would either block deleting the person
-- (NO ACTION) or rewrite the audit row (SET NULL), and the row must do neither.
ALTER TABLE "audit_log" DROP CONSTRAINT IF EXISTS "audit_log_tenant_id_actor_person_id_fkey";

-- Append-only for EVERY role, including the owner (which bypasses RLS and owns the table,
-- so grants alone cannot stop it). The app role additionally has no UPDATE/DELETE grant
-- (rls/tables.ts access "append_only"), so it fails earlier with "permission denied".
--
-- The one exception: rows leave with their tenant. Deleting the tenant cascades here; by
-- then the tenant row is gone, so a DELETE whose tenant no longer exists is the cascade
-- (tenant erasure, and the demo seed's rebuild), never an edit of history.
-- SECURITY DEFINER so the existence check is not narrowed by RLS on "tenant".
CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM "tenant" WHERE id = OLD.tenant_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege',
          HINT = 'Audit rows are never changed or removed; they leave only when their tenant is deleted.';
END;
$$;
REVOKE ALL ON FUNCTION audit_log_append_only() FROM PUBLIC;

DROP TRIGGER IF EXISTS audit_log_no_update_delete ON "audit_log";
CREATE TRIGGER audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

DROP TRIGGER IF EXISTS audit_log_no_truncate ON "audit_log";
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON "audit_log"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
