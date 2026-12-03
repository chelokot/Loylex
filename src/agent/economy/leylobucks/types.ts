export type LeylobucksQuizDifficulty = "easy" | "medium" | "hard";

export type LeylobucksQuizQuestion = {
  id: string;
  category: string;
  difficulty: LeylobucksQuizDifficulty;
  prompt: string;
  options: readonly string[];
  correctIndex: number;
};
