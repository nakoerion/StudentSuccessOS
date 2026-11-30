/**
 * Demo assignments: a few pieces of work the demo teacher has set for classes the demo
 * student is enrolled in, all due in the coming days (so nothing is "missing" for the risk
 * engine on a fresh seed). Text is chosen by the tenant's default language — data, not a
 * country branch. Stable ids; due dates move with the seed date.
 */
import type { Prisma } from "@prisma/client";

import { seedId } from "./deterministic";

type Tx = Prisma.TransactionClient;
type Locale = "sq" | "en" | "ar";

const DAY_MS = 24 * 3600 * 1000;

const DEMO: { key: string; days: number; text: Record<Locale, { title: string; instructions: string }> }[] = [
  {
    key: "practice",
    days: 3,
    text: {
      en: { title: "Practice sheet: this week's lessons", instructions: "Work through all the questions on the sheet handed out in class.\nShow your working for every answer. Bring it to the next lesson." },
      sq: { title: "Fletë ushtrimesh: mësimet e kësaj jave", instructions: "Zgjidhni të gjitha pyetjet në fletën e shpërndarë në klasë.\nTregoni zgjidhjen për çdo përgjigje. Sillni fletën në orën e ardhshme." },
      ar: { title: "ورقة تمارين: دروس هذا الأسبوع", instructions: "حلّ جميع الأسئلة في الورقة الموزعة في الصف.\nاكتب خطوات الحل لكل إجابة، وأحضرها إلى الحصة القادمة." },
    },
  },
  {
    key: "reading",
    days: 6,
    text: {
      en: { title: "Read and summarise: next chapter", instructions: "Read the next chapter of the textbook and write a half-page summary in your own words.\nNote two questions you would like to discuss in class." },
      sq: { title: "Lexo dhe përmblidh: kapitulli i radhës", instructions: "Lexoni kapitullin e radhës në tekst dhe shkruani një përmbledhje gjysmë faqeje me fjalët tuaja.\nShënoni dy pyetje që do të donit t'i diskutonit në klasë." },
      ar: { title: "اقرأ ولخّص: الفصل التالي", instructions: "اقرأ الفصل التالي من الكتاب واكتب ملخصًا في نصف صفحة بأسلوبك.\nدوّن سؤالين تودّ مناقشتهما في الصف." },
    },
  },
  {
    key: "project",
    days: 10,
    text: {
      en: { title: "Short project: research and present", instructions: "In pairs, choose one topic from this unit, research it, and prepare a five-minute presentation.\nList the sources you used on the last slide." },
      sq: { title: "Projekt i shkurtër: kërko dhe prezanto", instructions: "Në çifte, zgjidhni një temë nga ky kapitull, kërkoni për të dhe përgatitni një prezantim pesëminutësh.\nRendisni burimet e përdorura në sllajdin e fundit." },
      ar: { title: "مشروع قصير: ابحث واعرض", instructions: "اختر مع زميلك موضوعًا من هذه الوحدة، وابحث فيه، وحضّر عرضًا مدته خمس دقائق.\nاذكر المصادر التي استخدمتها في الشريحة الأخيرة." },
    },
  },
];

export async function seedAssignmentsDemo(
  tx: Tx,
  input: { tenantId: string; slug: string; locale: string; teacherPersonId: string; studentPersonId: string; now: Date },
): Promise<number> {
  const locale: Locale = input.locale === "sq" || input.locale === "ar" ? input.locale : "en";
  // Sections the demo teacher teaches that the demo student sits in (current year).
  const sections = await tx.classSection.findMany({
    where: {
      tenantId: input.tenantId,
      course: { academicYear: { isCurrent: true } },
      enrollments: { some: { studentPersonId: input.studentPersonId, status: "active" } },
      teacherAssignments: { some: { teacherPersonId: input.teacherPersonId } },
    },
    select: { id: true },
    orderBy: { code: "asc" },
    take: 2,
  });
  if (sections.length === 0) return 0;
  const today = new Date(Date.UTC(input.now.getUTCFullYear(), input.now.getUTCMonth(), input.now.getUTCDate(), 16));
  const rows: Prisma.AssignmentCreateManyInput[] = DEMO.map((d, i) => {
    const section = sections[i % sections.length]!;
    return {
      id: seedId(input.slug, "assignment", d.key),
      tenantId: input.tenantId,
      classSectionId: section.id,
      createdByPersonId: input.teacherPersonId,
      title: d.text[locale].title,
      instructions: d.text[locale].instructions,
      dueAt: new Date(today.getTime() + d.days * DAY_MS),
      publishedAt: new Date(today.getTime() - DAY_MS),
    };
  });
  await tx.assignment.createMany({ data: rows });
  return rows.length;
}
