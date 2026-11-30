"use client";

import { Button, cn, Input, Label } from "@ssos/ui";
import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useActionState } from "react";

import type { NewAssignmentState } from "../app/t/[tenantSlug]/assignments/new/actions";

const FIELD = cn(
  "flex w-full rounded-md border border-input bg-surface px-3 py-2 text-sm shadow-xs transition-colors",
  "focus-visible:border-ring focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/25",
);

/** Which field an error belongs to, so the message sits beside it. */
const FIELD_OF: Record<string, string> = {
  section_not_found: "classSectionId",
  title_required: "title",
  title_too_long: "title",
  instructions_too_long: "instructions",
  due_invalid: "dueAt",
  due_in_past: "dueAt",
};

export function NewAssignmentForm({
  action,
  sections,
  defaultSectionId,
  titleMax,
  instructionsMax,
}: {
  action: (prev: NewAssignmentState, form: FormData) => Promise<NewAssignmentState>;
  sections: { id: string; name: string }[];
  defaultSectionId: string;
  titleMax: number;
  instructionsMax: number;
}) {
  const t = useTranslations("assignments");
  const [state, formAction, pending] = useActionState(action, { error: null });
  const v = state.values;
  const errorField = state.error ? (FIELD_OF[state.error] ?? null) : null;
  const err = (field: string) =>
    errorField === field ? (
      <p id={`${field}-error`} className="text-sm text-danger" role="alert">
        {t(`errors.${state.error}`)}
      </p>
    ) : null;
  const invalid = (field: string) => (errorField === field ? { "aria-invalid": true, "aria-describedby": `${field}-error` } : {});

  return (
    <form action={formAction} className="flex flex-col gap-5 rounded-lg border border-border bg-surface p-5" data-testid="assignment-form">
      <div className="flex flex-col gap-2">
        <Label htmlFor="classSectionId">{t("fields.class")}</Label>
        <select id="classSectionId" name="classSectionId" defaultValue={v?.classSectionId ?? defaultSectionId} className={cn(FIELD, "h-9 py-1")} {...invalid("classSectionId")}>
          {sections.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {err("classSectionId")}
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="title">{t("fields.title")}</Label>
        <Input id="title" name="title" required maxLength={titleMax} defaultValue={v?.title} {...invalid("title")} />
        {err("title")}
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="instructions">{t("fields.instructions")}</Label>
        <textarea id="instructions" name="instructions" rows={6} maxLength={instructionsMax} defaultValue={v?.instructions} className={FIELD} {...invalid("instructions")} />
        <p className="text-xs text-muted-foreground">{t("fields.instructionsHint")}</p>
        {err("instructions")}
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="dueAt">{t("fields.due")}</Label>
        <Input id="dueAt" name="dueAt" type="datetime-local" required defaultValue={v?.dueAt} className="w-auto" {...invalid("dueAt")} />
        <p className="text-xs text-muted-foreground">{t("fields.dueHint")}</p>
        {err("dueAt")}
      </div>
      {state.error && !errorField ? (
        <p className="text-sm text-danger" role="alert">
          {t(`errors.${state.error}`)}
        </p>
      ) : null}
      <div>
        <Button type="submit" disabled={pending} data-testid="assignment-submit">
          {pending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
          {t("submit")}
        </Button>
      </div>
    </form>
  );
}
