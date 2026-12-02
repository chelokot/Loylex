import { Database } from "bun:sqlite";
import type { TelegramMessage } from "../../src/shared/types.ts";
import { AgentHarness } from "./agent-harness.ts";
import { eventually, TestBridge } from "./bridge.ts";

export type Stack = AgentHarness<TestBridge>;

export async function startStack(): Promise<Stack> {
  const bridge = new TestBridge();
  new Database(bridge.config.legacyDatabasePath).close();
  return new AgentHarness(await bridge.start());
}

export function richTexts(stack: Stack, chatId: number): string[] {
  return stack.bridge.telegram
    .callsOf("sendRichMessage")
    .filter((call) => call.params.chat_id === chatId)
    .map((call) => (call.params.rich_message as { markdown: string }).markdown);
}

export function archived(stack: Stack, collection: "messages" | "events") {
  return [...stack.bridge.dreamdb.documents(collection).values()];
}

export function archivedMessage(
  stack: Stack,
  matches: (document: Record<string, unknown>) => boolean,
): Promise<TelegramMessage> {
  return eventually(() => {
    const document = archived(stack, "messages").find(matches);
    if (document === undefined) throw new Error("message not archived yet");
    return JSON.parse(String(document.raw)) as TelegramMessage;
  }, 10_000);
}
