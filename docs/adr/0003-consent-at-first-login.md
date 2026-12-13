# ADR 0003 — Consent at first login: one row per grant, the pack decides who may consent

Status: proposed · Date: 2026-12-13 · Spec: Step 1 "Consent", criteria 1.4 and 1.6

## Context
S1.2 records consent as person x purpose x legal basis x timestamp for five purposes
(`platform`, `ai_tutoring`, `ai_analysis`, `messaging`, `university_sharing`). The `consent` table
existed (subject, granted_by, purpose, granted_at, revoked_at) with one seeded `data_processing`
row per student. The owner set guardian consent below 16 in both AL and UAE; both packs still flag
`consentAges.dataProcessing` as `needsConfirmation` (local counsel).

## Decision
1. **Threshold from the pack, not code.** `consentThreshold(tenant)` reads
   `consentAges.dataProcessing` from the tenant's country pack. At or above `minAge` the subject
   decides (`legal_basis = 'consent'`); below it, or with no date of birth, only a linked guardian
   decides (`'guardian_consent'`) and the subject's own grant is refused (`below_threshold`). Above
   the threshold a guardian's grant is refused (`subject_decides`). Age is whole UTC calendar years;
   the birthday itself counts. One threshold covers all five purposes.
2. **A repeat grant is not a new row.** A grant inserts a row (`granted_at`, `legal_basis`,
   `granted_by_person_id`); a withdrawal stamps `revoked_at` on that row; a grant after a
   withdrawal inserts a NEW row. Granting what is already granted, or withdrawing what is off,
   changes nothing and writes no event and no audit row (as a repeat claim approval). So rows are
   the history and at most one row per subject x purpose is active — enforced by the partial unique
   index `consent_one_active_grant`, with a `FOR UPDATE` on the subject's person row serialising
   concurrent decisions.
3. **Off by default.** No row means off; there is no "declined" row. Every real change writes one
   `event` (`consent.granted|consent.withdrawn`) and one `audit_log` row in the same transaction;
   both carry the legal basis, the subject's age and the threshold with its `needsConfirmation`.
   The withdrawer is the event/audit actor (the table has no `revoked_by`).
4. **The gate.** A new permission `consent.subject` (seeded for students) marks who is asked at
   first sign-in. While their `platform` purpose is off, the tenant layout shows the consent screen
   in place of every page: purpose by purpose with Allow/Withdraw buttons of identical size and
   style, or — below the threshold — a screen naming the linked guardians with every purpose off.
   The pack flag is shown on the screen whenever the threshold is `needsConfirmation`.
5. **The guard.** `requireConsent(tx, { subjectPersonId, work })` refuses `ai_tutoring`,
   `ai_analysis` and `messaging` work unless both `platform` and that purpose are granted now. It
   is wired into the tutor turn; risk explanations, parent messages and the dispatcher must call it
   when they move behind the app's own entry points (not in this slice).
6. **Legacy rows stay.** The seeded `data_processing` rows are backfilled as `guardian_consent` and
   are not one of the five purposes, so they grant nothing here.

## Consequences
- Demo students must pass the gate (or have a guardian grant `platform`) before any school page;
  seeded students aged under 16 are routed to their parent's login.
- A guardian cannot withdraw a 16+ student's own consent, and the student cannot withdraw a
  guardian's grant while under 16; whoever may grant may withdraw.
- The hosted database needs this migration and a re-seed (for the `consent.subject` permission).
- The sq/ar copy was written by an engineer and needs a native speaker.
