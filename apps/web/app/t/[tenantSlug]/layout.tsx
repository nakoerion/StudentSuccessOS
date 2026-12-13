import { getLocale, getTranslations } from "next-intl/server";
import type { ReactNode } from "react";

import { AppShell, type NavKey } from "../../../components/app-shell";
import { ConsentPanel } from "../../../components/consent-panel";
import { PageHeader } from "../../../components/page";
import { LocaleSwitcher, ThemeToggle } from "../../../components/preferences";
import { currentTheme } from "../../../components/shell";
import { SignOutButton } from "../../../components/sign-out-button";
import { canUseTutor, canViewAiUsage, canViewMastery, canViewSuccess, rosterScope } from "../../../lib/access";
import { canOpenAssignments } from "../../../lib/assignments";
import { canOpenConsent, pendingConsentGate } from "../../../lib/consent";
import { canApproveClaims, countPendingClaims } from "../../../lib/join-claims";
import { schoolName } from "../../../lib/person-name";
import { getMemberships, requireTenant } from "../../../lib/session";
import { briefIsHome, canOpenTeacherConsole } from "../../../lib/teacher";

/** Country display name from the ISO code, in the viewer's language (data, not a branch). */
function countryName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

export default async function TenantLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ tenantSlug: string }>;
}) {
  const { tenantSlug } = await params;
  const { user, membership, viewer, db } = await requireTenant(tenantSlug);
  const t = await getTranslations();
  const locale = await getLocale();
  const theme = await currentTheme();
  const schoolCount = (await getMemberships(user.id)).filter((m) => m.activeRoles.length > 0).length;
  const name = await db((tx) => schoolName(tx, viewer.personId, user.email));

  // Role-aware nav: only what the viewer can open. Every page re-checks on the server.
  // A teacher's overview redirects to their brief, so they get the brief instead of both.
  const nav: NavKey[] = briefIsHome(viewer) ? [] : ["dashboard"];
  if (canOpenTeacherConsole(viewer)) nav.push("brief");
  if (rosterScope(viewer).kind !== "none") nav.push("people");
  if (canOpenAssignments(viewer)) nav.push("assignments");
  if (canViewSuccess(viewer)) nav.push("inbox");
  if (canViewMastery(viewer)) nav.push("mastery");
  if (canUseTutor(viewer)) nav.push("tutor");
  if (canViewAiUsage(viewer)) nav.push("aiUsage");
  if (canOpenConsent(viewer)) nav.push("consent");
  // People carries a count of join claims waiting, for those who can approve them.
  const pendingClaims = canApproveClaims(viewer) ? await db((tx) => countPendingClaims(tx)) : 0;
  // First sign-in: a consent subject sees the consent screen in place of every page until the
  // platform purpose is granted (or, below the pack's consent age, until a guardian grants it).
  const gate = await db((tx) => pendingConsentGate(tx, membership.tenantId, viewer));
  const tc = await getTranslations("consent");

  return (
    <AppShell
      slug={tenantSlug}
      school={{ name: membership.name, country: countryName(membership.countryCode, locale) }}
      person={{ name: name.full, roles: viewer.roles.map((r) => t(`roles.${r}`)) }}
      nav={nav}
      badges={pendingClaims > 0 ? { people: { count: pendingClaims, label: t("claims.count", { count: pendingClaims }) } } : {}}
      canSwitchSchool={schoolCount > 1}
      controls={
        <>
          <LocaleSwitcher />
          <ThemeToggle initial={theme} />
          <SignOutButton compact />
        </>
      }
    >
      {gate ? (
        <div className="flex flex-col gap-6" data-testid="consent-gate">
          <PageHeader title={tc("gateTitle")} subtitle={`${tc("gateIntro")} ${tc("gatePlatform")}`} />
          <ConsentPanel tenantSlug={tenantSlug} viewerIs="self" title={name.full} {...gate} />
        </div>
      ) : (
        children
      )}
    </AppShell>
  );
}
