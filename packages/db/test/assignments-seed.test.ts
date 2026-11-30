/**
 * The demo seed (SSOS_SEED_SUCCESS_DEMO=1) puts upcoming assignments in front of the demo
 * student in both schools. A plain seed leaves them out (the engine tests score it at a fixed
 * date), so the seeder runs here inside a transaction that is rolled back.
 */
import { afterAll, describe, expect, it } from "vitest";

import { seedAssignmentsDemo } from "../seed/assignments";
import { seedId } from "../seed/deterministic";
import { TENANTS } from "../seed/fixtures";
import { ownerClient, Rollback } from "./helpers";

const owner = ownerClient();
afterAll(() => owner.$disconnect());

describe("demo assignments seed", () => {
  it("gives the demo student three published, upcoming assignments from the demo teacher in each school", async () => {
    await owner
      .$transaction(async (tx) => {
        for (const f of TENANTS) {
          const tenantId = seedId("tenant", f.slug);
          const login = (kind: string) =>
            tx.person.findFirstOrThrow({ where: { tenantId, userAccount: { email: `${kind}.${f.emailTag}@demo.ssos.test` } }, select: { id: true } });
          const teacher = await login("teacher");
          const student = await login("student");
          await tx.assignment.deleteMany({ where: { tenantId } });
          const now = new Date();
          const n = await seedAssignmentsDemo(tx, { tenantId, slug: f.slug, locale: "en", teacherPersonId: teacher.id, studentPersonId: student.id, now });
          expect(n).toBe(3);
          const seen = await tx.assignment.findMany({
            where: { tenantId, createdByPersonId: teacher.id, classSection: { enrollments: { some: { studentPersonId: student.id, status: "active" } } } },
            select: { dueAt: true, publishedAt: true },
          });
          expect(seen).toHaveLength(3);
          expect(seen.every((a) => a.publishedAt !== null && a.dueAt !== null && a.dueAt > now)).toBe(true);
        }
        throw new Rollback();
      })
      .catch((e: unknown) => {
        if (!(e instanceof Rollback)) throw e;
      });
  });
});
