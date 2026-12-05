import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isProgressCommand } from "../src/agent/router/progress-command.ts";
import { StateDatabase } from "../src/agent/state/database.ts";
import type { TelegramMessage } from "../src/shared/types.ts";

test("progress toggles independently and persists across reopening", () => {
  const directory = mkdtempSync(join(tmpdir(), "loylex-progress-"));
  const path = join(directory, "test.sqlite");
  let db = new StateDatabase(path);
  try {
    expect(db.progressEnabled(1)).toBe(false);
    expect(db.toggleProgress(1)).toBe(true);
    expect(db.progressEnabled(2)).toBe(false);
    db.close();
    db = new StateDatabase(path);
    expect(db.progressEnabled(1)).toBe(true);
    expect(db.toggleProgress(1)).toBe(false);
    expect(db.progressEnabled(1)).toBe(false);
  } finally {
    db.close();
    rmSync(directory, { recursive: true });
  }
});

test("progress command matches only this bot and takes no arguments", () => {
  const message = (text: string) => ({ text }) as TelegramMessage;
  expect(isProgressCommand(message("/progress"))).toBe(true);
  expect(isProgressCommand(message("/progress@LoylexBot"), "loylexbot")).toBe(true);
  expect(isProgressCommand(message("/progress@other"), "loylexbot")).toBe(false);
  expect(isProgressCommand(message("/progress extra"))).toBe(false);
});
