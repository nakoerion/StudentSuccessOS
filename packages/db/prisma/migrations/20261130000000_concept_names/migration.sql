-- Concept display names per locale ({"en","sq","ar"}), seeded from the country pack.
-- `name` stays the English name and is the fallback for a missing locale.
ALTER TABLE "concept" ADD COLUMN "names" JSONB NOT NULL DEFAULT '{}';
