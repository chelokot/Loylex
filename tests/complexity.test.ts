import { expect, test } from "bun:test";
import { effortForRun, isComplexRequest } from "../src/agent/complexity.ts";

test("flags research, analysis and long requests as complex", () => {
  expect(isComplexRequest("лейло дико заресерчи это")).toBe(true);
  expect(isComplexRequest("проведи психологический анализ профиля")).toBe(true);
  expect(isComplexRequest("compare these two options in depth")).toBe(true);
  expect(isComplexRequest("x".repeat(600))).toBe(true);
  expect(isComplexRequest("лейло что такое карри")).toBe(false);
});

test("raises effort for complex runs and never lowers a higher host setting", () => {
  expect(effortForRun("medium", "high", true)).toBe("high");
  expect(effortForRun("medium", "high", false)).toBe("medium");
  expect(effortForRun("max", "high", true)).toBe("max");
});
