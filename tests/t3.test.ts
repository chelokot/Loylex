import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workDocument } from "../src/agent/router/presentation.ts";
import {
  exportBytes,
  followRun,
  runT3,
  saveExport,
  type T3BridgeRequest,
  t3Request,
} from "../src/agent/t3.ts";
import type { ApprovalStatus } from "../src/shared/protocol.ts";

function readApproval(items: { text: string; textTruncated?: boolean }[]): ApprovalStatus {
  return {
    id: "a".repeat(32),
    state: "done",
    result: { exitCode: null, output: JSON.stringify({ items }) },
  };
}

function exportApproval(text: string, textTruncated = false): ApprovalStatus {
  return readApproval([{ text, textTruncated }]);
}
function manifest(data = Buffer.from("hello\n")) {
  return {
    loylexExport: 1,
    path: "out.txt",
    size: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
    base64: data.toString("base64"),
  };
}

describe("T3 CLI approval routing", () => {
  test("connect is an ordinary immutable operation and status exposes no read tool", () => {
    expect(t3Request(["connect", "home", "https://home.example/mcp"])).toEqual({
      kind: "t3",
      machine: "home",
      action: "connect",
      arguments: { endpoint: "https://home.example/mcp" },
    });
    expect(t3Request(["device-connect", "home", "laptop-fedora"])).toMatchObject({
      action: "connect",
      arguments: { environmentName: "laptop-fedora" },
    });
    expect(t3Request(["status", "home", "mcp:t"])).toEqual({
      kind: "t3-status",
      machine: "home",
      threadId: "mcp:t",
    });
    expect(t3Request(["connection", "home"])).toEqual({ kind: "t3-connection", machine: "home" });
    expect(t3Request(["pair", "odesa", "fedora-pc-odesa"])).toEqual({
      kind: "t3",
      machine: "odesa",
      action: "pair",
      arguments: { peer: "fedora-pc-odesa" },
    });
    expect(
      t3Request(["confirm-pair", "odesa", "http://127.0.0.1/t3-native-enrollment?code=c"]),
    ).toEqual({
      kind: "t3",
      machine: "odesa",
      action: "confirm-pair",
      arguments: { redirect: "http://127.0.0.1/t3-native-enrollment?code=c" },
    });
  });
  test("messages and paths remain literal data", () => {
    const message = "Don't run this locally: $(echo example)\n`literal`";
    expect(t3Request(["run", "home", "p", message])).toMatchObject({
      action: "launch",
      arguments: { projectId: "p", message },
    });
    expect(t3Request(["use", "home", "p", "C:\\Users\\Andrey\\project"])).toMatchObject({
      action: "register",
      arguments: { workspaceRoot: "C:\\Users\\Andrey\\project" },
    });
  });
  test("launch and inspect or change a thread model using provider-specific options", () => {
    const modelSelection = {
      instanceId: "provider",
      model: "gemini-4-neon",
      options: { effort: "high" },
    };
    const selection = JSON.stringify(modelSelection);
    expect(t3Request(["run", "artem", "p", "check", selection])).toMatchObject({
      action: "launch",
      arguments: { message: "check", modelSelection },
    });
    const args = ["model", "artem", "p", "t"];
    expect(t3Request(args)).toEqual({
      kind: "t3",
      machine: "artem",
      action: "model",
      arguments: { projectId: "p", threadId: "t" },
    });
    expect(t3Request([...args, selection])).toMatchObject({ arguments: { modelSelection } });
  });
  test("bad arity, aliases and pagination fail locally", () => {
    for (const args of [
      ["run", "home"],
      ["status", "home"],
      ["connection", "home", "extra"],
      ["connection", "../home"],
      ["read", "home", "t", "-1"],
      ["projects", "home", "no"],
    ]) {
      expect(() => t3Request(args)).toThrow();
    }
  });
  test("long item continuation asks for a new bounded read approval", () => {
    expect(t3Request(["continue", "home", "mcp:t", "item", "50000"])).toEqual({
      kind: "t3",
      machine: "home",
      action: "read",
      arguments: { threadId: "mcp:t", itemId: "item", textOffset: 50000, maxCharsPerItem: 50000 },
    });
  });
  test("command sends a single request without retrying mutations", async () => {
    const calls: [string, RequestInit | undefined, boolean | undefined][] = [];
    await runT3(
      ["stop", "home", "mcp:t"],
      async <T>(path: string, init?: RequestInit, retry?: boolean) => {
        calls.push([path, init, retry]);
        return { state: "pending" } as T;
      },
    );
    expect(calls.length).toBe(1);
    expect(calls[0]?.[0]).toBe("/v1/approvals");
    expect(calls[0]?.[2]).toBeUndefined();
  });
  test("extracts optional --purpose for session audit log", () => {
    expect(t3Request(["run", "artem", "p1", "hello", "--purpose", "Проверить дизайн"])).toEqual({
      kind: "t3",
      machine: "artem",
      action: "launch",
      arguments: { projectId: "p1", title: "Задача из Telegram", message: "hello" },
      purpose: "Проверить дизайн",
    });
    expect(t3Request(["--purpose", "Список проектов", "projects", "artem", "20"])).toEqual({
      kind: "t3",
      machine: "artem",
      action: "projects",
      arguments: { cursor: 20, limit: 20 },
      purpose: "Список проектов",
    });
    expect(() => t3Request(["projects", "artem", "--purpose"])).toThrow();
    expect(() => t3Request(["projects", "artem", "--purpose", "a", "--purpose", "b"])).toThrow();
  });
});

