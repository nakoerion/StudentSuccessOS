/**
 * One subject's consent, purpose by purpose (S1.2). Server component: plain forms posting to
 * setConsentAction, so it works without client JS. Allow and Withdraw are the same size and
 * style on every row (equal effort); the current state's button is disabled and pressed.
 * The consent age always comes from the country pack; while the pack flags it
 * needsConfirmation, the flag is shown (CLAUDE.md invariant 9).
 */
import { CONSENT_PURPOSES, type ConsentPurpose, type ConsentSubject, type PurposeState } from "@ssos/db";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from "@ssos/ui";
import { getFormatter, getTranslations } from "next-intl/server";

import { setConsentAction } from "../app/t/[tenantSlug]/consent/actions";

export async function ConsentPanel(props: {
  tenantSlug: string;
  subject: ConsentSubject;
  state: Record<ConsentPurpose, PurposeState>;
  /** "self": the viewer is the subject; "guardian": the viewer is one of their guardians. */
  viewerIs: "self" | "guardian";
  title: string;
}) {
  const { tenantSlug, subject, state, viewerIs } = props;
  const t = await getTranslations("consent");
  const format = await getFormatter();
  const { minAge, needsConfirmation } = subject.threshold;
  const canDecide = viewerIs === "self" ? subject.selfConsents : !subject.selfConsents;

  return (
    <Card data-testid="consent-panel" data-subject-id={subject.personId}>
      <CardHeader>
        <CardTitle>{props.title}</CardTitle>
        {needsConfirmation ? (
          <p className="rounded-md bg-warn-subtle p-2 text-sm text-warn-foreground" data-testid="consent-flag">
            {t("flag", { minAge, by: t(`flagBy.${needsConfirmation.by}`) })}
          </p>
        ) : null}
        {viewerIs === "self" && !canDecide ? (
          <div className="flex flex-col gap-1 text-sm" data-testid="consent-routed">
            <p className="font-medium">{t("routedTitle")}</p>
            <p>{subject.age === null ? t("unknownAge") : t("routedBody", { minAge })}</p>
            <p>{subject.guardians.length > 0 ? t("routedTo", { names: subject.guardians.map((g) => g.displayName).join(", ") }) : t("routedNone")}</p>
          </div>
        ) : null}
        {viewerIs === "guardian" && !canDecide ? <p className="text-sm text-muted-foreground">{t("decidesSelf", { name: subject.displayName, minAge })}</p> : null}
      </CardHeader>
      <CardContent>
        <ul className="flex flex-col divide-y divide-border">
          {CONSENT_PURPOSES.map((purpose) => {
            const s = state[purpose];
            return (
              <li key={purpose} className="flex flex-wrap items-center justify-between gap-3 py-3" data-testid={`consent-${purpose}`} data-granted={s.granted}>
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-medium">{t(`purposes.${purpose}.name`)}</span>
                  <span className="text-sm text-muted-foreground">{t(`purposes.${purpose}.desc`)}</span>
                  {s.granted && s.legalBasis && s.grantedAt ? (
                    <span className="text-xs text-muted-foreground">{t("since", { basis: t(`basis.${s.legalBasis}`), date: format.dateTime(s.grantedAt, { dateStyle: "medium" }) })}</span>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant={s.granted ? "success" : "neutral"}>{s.granted ? t("on") : t("off")}</Badge>
                  {canDecide ? (
                    <form action={setConsentAction} className="flex gap-2">
                      <input type="hidden" name="tenantSlug" value={tenantSlug} />
                      <input type="hidden" name="subjectId" value={subject.personId} />
                      <input type="hidden" name="purpose" value={purpose} />
                      <Button type="submit" name="decision" value="grant" variant="outline" size="sm" className="min-w-24" disabled={s.granted} aria-pressed={s.granted}>
                        {t("allow")}
                      </Button>
                      <Button type="submit" name="decision" value="withdraw" variant="outline" size="sm" className="min-w-24" disabled={!s.granted} aria-pressed={!s.granted}>
                        {t("withdraw")}
                      </Button>
                    </form>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
