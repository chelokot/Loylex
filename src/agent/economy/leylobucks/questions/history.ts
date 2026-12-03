import type { LeylobucksQuizQuestion } from "../types.ts";

export const leylobucksHistoryQuestions: readonly LeylobucksQuizQuestion[] = [
  {
    id: "history-magna-carta",
    category: "история",
    difficulty: "medium",
    prompt: "В каком году была подписана английская Великая хартия вольностей?",
    options: ["1066", "1215", "1492", "1648"],
    correctIndex: 1,
  },
  {
    id: "history-constantinople",
    category: "история",
    difficulty: "easy",
    prompt: "Какое событие произошло в 1453 году?",
    options: [
      "Открытие Америки Колумбом",
      "Падение Константинополя",
      "Начало Реформации",
      "Битва при Ватерлоо",
    ],
    correctIndex: 1,
  },
  {
    id: "history-industrial",
    category: "история",
    difficulty: "medium",
    prompt: "В какой стране раньше всего началась промышленная революция?",
    options: ["Великобритания", "Испания", "Япония", "Бразилия"],
    correctIndex: 0,
  },
  {
    id: "history-westphalia",
    category: "история",
    difficulty: "hard",
    prompt: "Вестфальский мир 1648 года прежде всего завершил какой конфликт?",
    options: ["Столетнюю войну", "Тридцатилетнюю войну", "Крымскую войну", "Семилетнюю войну"],
    correctIndex: 1,
  },
  {
    id: "history-gutenberg",
    category: "история",
    difficulty: "easy",
    prompt:
      "С чьим именем обычно связывают распространение книгопечатания подвижными литерами в Европе?",
    options: ["Иоганн Гутенберг", "Николай Коперник", "Леонардо да Винчи", "Марко Поло"],
    correctIndex: 0,
  },
  {
    id: "history-bretton-woods",
    category: "история",
    difficulty: "medium",
    prompt: "Какая конференция 1944 года заложила основы МВФ и Всемирного банка?",
    options: ["Ялтинская", "Бреттон-Вудская", "Потсдамская", "Лозаннская"],
    correctIndex: 1,
  },
  {
    id: "history-nuremberg-principle",
    category: "история",
    difficulty: "hard",
    prompt: "Какой принцип международного права особенно закрепился после Нюрнбергского процесса?",
    options: [
      "Физические лица могут нести ответственность за международные преступления",
      "Государства не отвечают за действия армий",
      "Военные преступления теряют силу через год",
      "Международные суды рассматривают только торговые споры",
    ],
    correctIndex: 0,
  },
] as const;
