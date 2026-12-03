import { leylobucksAstronomyQuestions } from "./questions/astronomy.ts";
import { leylobucksBiologyQuestions } from "./questions/biology.ts";
import { leylobucksChemistryQuestions } from "./questions/chemistry.ts";
import { leylobucksGeographyQuestions } from "./questions/geography.ts";
import { leylobucksHistoryQuestions } from "./questions/history.ts";
import { leylobucksMathematicsQuestions } from "./questions/mathematics.ts";
import { leylobucksPhysicsQuestions } from "./questions/physics.ts";
import { leylobucksPoliticsQuestions } from "./questions/politics.ts";
import { leylobucksTechnologyEasyQuestions } from "./questions/technology-easy.ts";
import { leylobucksTechnologyHardQuestions } from "./questions/technology-hard.ts";
import { leylobucksTechnologyMediumQuestions } from "./questions/technology-medium.ts";
import type { LeylobucksQuizQuestion } from "./types.ts";

export const leylobucksQuizQuestions: readonly LeylobucksQuizQuestion[] = [
  ...leylobucksGeographyQuestions,
  ...leylobucksMathematicsQuestions,
  ...leylobucksPhysicsQuestions,
  ...leylobucksBiologyQuestions,
  ...leylobucksHistoryQuestions,
  ...leylobucksAstronomyQuestions,
  ...leylobucksPoliticsQuestions,
  ...leylobucksChemistryQuestions,
  ...leylobucksTechnologyEasyQuestions,
  ...leylobucksTechnologyMediumQuestions,
  ...leylobucksTechnologyHardQuestions,
];
