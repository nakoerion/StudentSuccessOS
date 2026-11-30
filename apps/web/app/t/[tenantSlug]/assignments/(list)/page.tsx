import { Button } from "@ssos/ui";
import { ChevronRight, ClipboardList, Plus } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { DueDate } from "../../../../../components/due-date";
import { PageHeader, StatePanel } from "../../../../../components/page";
import { canManageAssignments, canOpenAssignments, listAssignments, listTeachableSections, tenantTimeZone } from "../../../../../lib/assignments";
import { requireTenant } from "../../../../../lib/session";

type Params = Promise<{ tenantSlug: string }>;

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { membership } = await requireTenant((await params).tenantSlug);
  const t = await getTranslations("assignments");
  return { title: `${t("title")} · ${membership.name}` };
}

export default async function AssignmentsPage({ params }: { params: Params }) {
  const { tenantSlug } = await params;
  const { membership, viewer, db } = await requireTenant(tenantSlug);
  if (!canOpenAssignments(viewer)) notFound();
  const t = await getTranslations("assignments");
  const manage = canManageAssignments(viewer);
  const [items, sections, timeZone] = await db(async (tx) => [
    await listAssignments(tx, viewer),
    manage ? await listTeachableSections(tx, viewer) : [],
    await tenantTimeZone(tx, membership.tenantId),
  ] as const);
  const now = new Date();
  const canCreate = manage && sections.length > 0;
  const newButton = canCreate ? (
    <Button asChild>
      <Link href={`/t/${tenantSlug}/assignments/new`} data-testid="assignment-new">
        <Plus className="size-4" aria-hidden />
        {t("new")}
      </Link>
    </Button>
  ) : null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t("title")} subtitle={manage ? t("subtitleTeacher") : t("subtitleStudent")} testId="assignments-title" actions={newButton} />
      {items.length === 0 ? (
        <StatePanel
          testId="assignments-empty"
          icon={<ClipboardList className="size-5" aria-hidden />}
          title={manage ? t("emptyTeacherTitle") : t("emptyStudentTitle")}
          body={manage ? (canCreate ? t("emptyTeacherBody") : t("noSectionsBody")) : t("emptyStudentBody")}
          action={newButton}
        />
      ) : (
        <ul className="flex flex-col divide-y divide-border rounded-lg border border-border bg-surface" data-testid="assignments-list">
          {items.map((a) => (
            <li key={a.id}>
              <Link
                href={`/t/${tenantSlug}/assignments/${a.id}`}
                className="flex items-center gap-4 px-4 py-3 transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
                data-testid="assignment-row"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="truncate font-medium">{a.title}</span>
                  <span className="truncate text-sm text-muted-foreground">{a.sectionName}</span>
                  <DueDate dueAt={a.dueAt} timeZone={timeZone} now={now} />
                </div>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
