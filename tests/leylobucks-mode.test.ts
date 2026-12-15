import { afterEach, describe, expect, test } from "bun:test";
import { LeylobucksMode } from "../src/agent/economy/leylobucks-mode.ts";

describe("Loylebucks mode", () => {
  let mode: LeylobucksMode;
  let enabledByUser: Map<number, boolean>;

  afterEach(() => {
    mode = new LeylobucksMode({
      isEnabled: (userId) => enabledByUser.get(userId) ?? false,
      setEnabled: (userId, enabled) => enabledByUser.set(userId, enabled),
    });
  });

  function createMode(): LeylobucksMode {
    enabledByUser = new Map();
    return new LeylobucksMode({
      isEnabled: (userId) => enabledByUser.get(userId) ?? false,
      setEnabled: (userId, enabled) => enabledByUser.set(userId, enabled),
    });
  }

  test("starts disabled without stored state", () => {
    mode = createMode();
    expect(mode.isEnabled(100)).toBe(false);
    expect(mode.isEnabled(null)).toBe(false);
  });

  test("toggles independently per user and leaves new users disabled", () => {
    mode = createMode();
    mode.setEnabled(100, true);

    expect(mode.isEnabled(100)).toBe(true);
    expect(mode.isEnabled(200)).toBe(false);

    mode.setEnabled(100, false);
    expect(mode.isEnabled(100)).toBe(false);
  });

  test("shares stored state across runtime instances", () => {
    mode = createMode();
    mode.setEnabled(100, true);

    const restartedMode = new LeylobucksMode({
      isEnabled: (userId) => enabledByUser.get(userId) ?? false,
      setEnabled: (userId, enabled) => enabledByUser.set(userId, enabled),
    });
    expect(restartedMode.isEnabled(100)).toBe(true);
  });
});
