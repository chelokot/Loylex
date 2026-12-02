import { leylobucksQuizQuestions } from "./questions.ts";
import type { LeylobucksQuizQuestion } from "./types.ts";

export const leylobucksInitialQuizSize = 5;

function normalizedText(value: string): string {
  return value
    .toLocaleLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function stableSeed(userId: number, attempt: number): number {
  let hash = (userId ^ (attempt * 2_654_435_761)) >>> 0;
  for (const character of `${userId}:${attempt}`) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 1_664_525) + 1_013_904_223;
  }
  return hash >>> 0;
}

function questionCategories(): string[] {
  return [...new Set(leylobucksQuizQuestions.map((question) => question.category))];
}

export function createLeylobucksQuiz(
  userId: number,
  attempt: number,
  questionCount: number,
): LeylobucksQuizQuestion[] {
  const categories = questionCategories();
  const byCategory = new Map<string, LeylobucksQuizQuestion[]>();
  for (const question of leylobucksQuizQuestions) {
    const category = byCategory.get(question.category) ?? [];
    category.push(question);
    byCategory.set(question.category, category);
  }
  const seed = stableSeed(userId, attempt);
  const questions: LeylobucksQuizQuestion[] = [];
  for (let index = 0; index < questionCount; index += 1) {
    const category = categories[(seed + index) % categories.length] ?? "";
    if (!category) {
      continue;
    }
    const categoryQuestions = byCategory.get(category) ?? [];
    const cycle = Math.floor(index / categories.length);
    const question =
      categoryQuestions[(Math.floor(seed / categories.length) + cycle) % categoryQuestions.length];
    if (question) {
      questions.push(question);
    }
  }
  return questions;
}

export function quizPassingScore(questionCount: number): number {
  return Math.max(1, questionCount - 1);
}

export function quizAnswerIndex(input: string, question: LeylobucksQuizQuestion): number | null {
  const normalized = input
    .trim()
    .toLocaleLowerCase()
    .replace(/^(?:ответ|answer)\s*/u, "")
    .trim();
  const letter = normalized.match(/^([abcdавг])(?:[).:,-]|\s|$)/u)?.[1];
  if (letter) {
    const index = { а: 0, a: 0, б: 1, b: 1, в: 2, c: 2, г: 3, d: 3 }[letter];
    return index === undefined ? null : index;
  }
  const number = normalized.match(/^([1-4])(?:[).:,-]|\s|$)/u)?.[1];
  if (number) {
    return Number(number) - 1;
  }
  const exact = question.options.findIndex(
    (option) => normalizedText(option) === normalizedText(normalized),
  );
  return exact >= 0 ? exact : null;
}
