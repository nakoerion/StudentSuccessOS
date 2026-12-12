import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle } from "@ssos/ui";
import { AlertTriangle, CalendarDays, ClipboardCheck, LayoutGrid } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getFormatter, getTranslations } from "next-intl/server";

import { PageHeader, StatePanel } from "../../../../components/page";
import { requireTenant } from "../../../../lib/session";
import { BAND_VARIANT } from "../../../../lib/success-view";
import { canOpenTeacherConsole, loadDailyBrief, type BriefLesson } from "../../../../lib/teacher";

type Params = Promise<{ tenantSlug: string }>;

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { membership } = await requireTenant((await params).tenantSlug);
  const t = await getTranslations("teacher");
  return { title: `${t("brief.title")} · ${membership.name}` };
}

const REGISTER_VARIANT: Record<BriefLesson["register"], "success" | "warn" | "neutral" | "outline"> = {
  taken: "success",
  partial: "warn",
  not_taken: "warn",
  no_students: "outline",
};

export default async function BriefPage({ params }: { params: Params }) {
  const { tenantSlug } = await params;
  const { membership, viewer, db } = await requireTenant(tenantSlug);
  // Enforced here, not only by hiding the nav link: students, parents and advisors get a 404.
  if (!canOpenTeacherConsole(viewer)) notFound();
  const t = await getTranslations("teacher");
  const tBands = await getTranslations("success.bands");
  const format = await getFormatter();
  const brief = await db((tx) => loadDailyBrief(tx, viewer, { tenantId: membership.tenantId }));
  const base = `/t/${tenantSlug}`;
  const dayLabel = format.dateTime(new Date(`${brief.day}T12:00:00Z`), { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });

  const header = <PageHeader title={t("brief.title")} subtitle={t("brief.subtitle", { day: dayLabel })} testId="brief-title" />;

  if (brief.classes.length === 0) {
    return (
      <div className="flex flex-col gap-6">
        {header}
        <StatePanel testId="brief-no-classes" icon={<LayoutGrid className="size-5" aria-hidden />} title={t("noClasses.title")} body={t("noClasses.body")} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-8">
      {header}

      <section className="flex flex-col gap-3" data-testid="brief-lessons">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <CalendarDays className="size-5 text-muted-foreground" aria-hidden />
          {t("lessons.title")}
        </h2>
        {brief.lessons.length === 0 ? (
          <StatePanel testId="brief-no-lessons" title={t("lessons.emptyTitle")} body={t("lessons.emptyBody")} />
        ) : (
          <ol className="flex flex-col divide-y divide-border rounded-lg border border-border bg-surface">
            {brief.lessons.map((l) => (
              <li key={l.slotId} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3" data-testid="brief-lesson">
                <span className="w-28 shrink-0 font-mono text-sm tabular-nums" dir="ltr">
                  {l.startsAt}–{l.endsAt}
                </span>
                <Link href={`${base}/classes/${l.classId}`} className="min-w-0 flex-1 font-medium hover:underline">
                  {l.className}
                  <span className="ms-2 text-sm font-normal text-muted-foreground">{l.courseName}</span>
                </Link>
                {l.room ? <span className="text-sm text-muted-foreground">{t("lessons.room", { room: l.room })}</span> : null}
                <Badge variant={REGISTER_VARIANT[l.register]}>{t(`register.${l.register}`, { recorded: l.recorded, enrolled: l.enrolled })}</Badge>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="flex flex-col gap-3" data-testid="brief-registers">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <ClipboardCheck className="size-5 text-muted-foreground" aria-hidden />
          {t("registers.title")}
        </h2>
        {brief.lessons.length === 0 ? (
          <StatePanel testId="brief-registers-none-today" title={t("registers.noneTodayTitle")} body={t("registers.noneTodayBody")} />
        ) : brief.pendingRegisters.length === 0 ? (
          <StatePanel testId="brief-registers-done" title={t("registers.doneTitle")} body={t("registers.doneBody")} />
        ) : (
          <ul className="flex flex-col gap-2">
            {brief.pendingRegisters.map((l) => (
              <li key={l.slotId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn/40 bg-warn-subtle px-4 py-3 text-sm text-warn-foreground" data-testid="brief-register-pending">
                <span>
                  <span className="font-mono tabular-nums" dir="ltr">
                    {l.startsAt}
                  </span>{" "}
                  · <span className="font-medium">{l.className}</span>
                </span>
                <span>{t(`register.${l.register}`, { recorded: l.recorded, enrolled: l.enrolled })}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-3" data-testid="brief-elevated">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <AlertTriangle className="size-5 text-muted-foreground" aria-hidden />
            {t("elevated.title")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("elevated.subtitle")}</p>
        </div>
        {brief.scored === 0 ? (
          <StatePanel testId="brief-elevated-no-data" title={t("elevated.noDataTitle")} body={t("elevated.noDataBody")} />
        ) : brief.elevated.length === 0 ? (
          <StatePanel testId="brief-elevated-none" title={t("elevated.noneTitle")} body={t("elevated.noneBody", { scored: brief.scored, students: brief.students })} />
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {brief.elevated.map((s) => (
              <li key={s.id} data-testid="brief-elevated-student">
                <Card>
                  <CardHeader className="flex-row items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-col gap-1">
                      <CardTitle>
                        <Link href={`${base}/students/${s.id}`} className="hover:underline">
                          {s.name}
                        </Link>
                      </CardTitle>
                      <CardDescription>{s.classes.map((c) => c.name).join(" · ")}</CardDescription>
                    </div>
                    <Badge variant={BAND_VARIANT[s.band]}>{tBands(s.band)}</Badge>
                  </CardHeader>
                </Card>
              </li>
            ))}
          </ul>
        )}
        {brief.scored > 0 && brief.scored < brief.students ? (
          <p className="text-xs text-muted-foreground">{t("elevated.unscored", { count: brief.students - brief.scored })}</p>
        ) : null}
      </section>

      <section className="flex flex-col gap-3" data-testid="brief-classes">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <LayoutGrid className="size-5 text-muted-foreground" aria-hidden />
          {t("classes.title")}
        </h2>
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {brief.classes.map((c) => (
            <li key={c.id}>
              <Link href={`${base}/classes/${c.id}`} className="block h-full rounded-lg focus-visible:outline-2" data-testid="brief-class-link">
                <Card className="h-full transition-colors hover:border-brand">
                  <CardHeader>
                    <CardTitle>{c.name}</CardTitle>
                    <CardDescription>{c.courseName}</CardDescription>
                  </CardHeader>
                  <CardContent className="text-sm text-muted-foreground">{t("classes.students", { count: c.studentCount })}</CardContent>
                </Card>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
