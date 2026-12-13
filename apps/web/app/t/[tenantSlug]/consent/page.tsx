import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { ConsentPanel } from "../../../../components/consent-panel";
import { PageHeader } from "../../../../components/page";
import { canOpenConsent, loadChildrenConsent, loadSubjectConsent } from "../../../../lib/consent";
import { requireTenant } from "../../../../lib/session";

export const dynamic = "force-dynamic";

/** The consent centre: a student's own purposes, and a guardian's children, each grant/withdraw. */
export default async function ConsentPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
  const { tenantSlug } = await params;
  const { membership, viewer, db } = await requireTenant(tenantSlug);
  if (!canOpenConsent(viewer)) notFound();
  const t = await getTranslations("consent");
  const own = viewer.permissions.has("consent.subject") ? await db((tx) => loadSubjectConsent(tx, membership.tenantId, viewer.personId)) : null;
  const children = viewer.permissions.has("guardianship.read_own") ? await db((tx) => loadChildrenConsent(tx, membership.tenantId, viewer.personId)) : null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t("centreTitle")} subtitle={t("centreIntro")} testId="consent-title" />
      {own ? <ConsentPanel tenantSlug={tenantSlug} viewerIs="self" title={t("mine")} {...own} /> : null}
      {children ? (
        <section className="flex flex-col gap-4" aria-label={t("children")}>
          {children.length === 0 ? <p className="text-sm text-muted-foreground">{t("noChildren")}</p> : null}
          {children.map((c) => (
            <ConsentPanel key={c.subject.personId} tenantSlug={tenantSlug} viewerIs="guardian" title={c.subject.displayName} {...c} />
          ))}
        </section>
      ) : null}
    </div>
  );
}
