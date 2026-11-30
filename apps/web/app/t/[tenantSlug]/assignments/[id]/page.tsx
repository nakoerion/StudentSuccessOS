import { Button } from "@ssos/ui";
import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { DueDate } from "../../../../../components/due-date";
import { PageHeader } from "../../../../../components/page";
import { getAssignment, tenantTimeZone } from "../../../../../lib/assignments";
import { requireTenant } from "../../../../../lib/session";

type Params = Promise<{ tenantSlug: string; id: string }>;

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { tenantSlug, id } = await params;
  const { membership, viewer, db } = await requireTenant(tenantSlug);
  const a = await db((tx) => getAssignment(tx, viewer, id));
  return { title: `${a?.title ?? ""} · ${membership.name}` };
}

export default async function AssignmentPage({ params }: { params: Params }) {
  const { tenantSlug, id } = await params;
  const { membership, viewer, db } = await requireTenant(tenantSlug);
  const [a, timeZone] = await db(async (tx) => [await getAssignment(tx, viewer, id), await tenantTimeZone(tx, membership.tenantId)] as const);
  if (!a) notFound();
  const t = await getTranslations("assignments");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={a.title}
        subtitle={a.sectionName}
        testId="assignment-title"
        actions={
          <Button asChild variant="ghost">
            <Link href={`/t/${tenantSlug}/assignments`}>
              <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
              {t("back")}
            </Link>
          </Button>
        }
      />
      <div className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-5">
        <DueDate dueAt={a.dueAt} timeZone={timeZone} now={new Date()} testId="assignment-due" />
        {a.setBy ? <p className="text-sm text-muted-foreground">{t("setBy", { name: a.setBy })}</p> : null}
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold">{t("instructions")}</h2>
          {a.instructions ? (
            <p className="whitespace-pre-wrap leading-relaxed" data-testid="assignment-instructions">
              {a.instructions}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">{t("noInstructions")}</p>
          )}
        </section>
      </div>
    </div>
  );
}