describe("approved file export", () => {
  test("requires successful read, complete content, exact path, length and digest", () => {
    const data = manifest();
    expect(
      Buffer.from(exportBytes(exportApproval(JSON.stringify(data)), "out.txt")).toString(),
    ).toBe("hello\n");
    for (const value of [
      { ...data, size: 999 },
      { ...data, sha256: "0".repeat(64) },
      { ...data, path: "secret.txt" },
      { ...data, base64: "not base64" },
      { ...data, size: 32769 },
    ]) {
      expect(() => exportBytes(exportApproval(JSON.stringify(value)), "out.txt")).toThrow();
    }
    expect(() =>
      exportBytes({ id: "a".repeat(32), state: "pending", result: null }, "out.txt"),
    ).toThrow();
    expect(() =>
      exportBytes(
        { ...exportApproval(JSON.stringify(data)), state: "failed" } satisfies ApprovalStatus,
        "out.txt",
      ),
    ).toThrow();
    expect(() => exportBytes(exportApproval(JSON.stringify(data), true), "out.txt")).toThrow();
  });
  test("rejects conflicting exports and accepts empty files", () => {
    const first = JSON.stringify(manifest());
    const second = JSON.stringify(manifest(Buffer.from("different")));
    expect(() =>
      exportBytes(readApproval([{ text: first }, { text: second }]), "out.txt"),
    ).toThrow();
    expect(
      exportBytes(exportApproval(JSON.stringify(manifest(Buffer.alloc(0)))), "out.txt").length,
    ).toBe(0);
  });
  test("never overwrites an existing file or follows a destination symlink", async () => {
    const directory = await mkdtemp(join(tmpdir(), "loylex-export-test-"));
    try {
      const path = join(directory, "file");
      await writeFile(path, "original");
      await expect(saveExport(path, new Uint8Array([1]))).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe("original");
      const link = join(directory, "link");
      await symlink(path, link);
      await expect(saveExport(link, new Uint8Array([2]))).rejects.toThrow();
      const fresh = join(directory, "fresh");
      await saveExport(fresh, new Uint8Array([3, 4]));
      expect([...(await readFile(fresh))]).toEqual([3, 4]);
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});

test("T3 shows the public purpose without the task or thread identifiers", () => {
  const view = workDocument(
    "command: loylex t3 send artem project private-thread secret --purpose 'Проверить чеки'",
    true,
  );
  expect(view).toContain("Продолжаю тред T3");
  expect(view).toContain("Проверить чеки");
  expect(view).not.toContain("secret");
  expect(view).not.toContain("private-thread");
});

function runReceipt(status: string) {
  return {
    ...readApproval([]),
    result: { exitCode: null, output: JSON.stringify({ threadId: "t", runId: "ours", status }) },
  };
}

test("T3 waits through the previous run and reads only this run's answer", async () => {
  const launch = runReceipt("queued");
  const responses = [
    launch,
    { runId: "old", status: "completed" },
    { runId: "ours", status: "running" },
    { runId: "ours", status: "completed" },
    {
      ...readApproval([]),
      result: {
        exitCode: null,
        output: JSON.stringify({
          items: [
            { runId: "old", type: "assistant_message", text: "private" },
            { runId: "ours", type: "assistant_message", text: "answer" },
          ],
        }),
      },
    },
  ];
  const actions: string[] = [];
  const request: T3BridgeRequest = async <T>(path: string, init?: RequestInit) => {
    actions.push(init ? (JSON.parse(String(init.body)).action ?? "status") : path);
    return responses.shift() as T;
  };
  const result = await followRun(
    { ...launch, state: "executing", result: null },
    request,
    async () => {},
  );
  expect(actions).toEqual([`/v1/approvals/${launch.id}`, "status", "status", "status", "read"]);
  expect(result).toMatchObject({
    items: [{ runId: "ours", type: "assistant_message", text: "answer" }],
  });
  expect(JSON.stringify(result)).not.toContain("private");
});

test("T3 stops on a replaced run without reading the next task", async () => {
  const result = await followRun(
    runReceipt("running"),
    async <T>() => ({ runId: "other", status: "completed" }) as T,
  );
  expect(result).toMatchObject({ followError: "T3 run changed" });
});
