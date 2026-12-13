-- S1.2: consent at first login. See docs/adr/0003-consent-at-first-login.md.
--
-- Every grant names its legal basis: the subject's own consent (at or above the country
-- pack's data-consent age) or a guardian's consent for a child below it. Existing rows are
-- backfilled from who granted them, then the column is required with no default, so a new
-- row can never be written without one.
ALTER TABLE "consent" ADD COLUMN IF NOT EXISTS "legal_basis" TEXT;
UPDATE "consent"
   SET "legal_basis" = CASE WHEN "granted_by_person_id" = "subject_person_id" THEN 'consent' ELSE 'guardian_consent' END
 WHERE "legal_basis" IS NULL;
ALTER TABLE "consent" ALTER COLUMN "legal_basis" SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'consent_legal_basis_check') THEN
    ALTER TABLE "consent" ADD CONSTRAINT "consent_legal_basis_check" CHECK ("legal_basis" IN ('consent', 'guardian_consent'));
  END IF;
END $$;

-- A grant is a row; a withdrawal stamps revoked_at on it; a later grant is a NEW row.
-- So at most one row per subject x purpose is active at any time, enforced here.
CREATE UNIQUE INDEX IF NOT EXISTS "consent_one_active_grant"
  ON "consent" ("tenant_id", "subject_person_id", "purpose")
  WHERE "granted_at" IS NOT NULL AND "revoked_at" IS NULL;
