/**
 * Re-runs only the synthetic mastery step of the demo seed against an already-seeded database:
 * reads the demo tenants' rosters back and rewrites their rows in sso-ai's `ai.mastery_state`.
 * Touches nothing else. Needs SSOS_SEED_SUCCESS_DEMO=1 and SSOS_SEED_AI_DATABASE_URL.
 *
 *   dotenv -e ../../.env -- tsx seed/mastery-only.ts
 */
import { createAdminClient } from "../src/client";
import { seedId } from "./deterministic";
import { TENANTS } from "./fixtures";
import { demoMastery, seedMasteryDemo, seedMasteryDemoUrl } from "./mastery";
import { loadSeedStudents } from "./success";

async function main(): Promise<void> {
  const url = seedMasteryDemoUrl();
  if (!url) throw new Error("Set SSOS_SEED_SUCCESS_DEMO=1 and SSOS_SEED_AI_DATABASE_URL");
  const client = createAdminClient();
  try {
    const tenants = [];
    for (const f of TENANTS) {
      const tenantId = seedId("tenant", f.slug);
      const students = await loadSeedStudents(client, tenantId);
      tenants.push({ tenantId, rows: demoMastery(f.countryCode, students) });
      console.info(`${f.slug}: ${students.length} students`);
    }
    const n = await seedMasteryDemo(url, tenants);
    console.info(`Seeded demo mastery into sso-ai: ${n} mastery_state rows`);
  } finally {
    await client.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
