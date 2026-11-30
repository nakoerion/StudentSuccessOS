import type { z } from "zod";

import type { conceptSchema } from "../schema";

/**
 * Demo curriculum concepts shared by both packs until each pack's real curriculum data
 * lands. These are placeholders that exercise the concept graph, NOT official codes.
 * Albanian and Arabic names were written by an engineer and await a native-speaker review.
 */
export const DEMO_CONCEPTS = [
  {
    key: "MATH.ALG.LIN",
    subjectKey: "MATH",
    names: { en: "Linear equations", sq: "Ekuacionet lineare", ar: "المعادلات الخطية" },
  },
  {
    key: "MATH.ALG.QUAD",
    subjectKey: "MATH",
    names: { en: "Quadratic equations", sq: "Ekuacionet e shkallës së dytë", ar: "المعادلات التربيعية" },
  },
  {
    key: "MATH.FUN.BASICS",
    subjectKey: "MATH",
    names: { en: "Functions and graphs", sq: "Funksionet dhe grafikët", ar: "الدوال وتمثيلها البياني" },
  },
  {
    key: "PHYS.MECH.KIN",
    subjectKey: "PHYS",
    names: { en: "Kinematics", sq: "Kinematika", ar: "علم الحركة" },
  },
] as const satisfies readonly z.input<typeof conceptSchema>[];
