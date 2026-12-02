import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDatabase } from "../../src/agent/state/database.ts";
import type { EnqueueResult } from "../../src/agent/state/types.ts";
import type { AgentContextMode, AgentJob, TelegramMessage } from "../../src/shared/types.ts";

export const generation = 1_700_000_000_000;

const directories: string[] = [];

export function removeStateDirectories(): void {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "loylex-state-"));
  directories.push(directory);
  return directory;
}

export function setup(): StateDatabase {
  return new StateDatabase(join(stateDirectory(), "state.sqlite"));
}

export function message(id: number, text: string): TelegramMessage {
  return {
    message_id: id,
    date: 1_700_000_000 + id,
    chat: { id: -10042, type: "supergroup", title: "Test" },
    from: { id: 7, is_bot: false, first_name: "Andrii", username: "chelokot" },
    text,
  };
}

export function botMessage(id: number, text: string): TelegramMessage {
  return {
    message_id: id,
    date: 1_700_000_000 + id,
    chat: { id: -10042, type: "supergroup", title: "Test" },
    from: { id: 99, is_bot: true, first_name: "Loylex" },
    text,
  };
}

export function privateMessage(id: number, text: string): TelegramMessage {
  return {
    message_id: id,
    date: 1_700_000_000 + id,
    chat: { id: 42, type: "private" },
    from: { id: 7, is_bot: false, first_name: "Artem" },
    text,
  };
}

export function receive(database: StateDatabase, incoming: TelegramMessage): number {
  const seq = database.handledSeq() + 1;
  database.commitEvent(seq, () => database.cacheMessage(incoming, seq));
  return seq;
}

export function request(
  database: StateDatabase,
  incoming: TelegramMessage,
  prompt: string,
  resumeThreadId: string | null = null,
  options: { contextMode?: AgentContextMode; economy?: boolean; botExchanges?: number } = {},
): EnqueueResult {
  const seq = database.handledSeq() + 1;
  return database.commitEvent(seq, () => {
    database.cacheMessage(incoming, seq);
    return database.enqueue(
      {
        updateId: seq,
        eventSeq: seq,
        message: incoming,
        prompt,
        resumeThreadId,
        contextMode: options.contextMode ?? null,
        botExchanges: options.botExchanges ?? 0,
      },
      options.economy ?? false,
    );
  });
}

export function queued(result: EnqueueResult): number {
  if (result.kind !== "queued") throw new Error(`Expected a queued job, got ${result.kind}`);
  return result.jobId;
}

export function claim(
  database: StateDatabase,
  owner = generation,
  isLeylobucksEnabled: (userId: number | null) => boolean = () => true,
): AgentJob {
  const job = database.claimNext(owner, 10, isLeylobucksEnabled);
  if (!job) throw new Error("Expected a pending job");
  return job;
}

export function send(
  database: StateDatabase,
  jobId: number,
  outgoing: TelegramMessage,
  text = outgoing.text ?? "",
): void {
  database.recordReply(jobId, outgoing.chat.id, text);
  const seq = database.handledSeq() + 1;
  database.commitEvent(seq, () => {
    database.cacheMessage(outgoing, seq);
    database.recordOutboundMessage(jobId, outgoing.chat.id, outgoing.message_id);
  });
}
