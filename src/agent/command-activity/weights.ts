export type Activity = {
  verb: string;
  detail: string | null;
};

export type Candidate = Activity & { weight: number };

export const delivery = 100;
export const publishing = 90;
export const committing = 88;
export const installation = 85;
export const rewriting = 85;
export const cloning = 80;
export const testing = 75;
export const network = 70;
export const execution = 65;
export const mutation = 60;
export const transfer = 55;
export const inspection = 45;
export const reading = 40;
export const unknown = 38;
export const listing = 35;
export const system = 30;
export const filtering = 10;
export const setup = 5;
export const printing = 2;
export const navigation = 1;

export function candidate(verb: string, detail: string | null, weight: number): Candidate {
  return { verb, detail, weight };
}
