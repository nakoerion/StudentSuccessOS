import { Button } from "@ssos/ui";
import { ArrowLeft, ClipboardList } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { NewAssignmentForm } from "../../../../../components/new-assignment-form";
import { PageHeader, StatePanel } from "../../../../../components/page";
import { canManageAssignments, INSTRUCTIONS_MAX, listTeachableSections, TITLE_MAX } from "../../../../../lib/assignments";
import { requireTenant } from "../../../../../lib/session";
import { createAssignmentAction } from "./actions";

type Params = Promise<{ tenantSlug: string }>;

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { membership } = await requireTenant((await params).tenantSlug);
  const t = await getTranslations("assignments");
  return { title: `${t("newTitle")} · ${membership.name}` };
}

export default async function NewAssignmentPage({ params, searchParams }: { params: Params; searchParams: Promise<{ section?: string }> }) {
  const { tenantSlug } = await params;
  const { viewer, db } = await requireTenant(tenantSlug);
  if (!canManageAssignments(viewer)) notFound();
  const t = await getTranslations("assignments");
  const sections = await db((tx) => listTeachableSections(tx, viewer));
  const preset = (await searchParams).section;

  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <PageHeader
        title={t("newTitle")}
        subtitle={t("newSubtitle")}
        testId="assignment-new-title"
        actions={
          <Button asChild variant="ghost">
            <Link href={`/t/${tenantSlug}/assignments`}>
              <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
              {t("back")}
            </Link>
          </Button>
        }
      />
      {sections.length === 0 ? (
        <StatePanel testId="assignment-no-sections" icon={<ClipboardList className="size-5" aria-hidden />} title={t("noSectionsTitle")} body={t("noSectionsBody")} />
      ) : (
        <NewAssignmentForm
          action={createAssignmentAction.bind(null, tenantSlug)}
          sections={sections.map((s) => ({ id: s.id, name: s.name }))}
          defaultSectionId={sections.some((s) => s.id === preset) ? preset! : sections[0]!.id}
          titleMax={TITLE_MAX}
          instructionsMax={INSTRUCTIONS_MAX}
        />
      )}
    </div>
  );
}
