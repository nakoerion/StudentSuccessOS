import { Badge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@ssos/ui";
import { ArrowLeft, Users } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getFormatter, getTranslations } from "next-intl/server";

import { PageHeader, StatePanel } from "../../../../../components/page";
import { requireTenant } from "../../../../../lib/session";
import { BAND_VARIANT } from "../../../../../lib/success-view";
import { canOpenTeacherConsole, loadClassView } from "../../../../../lib/teacher";

type Params = Promise<{ tenantSlug: string; classId: string }>;

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { membership } = await requireTenant((await params).tenantSlug);
  const t = await getTranslations("teacher");
  return { title: `${t("classView.title")} · ${membership.name}` };
}

export default async function ClassPage({ params }: { params: Params }) {
  const { tenantSlug, classId } = await params;
  const { viewer, db } = await requireTenant(tenantSlug);
  // Only one's own classes: anyone else, and any class they do not teach, gets a 404.
  if (!canOpenTeacherConsole(viewer)) notFound();
  const view = await db((tx) => loadClassView(tx, viewer, classId));
  if (!view) notFound();
  const t = await getTranslations("teacher");
  const tBands = await getTranslations("success.bands");
  const format = await getFormatter();
  const base = `/t/${tenantSlug}`;

  return (
    <div className="flex flex-col gap-6">
      <Link href={`${base}/brief`} className="flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />
        {t("classView.back")}
      </Link>
      <PageHeader title={view.name} subtitle={`${view.courseName} · ${t("classes.students", { count: view.roster.length })}`} testId="class-title" />

      {view.roster.length === 0 ? (
        <StatePanel testId="class-no-students" icon={<Users className="size-5" aria-hidden />} title={t("classView.noStudentsTitle")} body={t("classView.noStudentsBody")} />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-surface" data-testid="class-roster">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("classView.student")}</TableHead>
                <TableHead>{t("classView.risk")}</TableHead>
                <TableHead>{t("classView.attendance")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {view.roster.map((s) => (
                <TableRow key={s.id} data-testid="class-roster-row">
                  <TableCell>
                    <Link href={`${base}/students/${s.id}`} className="font-medium hover:underline">
                      {s.name}
                    </Link>
                    {s.externalRef ? (
                      <span className="ms-2 font-mono text-xs text-muted-foreground" dir="ltr">
                        {s.externalRef}
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    {s.band ? (
                      <Badge variant={BAND_VARIANT[s.band]}>{tBands(s.band)}</Badge>
                    ) : (
                      // Never scored: an outlined "no data" mark, never a low band.
                      <Badge variant="outline" className="italic text-muted-foreground" data-testid="class-risk-no-data">
                        {t("classView.notScored")}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {s.attendanceRate === null ? (
                      <span className="text-sm italic text-muted-foreground" data-testid="class-attendance-no-data">
                        {t("classView.noAttendance")}
                      </span>
                    ) : (
                      <span className="text-sm tabular-nums">
                        {format.number(s.attendanceRate / 100, { style: "percent", maximumFractionDigits: 1 })}
                        <span className="ms-2 text-xs text-muted-foreground">{t("classView.marks", { count: s.attendanceRecorded })}</span>
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{t("classView.note")}</p>
    </div>
  );
}
