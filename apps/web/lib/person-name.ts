import type { TenantTx } from "@ssos/db";

/**
 * Inside a school, a person is called by the name the school holds for them (the
 * `person` row — for a joiner, the name typed on the claim), never by the account's
 * name, which may be blank. Header and greeting both read from here so they agree.
 * A blank field counts as missing; the e-mail is the last resort, never "".
 */
export async function schoolName(
  tx: TenantTx,
  personId: string,
  email: string,
): Promise<{ full: string; first: string }> {
  const p = await tx.person.findUnique({
    where: { id: personId },
    select: { displayName: true, givenName: true, familyName: true },
  });
  const given = p?.givenName?.trim() ?? "";
  const family = p?.familyName?.trim() ?? "";
  const full = p?.displayName?.trim() || [given, family === "-" ? "" : family].filter(Boolean).join(" ") || email;
  const first = given || full.split(/\s+/)[0] || email;
  return { full, first };
}
