/**
 * A country pack holds every country-specific value the product needs.
 * Feature code must never branch on country; it reads these fields instead.
 * The types are inferred from the Zod schema in `schema.ts`.
 */
import type { z } from "zod";

import type {
  assessmentCategorySchema,
  conceptSchema,
  consentAgesSchema,
  consentRuleSchema,
  countryCodeSchema,
  countryPackSchema,
  defaultLanguagesSchema,
  educationStageSchema,
  examCalendarSchema,
  examSchema,
  gradeBandSchema,
  gradingScaleSchema,
  localeSchema,
  needsConfirmationSchema,
  sourceSchema,
  subjectSchema,
  termSchema,
} from "./schema";

export type PackAssessmentCategory = z.infer<typeof assessmentCategorySchema>;
export type PackSubject = z.infer<typeof subjectSchema>;
export type PackConcept = z.infer<typeof conceptSchema>;
/** Concept display names per locale; `en` is always present and is the fallback. */
export type ConceptNames = PackConcept["names"];

export type CountryCode = z.infer<typeof countryCodeSchema>;
export type Locale = z.infer<typeof localeSchema>;
export type Source = z.infer<typeof sourceSchema>;
export type EducationStage = z.infer<typeof educationStageSchema>;
export type GradeBand = z.infer<typeof gradeBandSchema>;
export type GradingScale = z.infer<typeof gradingScaleSchema>;
export type Term = z.infer<typeof termSchema>;
export type Exam = z.infer<typeof examSchema>;
export type ExamCalendar = z.infer<typeof examCalendarSchema>;
export type ConsentRule = z.infer<typeof consentRuleSchema>;
export type ConsentAges = z.infer<typeof consentAgesSchema>;
export type DefaultLanguages = z.infer<typeof defaultLanguagesSchema>;
export type NeedsConfirmation = z.infer<typeof needsConfirmationSchema>;
/** Input shape (what a pack file declares). */
export type CountryPackInput = z.input<typeof countryPackSchema>;
/** Validated pack. */
export type CountryPack = z.infer<typeof countryPackSchema>;
