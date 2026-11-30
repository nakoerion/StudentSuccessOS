import { Badge } from "@ssos/ui";
import { getFormatter, getTranslations } from "next-intl/server";

/**
 * A due date in the school's own time zone and the viewer's language, with a plain
 * "overdue" / "due soon" marker. Server component: `now` is the render time.
 */
export async function DueDate({ dueAt, timeZone, now, testId }: { dueAt: Date | null; timeZone: string; now: Date; testId?: string }) {
  const t = await getTranslations("assignments");
  if (!dueAt) return <span className="text-sm text-muted-foreground">{t("noDue")}</span>;
  const format = await getFormatter();
  const ms = dueAt.getTime() - now.getTime();
  const state = ms < 0 ? "overdue" : ms < 2 * 24 * 3600 * 1000 ? "soon" : null;
  return (
    <span className="flex flex-wrap items-center gap-2 text-sm" data-testid={testId}>
      <time dateTime={dueAt.toISOString()}>
        {t("due", { date: format.dateTime(dueAt, { dateStyle: "medium", timeStyle: "short", timeZone }) })}
      </time>
      <span className="text-muted-foreground">· {format.relativeTime(dueAt, now)}</span>
      {state ? <Badge variant={state === "overdue" ? "danger" : "warn"}>{t(state)}</Badge> : null}
    </span>
  );
}
