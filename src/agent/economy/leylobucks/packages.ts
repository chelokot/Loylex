export const leylobucksPackages = [
  { cost: 100, messages: 1 },
  { cost: 250, messages: 3 },
  { cost: 500, messages: 10 },
] as const;

export type LeylobucksPackage = (typeof leylobucksPackages)[number];
